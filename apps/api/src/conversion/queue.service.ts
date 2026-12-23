import { Injectable, Logger, OnModuleInit, OnModuleDestroy, ServiceUnavailableException, HttpException, HttpStatus, ConflictException, NotFoundException, BadRequestException } from '@nestjs/common'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import Redis from 'ioredis'
import { Queue } from 'bullmq'
import type { ConversionJobData, ConversionJobResult } from '../../../../packages/shared/src/jobs'
import { bundleInputKey,packageOutputEntry } from '../../../../packages/shared/src/batch'
import { SINGLE_PUT_THRESHOLD, multipartPlan, partBytes, PART_URL_BATCH } from '../../../../packages/shared/src/upload'
import { getCompressionLevels } from '../../../../packages/shared/src/compatibility'
import { QUEUE_NAME, WORKER_HEARTBEATS, isWorkerRoute, reservedBytes, cancelKey } from '../../../../packages/shared/src/jobs'
import { jobOutputKey, previewKind, PREVIEW_MAX_BYTES } from '../../../../packages/shared/src/preview'
import { estimateWaitSeconds } from './queue-estimate'
import { settings } from './config'
import { StorageService, UPLOAD_HEADERS } from './storage.service'
import { tokenHash, validateUpload } from './validation'
import type { UploadRequest } from './validation'

interface Session extends UploadRequest {
  id: string
  hash: string
  inputKey: string
  outputKey: string
  uploadUntil: number
  expiresAt: number
  cancelled?: boolean
  batchId?: string
  downloadName?:string
  multipart?: { uploadId:string; partSize:number; partCount:number }
}
function routeKey(data:ConversionJobData){
  return [data.purpose,data.inputFormat,data.outputFormat,data.originalBytes>32*1024**2?'large':'small'].join('/')
}
const prefix = 'formshift:{sessions}:'
const slots = prefix + 'slots'
const due = prefix + 'due'
const inputDue = prefix + 'input-due'
const sessionKey = (id: string) => prefix + 'session:' + id
const batchKey = (id:string) => prefix+'batch:'+id
const batchActive = (id:string) => prefix+'batch-active:'+id
const lockKey = (id: string) => prefix + 'lock:' + id
// All admission keys share a Redis hash tag. Never store model bytes in Redis.
const RESERVE = `
if ARGV[7] == '1' and redis.call('EXISTS', KEYS[5]) == 1 then return -2 end
if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[1]) then return 0 end
if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
local used = 0
for _, v in ipairs(redis.call('HVALS', KEYS[4])) do used = used + tonumber(v) end
if used + tonumber(ARGV[5]) > tonumber(ARGV[6]) then return -1 end
redis.call('HSET', KEYS[4], ARGV[2], ARGV[5])
redis.call('SET', KEYS[3], ARGV[3])
redis.call('SADD', KEYS[1], ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[2])
if ARGV[7] == '1' then redis.call('SET', KEYS[5], ARGV[2], 'EX', 86400) end
return 1
`
const RATE = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return n
`
const RELEASE_LOCK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`

