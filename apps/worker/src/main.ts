import { randomUUID } from 'node:crypto'
import { access, constants } from 'node:fs/promises'
import { mkdtemp, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import Redis from 'ioredis'
import { Worker } from 'bullmq'
import { QUEUE_NAME, WORKER_HEARTBEATS, cancelKey, reservedBytes, reserveOutput } from '../../../packages/shared/src/jobs'
import type { ConversionJobData, ConversionJobResult } from '../../../packages/shared/src/jobs'
import { workerConfig } from './config'
import { checkJob } from './contract'
import { convertJob, createPreview, probeSandbox, unpackBundle, compressPackage, exportPackage } from './process'
import { storageClient, checkStorage, downloadInput, uploadOutput } from './storage'

async function main() {
  const config = workerConfig()
  if (process.platform !== 'linux') throw new Error('Use a Linux or Docker worker')
  await access(config.workRoot, constants.W_OK)
  for (const script of ['repack-gltf.py', 'direct-mesh.py', 'validate-stl.py', 'validate-input.py', 'dense-mesh-to-glb.py', 'threemf-to-glb.py', 'blender-convert.py', 'export_handlers.py', 'embed-gltf.py', 'verify-output.py', 'preview_mesh.py', 'stream-stl-glb.py', 'repack-3mf.py', 'extract-bundle.py','package-output.py']) await access(join(config.scriptsDir, script), constants.R_OK)
  // Verify executable availability before announcing a worker.
  const { spawnSync } = await import('node:child_process')
  for (const executable of ['prlimit', config.python, config.blender, config.optimizer, 'pdftocairo', 'rsvg-convert', ...(config.sandbox === 'bwrap' ? ['bwrap'] : [])]) {
    const probe = spawnSync(executable, [executable === 'pdftocairo' ? '-v' : '--version'], { timeout: 10000, stdio: 'ignore' })
    if (probe.status !== 0) throw new Error('Required converter executable unavailable')
  }
  const probeDir = await mkdtemp(join(config.workRoot, 'formshift-probe-'))
  try { await probeSandbox(config, probeDir) } finally { await rm(probeDir, { recursive: true, force: true }) }
  const storage = storageClient(config)
  await checkStorage(storage, config.bucket)
  const id = randomUUID()
  const connection = new Redis(config.redisUrl, { maxRetriesPerRequest: null, connectTimeout: 5000, enableOfflineQueue: true })
  const heartbeatRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1, commandTimeout: 5000, connectTimeout: 5000 })
  let active: AbortController | undefined
  let closing = false
  connection.on('error', () => { active?.abort(); console.error('Worker Redis connection error') })
  heartbeatRedis.on('error', () => { active?.abort(); console.error('Worker heartbeat unavailable') })
  const worker = new Worker<ConversionJobData, ConversionJobResult>(QUEUE_NAME, async (job, token) => {
    checkJob(job.id, job.data)
    const budget = Math.min(config.timeoutMs, job.data.expiresAt - Date.now())
    if (budget <= 0 || closing) throw new Error('EXPIRED_OR_SHUTTING_DOWN')
    const controller = new AbortController()
    active = controller
    const timer = setTimeout(() => controller.abort(), budget)
    let checking = false
    const cancellation = setInterval(async () => {
      if (checking || controller.signal.aborted) return
      checking = true
      try {
        if (await heartbeatRedis.exists(cancelKey(job.id!))) controller.abort()
      } catch { controller.abort() }
      finally { checking = false }
    }, 1500)
    let dir: string | undefined
    // Race progress/lock calls against the job deadline even if Redis is reconnecting.
    function bounded<T>(operation: Promise<T>): Promise<T> {
      const signal = controller.signal
      return new Promise<T>((resolve, reject) => {
        const abort = () => reject(new Error('JOB_DEADLINE'))
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      })
    }
    async function ownLock() {
      controller.signal.throwIfAborted()
      if (!token || await bounded(job.extendLock(token, 120000)) !== 1) throw new Error('JOB_LOCK_LOST')
    }
    try {
      await ownLock()
      const disk=await statfs(config.workRoot,{bigint:true})
      const available=disk.bavail*disk.bsize
      if(available < BigInt(job.data.originalBytes)+BigInt(config.maxOutputBytes)*3n+BigInt(config.diskReserveBytes)+(job.data.bundleEntry?BigInt(config.maxArchiveMb)*1024n*1024n:0n))throw new Error('WORKER_DISK_CAPACITY')
      dir = await mkdtemp(join(config.workRoot, 'formshift-job-'))
      const uploaded = join(dir, 'input.' + (job.data.bundleEntry?'zip':job.data.inputFormat.toLowerCase()))
      await bounded(job.updateProgress(5))
      await downloadInput(storage, config, job.data, uploaded, controller.signal)
      await bounded(job.updateProgress(15))
      const input=job.data.bundleEntry?await unpackBundle(config,dir,uploaded,job.data.bundleEntry,controller.signal):uploaded
      await bounded(job.updateProgress(25))
      const result = job.data.purpose === 'preview' ? await createPreview(config, dir, input, job.data.inputFormat, controller.signal,!!job.data.bundleEntry) : job.data.packageOutput ? job.data.compression!=='None'&&job.data.bundleEntry ? await compressPackage(config,dir,uploaded,job.data.bundleEntry,job.data.compression,controller.signal) : await exportPackage(config,dir,input,job.data.inputFormat,job.data.outputFormat,controller.signal,!!job.data.bundleEntry) : await convertJob(config, dir, input, job.data.inputFormat, job.data.outputFormat, job.data.compression, controller.signal,!!job.data.bundleEntry,job.data.targetBytes)
      controller.signal.throwIfAborted()
      await bounded(job.updateProgress(85))
      await ownLock()
      if (result.outputBytes > config.maxOutputBytes) throw new Error('INVALID_OUTPUT')
      if (job.data.storageBudgetBytes !== undefined) {
        const allowed = await bounded(heartbeatRedis.eval(reserveOutput,1,reservedBytes,job.id!,result.outputBytes,job.data.storageBudgetBytes))
        if (allowed !== 1) throw new Error('OUTPUT_CAPACITY')
      }
      controller.signal.throwIfAborted()
      await uploadOutput(storage, config, job.data, result.path, result.outputBytes, controller.signal)
      controller.signal.throwIfAborted()
      await ownLock()
      await bounded(job.updateProgress(100))
      controller.signal.throwIfAborted()
      return { outputBytes: result.outputBytes, convertedBytes: result.convertedBytes, compressionApplied: result.compressionApplied, warning: result.warning }
    } catch (error) {
      // Persist only a fixed allowlist, not file paths or parser stderr.
      const reason=error instanceof Error?error.message:''
      if(controller.signal.aborted)throw new Error('JOB_DEADLINE_OR_INTERRUPTED')
      if(['OUTPUT_CAPACITY','WORKER_DISK_CAPACITY','PROCESS_RESOURCE_LIMIT','INVALID_OR_COMPLEX_MODEL','INVALID_OUTPUT','INVALID_GLB_JSON','INVALID_GLB_CONTENT','INVALID_GLB_BIN','INPUT_CHANGED','INPUT_SIZE_MISMATCH'].includes(reason))throw new Error(reason)
      throw new Error('CONVERSION_FAILED')
    } finally {
      clearInterval(cancellation)
      clearTimeout(timer)
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => console.error('Temporary directory cleanup failed'))
      active = undefined
    }
  }, { connection, concurrency: 1, autorun: false, maxStalledCount: 0, lockDuration: 120000, stalledInterval: 30000 })
  worker.on('error', () => { active?.abort(); console.error('Worker queue error') })
  worker.on('completed', job => console.log(JSON.stringify({
    event:'completed', source:job.data.inputFormat, target:job.data.outputFormat,
    purpose:job.data.purpose, bytesIn:job.data.originalBytes, bytesOut:job.returnvalue.outputBytes,
    elapsedMs:(job.finishedOn ?? Date.now())-(job.processedOn ?? Date.now())
  })))
  worker.on('failed', (job) => console.error('Conversion failed', job?.id ?? 'unknown'))
  let heartbeatTask: Promise<void> | undefined
  let interval: ReturnType<typeof setInterval> | undefined
  async function heartbeat() {
    if (closing) return
    const now = Date.now()
    await heartbeatRedis.multi().zremrangebyscore(WORKER_HEARTBEATS, '-inf', now).zadd(WORKER_HEARTBEATS, now + 30000, id).expire(WORKER_HEARTBEATS, 120).exec().then((results) => {
      if (!results || results.some(([error]) => error)) throw new Error('HEARTBEAT_FAILED')
    })
  }
  async function shutdown() {
    if (closing) return
    closing = true
    if (interval) clearInterval(interval)
    active?.abort()
    const force = setTimeout(() => process.exit(1), 25000)
    force.unref()
    try {
      await heartbeatTask
      await heartbeatRedis.zrem(WORKER_HEARTBEATS, id).catch(() => undefined)
      await worker.close()
    } finally {
      storage.destroy()
      heartbeatRedis.disconnect()
      connection.disconnect()
      clearTimeout(force)
    }
  }
  process.once('SIGTERM', () => { void shutdown().catch(() => process.exit(1)) })
  process.once('SIGINT', () => { void shutdown().catch(() => process.exit(1)) })
  await worker.waitUntilReady()
  await heartbeat()
  interval = setInterval(() => {
    if (!heartbeatTask && !closing) heartbeatTask = heartbeat().catch(() => { active?.abort(); console.error('Heartbeat failed') }).finally(() => { heartbeatTask = undefined })
  }, 10000)
  console.log('Worker ready: existing ADVFX inputs → selected output, concurrency 1')
  await worker.run()
}
void main().catch(() => { console.error('Worker startup failed; check configuration, Redis, storage, and converter tools'); process.exit(1) })