@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(QueueService.name)
  private readonly config = settings()
  private redis?: Redis
  private queue?: Queue<ConversionJobData, ConversionJobResult>
  private timer?: ReturnType<typeof setInterval>
  private sweepTask?: Promise<void>
  private closing = false
  private estimateCache?: { at: number; samples: number[]; routes:Map<string,number[]>; activeElapsed: number[]; workers: number }
  private estimateTask?: Promise<void>
  constructor(private readonly storage: StorageService) {}

  async onModuleInit() {
    const url = process.env.REDIS_URL
    if (!url) {
      if (this.config.acceptJobs) throw new Error('QUEUE_ACCEPT_JOBS requires REDIS_URL')
      return
    }
    if (this.config.acceptJobs && !this.storage.configured) throw new Error('QUEUE_ACCEPT_JOBS requires temporary storage')
    const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 5000, commandTimeout: 10000 })
    redis.on('error', () => this.log.warn('Redis connection error'))
    this.redis = redis
    try { await redis.connect() }
    catch {
      redis.disconnect()
      this.redis = undefined
      if (this.config.acceptJobs) throw new Error('Redis unavailable. For local development run npm run infra:up and verify docker compose ps before starting the API.')
      this.log.warn('Redis unavailable; server conversion disabled. Browser conversion remains available. Restart API after starting infrastructure.')
      return
    }
    this.queue = new Queue<ConversionJobData, ConversionJobResult>(QUEUE_NAME, {
      connection: redis,
      defaultJobOptions: { attempts: 1, removeOnComplete: false, removeOnFail: false },
    })
    this.queue.on('error', () => this.log.warn('BullMQ connection error'))
    await this.queue.waitUntilReady()
    this.timer = setInterval(() => this.startSweep(), 60000)
    this.timer.unref()
    this.startSweep()
  }
  private ready() {
    if (this.closing || !this.redis || this.redis.status !== 'ready' || !this.queue) throw new ServiceUnavailableException('Queue unavailable')
    return { redis: this.redis, queue: this.queue }
  }
  async workerCount(): Promise<number> {
    if (this.redis?.status !== 'ready') return 0
    try { return await this.redis.zcount(WORKER_HEARTBEATS, '(' + Date.now(), '+inf') }
    catch { return 0 }
  }
  async health() {
    const workers = await this.workerCount()
    const configured = this.config.acceptJobs && this.redis?.status === 'ready' && this.storage.configured
    return { redis: this.redis?.status === 'ready', storageConfigured: this.storage.configured,
      workers, acceptingJobs: configured && (workers > 0 || this.config.queueTestMode),
      conversionAvailable: configured && workers > 0 && !this.config.queueTestMode }
  }
  private async read(id: string): Promise<Session | null> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null
    const { redis } = this.ready()
    const raw = await redis.get(sessionKey(id))
    return raw ? JSON.parse(raw) as Session : null
  }
  private async authorized(id: string, authorization?: string) {
    const token = authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    const s = await this.read(id)
    if (!token || !s || !timingSafeEqual(Buffer.from(s.hash, 'hex'), Buffer.from(tokenHash(token), 'hex'))) throw new NotFoundException('Job not found')
    return s
  }
  private async lock<T>(id: string, action: () => Promise<T>): Promise<T> {
    const { redis } = this.ready()
    const token = randomUUID()
    if (await redis.set(lockKey(id), token, 'PX', 120000, 'NX') !== 'OK') throw new ConflictException('Job is busy; retry shortly')
    try { return await action() }
    finally { await redis.eval(RELEASE_LOCK, 1, lockKey(id), token).catch(() => undefined) }
  }
  async createBatch(body:unknown){
    if(!this.config.acceptJobs||!this.storage.configured)throw new ServiceUnavailableException('Server jobs disabled')
    const operation=(body as {operation?:unknown}|null)?.operation
    if(operation!=='conversion'&&operation!=='compression')throw new BadRequestException('Invalid batch operation')
    const {redis}=this.ready()
    const count=Number(await redis.eval(RATE,1,prefix+'batch-rate'))
    if(count>this.config.createsPerMinute)throw new HttpException('Batch creation rate limit reached',429)
    const id=randomUUID(),token=randomBytes(32).toString('hex')
    const expiresAt=Date.now()+this.config.retentionSeconds*1000
    await redis.set(batchKey(id),JSON.stringify({hash:tokenHash(token),operation,expiresAt}),'EX',this.config.retentionSeconds)
    return {id,token,expiresAt}
  }
  private async clientRate(ip:string) {
    const count = Number(await this.ready().redis.eval(RATE,1,prefix+'client:'+tokenHash(ip)))
    if(count>this.config.clientLimit)throw new HttpException('Too many uploads. Retry in one minute.',429)
  }
  async singleUpload(body:unknown,ip:string) {
    await this.clientRate(ip)
    return this.create(body)
  }
  async reuse(id:string,body:unknown,authorization?:string) {
    const parent=await this.authorized(id,authorization)
    const request=validateUpload(body)
    const job=await this.ready().queue.getJob(id)
    if(parent.batchId || parent.cancelled || parent.purpose!=='preview' || request.purpose==='preview'
       || request.bundleEntry || request.packageOutput || parent.inputFormat!==request.inputFormat
       || parent.originalBytes!==request.originalBytes || parent.expiresAt<=Date.now()
       || !job || await job.getState()!=='completed') throw new ConflictException('Preview source expired')
    const object=await this.storage.head(parent.inputKey)
    if(!object?.ETag || object.ETag!==job.data.etag || object.ContentLength!==parent.originalBytes)
      throw new ConflictException('Preview source expired')
    const child=await this.create(body,true)
    try {
      const session=await this.authorized(child.id,'Bearer '+child.token)
      await this.storage.copy(parent.inputKey,session.inputKey,object.ETag)
      return {...child,reused:true}
    } catch(error) {
      await this.cancel(child.id,'Bearer '+child.token).catch(()=>undefined)
      throw error
    }
  }
  async createBatchUpload(id:string,body:unknown,authorization?:string,ip?:string){
    if(ip)await this.clientRate(ip)
    const {redis,queue}=this.ready()
    if(!/^[0-9a-f-]{36}$/.test(id))throw new NotFoundException('Batch not found')
    const raw=await redis.get(batchKey(id)),token=authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    if(!raw||!token)throw new NotFoundException('Batch not found')
    const batch=JSON.parse(raw) as {hash:string;operation:'conversion'|'compression';expiresAt:number}
    if(!timingSafeEqual(Buffer.from(batch.hash,'hex'),Buffer.from(tokenHash(token),'hex'))||Date.now()>=batch.expiresAt)throw new NotFoundException('Batch not found')
    if(!body||typeof body!=='object'||Array.isArray(body))throw new BadRequestException('Invalid package request')
    const {reuseSource,...metadata}=body as Record<string,unknown>
    const request=validateUpload(metadata)
    if(request.purpose!=='preview'&&((batch.operation==='conversion'&&(request.compression!=='None'||request.inputFormat===request.outputFormat))||(batch.operation==='compression'&&(request.inputFormat!==request.outputFormat||request.compression==='None'))))throw new BadRequestException('Batch operation and settings do not match')
    const active=await redis.get(batchActive(id))
    if(active){
      await this.lock(active,async()=>{
        const s=await this.read(active),j=await queue.getJob(active)
        const state=j?await j.getState():null
        if(state==='active'||(j&&!['completed','failed'].includes(state??''))||(s&&!s.cancelled&&!j&&Date.now()<s.uploadUntil))throw new ConflictException('One server job per batch; wait for the current item')
        await redis.eval(RELEASE_LOCK,1,batchActive(id),active)
      })
    }
    if(reuseSource===undefined)return this.create(metadata,false,id)
    if(!reuseSource||typeof reuseSource!=='object')throw new BadRequestException('Invalid reusable source')
    const source=reuseSource as {id?:string;token?:string}
    if(typeof source.id!=='string'||typeof source.token!=='string')throw new BadRequestException('Invalid reusable source')
    const parent=await this.authorized(source.id,'Bearer '+source.token)
    const previous=await queue.getJob(parent.id)
    if(parent.batchId!==id||parent.cancelled||Date.now()+120000>=parent.expiresAt||parent.inputFormat!==request.inputFormat||parent.bundleEntry!==request.bundleEntry||parent.originalBytes!==request.originalBytes||!previous||await previous.getState()!=='completed')throw new ConflictException('Reusable source unavailable; start a fresh upload')
    const object=await this.storage.head(parent.inputKey)
    if(!object?.ETag||object.ETag!==previous.data.etag||object.ContentLength!==parent.originalBytes)throw new ConflictException('Stored source changed or expired')
    const child=await this.create(metadata,true,id)
    try{
      const session=await this.authorized(child.id,'Bearer '+child.token)
      await this.storage.copy(parent.inputKey,session.inputKey,object.ETag)
      return {...child,reused:true}
    }catch(error){await this.cancel(child.id,'Bearer '+child.token).catch(()=>undefined);throw error}
  }
  async create(body: unknown, internalCopy = false,batchId?:string) {
    if (!this.config.acceptJobs || !this.storage.configured) throw new ServiceUnavailableException('Job submission is disabled')
    const request = validateUpload(body)
    if(request.bundleEntry&&!batchId&&!internalCopy)throw new BadRequestException('Dependency bundles require a batch session')
    if (!isWorkerRoute(request.inputFormat, request.outputFormat) || request.color !== null) throw new BadRequestException('Unsupported conversion pair; custom color is paused')
    if (!this.config.queueTestMode && await this.workerCount() < 1) throw new ServiceUnavailableException('No conversion worker is available')
    const { redis } = this.ready()
    const count = Number(await redis.eval(RATE, 1, prefix + 'create-rate'))
    if (count > this.config.createsPerMinute) throw new HttpException('Upload creation rate limit reached', HttpStatus.TOO_MANY_REQUESTS)
    const id = randomUUID()
    const token = randomBytes(32).toString('hex')
    const now = Date.now()
    const multipart = !internalCopy && request.originalBytes > SINGLE_PUT_THRESHOLD
    const uploadSeconds = multipart ? this.config.multipartSeconds : this.config.uploadSeconds
    const session: Session = {
      ...request, id, hash: tokenHash(token), ...(batchId?{batchId,downloadName:((body as {filename:string}).filename.replace(/\.[^.]+$/,'').replace(/[^\p{L}\p{N} ._-]/gu,'_').slice(0,160)||'model')+'.'+(request.purpose==='preview'?previewKind(request.inputFormat).toLowerCase():request.packageOutput?request.outputFormat.toLowerCase()+'.zip':request.outputFormat.toLowerCase())}:{}),
      inputKey: bundleInputKey(id,request.inputFormat,request.bundleEntry),
      outputKey: jobOutputKey(id, request.inputFormat, request.outputFormat, request.purpose,request.packageOutput),
      uploadUntil: now + uploadSeconds * 1000,
      expiresAt: now + (uploadSeconds + this.config.retentionSeconds) * 1000,
    }
    // Reserve before returning a signed URL, including uploads that never submit.
    const ok = await redis.eval(RESERVE, 5, slots, due, sessionKey(id), reservedBytes, batchActive(batchId??id), this.config.capacity, id, JSON.stringify(session), session.uploadUntil + 60000, request.originalBytes, this.config.storageBudgetBytes,batchId?'1':'0')
    if (Number(ok) === -2) throw new ConflictException('One server job per batch; wait for the current item')
    if (Number(ok) === -1) throw new HttpException('Temporary storage capacity reached; try again later', HttpStatus.TOO_MANY_REQUESTS)
    if (Number(ok) !== 1) throw new HttpException('Queue capacity reached', HttpStatus.TOO_MANY_REQUESTS)
    try {
      if(internalCopy)return {id,token,uploadExpiresAt:session.uploadUntil,expiresAt:session.expiresAt,uploadUrl:'',uploadHeaders:UPLOAD_HEADERS}
      if(multipart){
        const plan=multipartPlan(request.originalBytes)
        const uploadId=await this.storage.beginMultipart(session.inputKey)
        session.multipart={...plan,uploadId}
        try{await redis.set(sessionKey(id),JSON.stringify(session))}
        catch(error){await this.storage.abortMultipart(session.inputKey,uploadId).catch(()=>undefined);throw error}
        return {id,token,uploadUrl:'',uploadHeaders:{},multipart:plan,uploadExpiresAt:session.uploadUntil,expiresAt:session.expiresAt}
      }
      const uploadUrl = await this.storage.signUpload(session.inputKey, request.originalBytes, this.config.uploadSeconds)
      return { id, token, uploadUrl, uploadHeaders: UPLOAD_HEADERS, uploadExpiresAt: session.uploadUntil, expiresAt: session.expiresAt }
    } catch (error) {
      // Keep reservation until cleanup if signing fails; no untracked object key.
      await this.markCancelled(session).catch(() => undefined)
      throw error
    }
  }
  async signParts(id:string,body:unknown,authorization?:string){
    const s=await this.authorized(id,authorization)
    if(s.cancelled||!s.multipart||Date.now()>=s.uploadUntil)throw new ConflictException('Multipart session unavailable')
    if(!body||typeof body!=='object'||Array.isArray(body))throw new BadRequestException('Invalid part request')
    const numbers=(body as {parts?:unknown}).parts
    if(!Array.isArray(numbers)||numbers.length<1||numbers.length>PART_URL_BATCH||new Set(numbers).size!==numbers.length||numbers.some(n=>!Number.isSafeInteger(n)||n<1||n>s.multipart!.partCount))throw new BadRequestException('Invalid part numbers')
    const upload=s.multipart
    const expires=Math.min(900,Math.floor((s.uploadUntil-Date.now())/1000))
    if(expires<1)throw new ConflictException('Upload session expired')
    return {parts:await Promise.all(numbers.map(async part=>({part,url:await this.storage.signPart(s.inputKey,upload.uploadId,part,partBytes(s.originalBytes,upload.partSize,part),expires)})))}
  }
  private async markCancelled(s: Session) {
    const { redis } = this.ready()
    await redis.multi().set(sessionKey(s.id), JSON.stringify({ ...s, cancelled: true }))
      .srem(slots,s.id).zadd(due, s.multipart ? Date.now() : s.uploadUntil + 60000, s.id).exec()
  }
  async submit(id: string, authorization?: string) {
    await this.authorized(id, authorization)
    return this.lock(id, async () => {
      const s = await this.authorized(id, authorization)
      const { queue, redis } = this.ready()
      if (s.cancelled || Date.now() >= s.expiresAt) throw new ConflictException('Job expired or cancelled')
      const existing = await queue.getJob(id)
      if (existing) return { id, status: await existing.getState() }
      if (!this.config.acceptJobs) throw new ServiceUnavailableException('Job submission is disabled')
      if (!isWorkerRoute(s.inputFormat, s.outputFormat) || (!s.bundleEntry&&!getCompressionLevels(s.outputFormat).includes(s.compression)) || s.color !== null) throw new BadRequestException('Conversion route not enabled')
      if (!this.config.queueTestMode && await this.workerCount() < 1) throw new ServiceUnavailableException('No conversion worker is available')
      if (Date.now() >= s.uploadUntil) throw new ConflictException('Upload session expired')
      let object = await this.storage.head(s.inputKey)
      if(!object&&s.multipart){
        try{await this.storage.completeMultipart(s.inputKey,s.multipart.uploadId,s.originalBytes,s.multipart.partSize,s.multipart.partCount)}
        catch(error){object=await this.storage.head(s.inputKey);if(!object)throw error}
        object=object??await this.storage.head(s.inputKey)
      }
      if (!object) throw new ConflictException('Upload not found; finish uploading first')
      if (object.ContentLength !== s.originalBytes || !object.ETag) {
        await this.markCancelled(s)
        throw new BadRequestException('Uploaded file size does not match the declared size')
      }
      // Extend cleanup deadline before publishing; retry with the same job id is idempotent.
      s.expiresAt = Math.min(s.expiresAt,Date.now()+this.config.retentionSeconds*1000)
      await redis.multi().set(sessionKey(id),JSON.stringify(s)).zadd(due,s.expiresAt,id).exec()
      try { await queue.add('convert', {
        purpose: s.purpose ?? 'conversion', ...(s.bundleEntry?{bundleEntry:s.bundleEntry}:{}), ...(s.packageOutput?{packageOutput:true}:{}), inputKey: s.inputKey, outputKey: s.outputKey, inputFormat: s.inputFormat, outputFormat: s.outputFormat,
        originalBytes: s.originalBytes, compression: s.compression, color: s.color,
        targetBytes:s.targetBytes, storageBudgetBytes:this.config.storageBudgetBytes, etag: object.ETag, expiresAt: s.expiresAt,
      }, { jobId: id, priority: s.purpose==='preview'?10:s.originalBytes>SINGLE_PUT_THRESHOLD?4:2 }) } catch (error) {
        // Revisit quickly even if Redis accepted the job before the connection failed.
        // The sweeper checks actual BullMQ state before deleting any input.
        await redis.zadd(due, Math.max(Date.now() + 60000, s.uploadUntil + 60000), id).catch(() => undefined)
        throw error
      }
      const published = await queue.getJob(id)
      return { id, status: published ? await published.getState() : 'waiting', expiresAt:s.expiresAt }
    })
  }
  private async waitingEstimate(position:number,route:string) {
    if (this.config.queueTestMode) return null
    const now = Date.now()
    if (!this.estimateCache || now - this.estimateCache.at >= 10000) {
      if (!this.estimateTask) this.estimateTask = (async () => {
        const { queue } = this.ready()
        const [completed, active, workers] = await Promise.all([queue.getCompleted(0,49),queue.getActive(0,99),this.workerCount()])
        const at=Date.now()
        const samples=completed.flatMap(job => job.data.purpose !== 'preview' && typeof job.processedOn==='number' && typeof job.finishedOn==='number' && job.finishedOn<=at && at-job.finishedOn<=3600000 ? [job.finishedOn-job.processedOn] : [])
        const routes=new Map<string,number[]>()
        for(const job of completed){
          if(!job.processedOn || !job.finishedOn || at-job.finishedOn>3600000)continue
          const key=routeKey(job.data)
          routes.set(key,[...(routes.get(key)??[]),job.finishedOn-job.processedOn])
        }
        this.estimateCache={at,samples,routes,workers,activeElapsed:active.map(job=>typeof job.processedOn==='number'?Math.max(0,at-job.processedOn):NaN)}
      })().catch(()=>{this.estimateCache=undefined}).finally(()=>{this.estimateTask=undefined})
      await this.estimateTask
    }
    const cache=this.estimateCache
    if(!cache)return null
    const matched=cache.routes.get(route)??[]
    return estimateWaitSeconds(position,cache.workers,matched.length>=3?matched:cache.samples,cache.activeElapsed)
  }
  async status(id: string, authorization?: string) {
    const s = await this.authorized(id, authorization)
    if (s.cancelled) return { id, status: 'cancelled' }
    if (Date.now() >= s.expiresAt) return { id, status: 'expired' }
    const { queue } = this.ready()
    const job = await queue.getJob(id)
    if (!job) return { id, status: Date.now() >= s.uploadUntil ? 'expired' : 'awaiting-upload', originalBytes: s.originalBytes }
    const rawState = await job.getState()
    const state = rawState==='prioritized'?'waiting':rawState
    // Queue position and approximate time to start, based on recent completed jobs.
    let position: number | null = null
    if (state === 'waiting') {
      const waiting = [...await queue.getWaiting(0,this.config.capacity-1), ...await queue.getPrioritized(0,this.config.capacity-1)]
      const index = waiting.findIndex((item) => item.id === id)
      if (index >= 0) position = index + 1
    }
    const etaSeconds = position === null ? null : await this.waitingEstimate(position,routeKey(job.data))
    const outputBytes = state === 'completed' && Number.isSafeInteger(job.returnvalue?.outputBytes) && job.returnvalue.outputBytes > 0 ? job.returnvalue.outputBytes : null
    const convertedBytes = state === 'completed' && Number.isSafeInteger(job.returnvalue?.convertedBytes) && job.returnvalue.convertedBytes > 0 ? job.returnvalue.convertedBytes : null
    return { id, status: state, outputFormat: s.outputFormat, previewKind: s.purpose === 'preview' ? previewKind(s.inputFormat) : null, position, etaSeconds, convertedBytes, compressionApplied: state === 'completed' ? job.returnvalue?.compressionApplied ?? false : null, warning: state === 'completed' ? job.returnvalue?.warning ?? null : null, compressionReductionPercent: outputBytes !== null && convertedBytes !== null ? Math.round((1 - outputBytes / convertedBytes) * 10000) / 100 : null, error: state === 'failed' ? (s.purpose === 'preview' ? 'Preview failed. The model may be unsupported or too complex.' : (job.failedReason === 'OUTPUT_CAPACITY' ? 'Temporary storage is full. Retry later.' : job.failedReason === 'INVALID_OUTPUT' ? 'Output validation failed. Try another format or a smaller model.' : job.failedReason === 'WORKER_DISK_CAPACITY' ? 'Not enough temporary disk space on the worker for this model.' : job.failedReason === 'JOB_DEADLINE_OR_INTERRUPTED' ? 'Processing exceeded the worker time limit or was interrupted.' : job.failedReason === 'PROCESS_RESOURCE_LIMIT' ? 'Worker process stopped at a resource limit. Try a less complex model or increase the worker budget.' : job.failedReason === 'INVALID_OR_COMPLEX_MODEL' ? 'Model could not be imported or exceeds the configured geometry limits.' : 'Conversion failed. Check the input file, missing dependencies or model complexity.')) : null, progress: typeof job.progress === 'number' ? job.progress : null, originalBytes: s.originalBytes, outputBytes, reductionPercent: outputBytes === null ? null : Math.round((1 - outputBytes / s.originalBytes) * 10000) / 100 }
  }
  async cancel(id: string, authorization?: string) {
    await this.authorized(id, authorization)
    return this.lock(id, async () => {
      const s = await this.authorized(id, authorization)
      if (s.cancelled) return { id, status: 'cancelled' }
      const { queue } = this.ready()
      const job = await queue.getJob(id)
      if (job) {
        const state = await job.getState()
        if(state==='active'){
          await this.ready().redis.set(cancelKey(id),'1','EX',3700)
          await this.markCancelled(s)
          return {id,status:'cancelled'}
        }
        const releasablePreview = s.purpose === 'preview' && ['completed', 'failed'].includes(state)
        if (!releasablePreview && !['waiting', 'delayed', 'paused', 'prioritized'].includes(state)) throw new ConflictException('Only waiting jobs or finished preview jobs can be released')
        try { await job.remove() } catch { throw new ConflictException('Job already started; cancellation unavailable') }
      }
      // Do not delete the object before the signed PUT expires; otherwise it can be recreated.
      await this.markCancelled(s)
      return { id, status: 'cancelled' }
    })
  }
  async previewOutput(id: string, authorization?: string) {
    const parent = await this.authorized(id, authorization)
    if (parent.purpose === 'preview' || parent.cancelled || Date.now() >= parent.expiresAt) throw new ConflictException('Output not available for preview')
    const { queue } = this.ready()
    const job = await queue.getJob(id)
    if (!job || await job.getState() !== 'completed') throw new ConflictException('Output not ready')
    const object = await this.storage.head(parent.outputKey)
    if (!object?.ContentLength || !object.ETag) throw new NotFoundException('Output unavailable')
    // The child has its own slot, token, keys and retention. Copy in storage, never buffer bytes in the API.
    const child = await this.create({ filename: 'output.' + parent.outputFormat.toLowerCase(), size: object.ContentLength, outputFormat: 'GLB', compression: 'None', purpose: 'preview', ...(parent.packageOutput?{bundleEntry:packageOutputEntry(parent.outputFormat,parent.compression,parent.bundleEntry)}:{}) }, true)
    try {
      const session = await this.authorized(child.id, 'Bearer ' + child.token)
      await this.storage.copy(parent.outputKey, session.inputKey, object.ETag)
      await this.submit(child.id, 'Bearer ' + child.token)
      return { id: child.id, token: child.token, expiresAt: child.expiresAt }
    } catch (error) {
      await this.cancel(child.id, 'Bearer ' + child.token).catch(() => undefined)
      throw error
    }
  }
  async download(id: string, authorization?: string) {
    const s = await this.authorized(id, authorization)
    if (s.cancelled || Date.now() >= s.expiresAt) throw new ConflictException('Job expired or cancelled')
    const { queue } = this.ready()
    const job = await queue.getJob(id)
    if (!job || await job.getState() !== 'completed') throw new ConflictException('Output not ready')
    const output = await this.storage.head(s.outputKey)
    if (!output || !output.ContentLength) throw new NotFoundException('Output unavailable')
    if (s.purpose === 'preview' && output.ContentLength > PREVIEW_MAX_BYTES) throw new ConflictException('Preview exceeds size limit')
    const format = s.purpose === 'preview' ? previewKind(s.inputFormat) : s.packageOutput?'ZIP':s.outputFormat
    const seconds = Math.min(this.config.downloadSeconds, Math.floor((s.expiresAt - Date.now()) / 1000))
    if (seconds < 1) throw new ConflictException('Job expired')
    const filename=s.downloadName??((s.purpose === 'preview' ? 'preview.' : 'converted.') + format.toLowerCase())
    return { url: await this.storage.signDownload(s.outputKey, seconds, format, s.purpose === 'preview',filename), filename, expiresIn: seconds }
  }
  private startSweep() {
    if (this.closing || this.sweepTask || !this.storage.configured) return
    this.sweepTask = this.sweep().catch(() => this.log.warn('Temporary job cleanup will retry')).finally(() => { this.sweepTask = undefined })
  }
  private async sweep() {
    const { redis, queue } = this.ready()
    // Bounded work per pass, distributed per-session lock for multiple API replicas.
    const expired = await redis.zrangebyscore(due, '-inf', Date.now(), 'LIMIT', 0, 100)
    for (const id of expired) {
      if (this.closing) break
      try {
        await this.lock(id, async () => {
          const score = await redis.zscore(due, id)
          if (score === null || Number(score) > Date.now()) return
          const s = await this.read(id)
          const job = await queue.getJob(id)
          if (job && await job.getState() === 'active') {
            await redis.zadd(due, Date.now() + 60000, id)
            return
          }
          // A job may have been added but the HTTP request failed. Preserve until expiry.
          if (s && job && !s.cancelled && Date.now() < s.expiresAt) {
            await redis.zadd(due,s.expiresAt,id)
            return
          }
          if (job) await job.remove()
          if (s) {
            if(s.multipart)await this.storage.abortMultipart(s.inputKey,s.multipart.uploadId)
            await this.storage.remove(s.inputKey)
            await this.storage.remove(s.outputKey)
          }
          await redis.multi().del(sessionKey(id),cancelKey(id)).zrem(inputDue,id).hdel(reservedBytes,id).srem(slots, id).zrem(due, id).exec()
        })
      } catch { /* another replica owns the lock or cleanup failed; retry next pass */ }
    }
    // Free capacity for completed/failed jobs, retain their metadata until expiry.
    // Promote long-waiting jobs once, preserving FIFO among equally aged jobs.
    for(const job of await queue.getPrioritized(0,this.config.capacity-1)){
      if(job.priority>1 && Date.now()-job.timestamp>=120000){
        await job.changePriority({priority:1}).catch(()=>undefined)
      }
    }
    const reserved = await redis.smembers(slots)
    for (const id of reserved) {
      if (this.closing) break
      const job = await queue.getJob(id)
      if (!job || !['completed','failed'].includes(await job.getState())) continue
      await this.lock(id,async()=>{
        const s=await this.read(id)
        if(!s || s.cancelled || !await redis.sismember(slots,id))return
        const safeAt=s.multipart ? Date.now() : s.uploadUntil+60000
        const tx=redis.multi().srem(slots,id)
        if(!s.batchId && s.purpose!=='preview')tx.zadd(inputDue,safeAt,id)
        if(!s.batchId && (s.purpose==='preview'||job.failedReason)){
          const releaseAt=Math.min(s.expiresAt, Date.now()+(job.failedReason?300000:900000))
          s.expiresAt=releaseAt
          tx.set(sessionKey(id),JSON.stringify(s)).zadd(due,Math.max(safeAt,releaseAt),id)
        }
        await tx.exec()
      }).catch(()=>this.log.warn('Reservation cleanup will retry'))
    }
    for(const id of await redis.zrangebyscore(inputDue,'-inf',Date.now(),'LIMIT',0,100)){
      await this.lock(id,async()=>{
        if(await redis.zscore(inputDue,id)===null)return
        const s=await this.read(id)
        if(!s){await redis.zrem(inputDue,id);return}
        await this.storage.remove(s.inputKey)
        await redis.multi().hincrby(reservedBytes,id,-s.originalBytes).zrem(inputDue,id).exec()
      }).catch(()=>this.log.warn('Input cleanup will retry'))
    }
  }
  async onModuleDestroy() {
    this.closing = true
    if (this.timer) clearInterval(this.timer)
    await this.sweepTask
    await this.queue?.close()
    if (this.redis) this.redis.disconnect()
  }
}
