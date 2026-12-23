import { test } from 'node:test'
import assert from 'node:assert/strict'
import { optimizationArgs } from './process'
import { ACCEPTED_FORMATS } from '../../../packages/shared/src/compatibility'
import { previewKind, jobOutputKey } from '../../../packages/shared/src/preview'
import { checkJob } from './contract'
import { verifyGlb } from './storage'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversionJobData } from '../../../packages/shared/src/jobs'
const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const good: ConversionJobData = { inputKey: 'temporary/' + id + '/input.stl', outputKey: 'temporary/' + id + '/output.glb', inputFormat: 'STL', outputFormat: 'GLB', originalBytes: 134, compression: 'None', color: null, etag: '"etag"', expiresAt: 2000 }
test('worker rejects unexpected keys, expiry, size and unimplemented options', () => {
  assert.doesNotThrow(() => checkJob(id, good, 1000))
  assert.doesNotThrow(() => checkJob(id, {...good,originalBytes:1024**3},1000))
  for (const value of [{ ...good, inputKey: '../etc/passwd' }, { ...good, expiresAt: 999 }, { ...good, originalBytes: 0 }, { ...good, inputFormat: 'OBJ' as const }, { ...good, outputFormat: 'STL' as const }, { ...good, outputFormat: 'BVH' as const, outputKey: 'temporary/' + id + '/output.bvh' }, { ...good, color: '#000000' }]) assert.throws(() => checkJob(id, value, 1000))
})
test('existing input routing and compression presets', () => {
  for (const format of ['STL', 'OBJ', 'FBX', 'GLB', 'GLTF', '3MF', 'PLY', 'USD', 'USDA', 'USDC', 'USDZ', 'ABC', 'BVH', 'SVG', 'PDF'] as const) {
    assert.doesNotThrow(() => checkJob(id, { ...good, inputFormat: format, inputKey: 'temporary/' + id + '/input.' + format.toLowerCase(), compression: 'None' }, 1000))
  }
  assert.doesNotThrow(() => checkJob(id, { ...good, inputFormat:'PLY', inputKey:'temporary/'+id+'/input.ply', outputFormat: 'PLY', outputKey: 'temporary/' + id + '/output.ply', compression: 'High' }, 1000))
  assert.throws(() => checkJob(id, { ...good, outputFormat: 'FBX', outputKey: 'temporary/' + id + '/output.fbx', compression: 'High' }, 1000))
  for (const [level, size] of [['Low', '2048'], ['Medium', '1024'], ['High', '1024']] as const) {
    const args = optimizationArgs(level, false, 'in.glb', 'out.glb')
    assert.equal(args[args.indexOf('--texture-size') + 1], size)
    assert.equal(args[args.indexOf('--simplify') + 1], level === 'High' ? 'true' : 'false')
    const animated = optimizationArgs(level, true, 'in.glb', 'out.glb')
    assert.equal(animated[animated.indexOf('--simplify') + 1], 'false')
  }
})
test('GLB verification rejects corrupt header', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formshift-test-'))
  try {
    const file = join(dir, 'bad.glb')
    await writeFile(file, Buffer.alloc(100))
    await assert.rejects(verifyGlb(file, 200))
    await assert.rejects(verifyGlb(file, 50))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('preview job uses dedicated GLB/PNG output key and fixed compression',()=>{
  const data={...good,purpose:'preview' as const,inputFormat:'PDF' as const,inputKey:'temporary/'+id+'/input.pdf',outputKey:'temporary/'+id+'/output.png'}
  assert.doesNotThrow(()=>checkJob(id,data,1000))
  for(const inputFormat of ACCEPTED_FORMATS){
    const candidate={...data,inputFormat,inputKey:'temporary/'+id+'/input.'+inputFormat.toLowerCase(),outputKey:jobOutputKey(id,inputFormat,'GLB','preview')}
    assert.doesNotThrow(()=>checkJob(id,candidate,1000))
    assert.equal(previewKind(inputFormat),inputFormat==='PDF'||inputFormat==='SVG'?'PNG':'GLB')
  }
  assert.throws(()=>checkJob(id,{...data,outputKey:good.outputKey},1000))
  assert.throws(()=>checkJob(id,{...data,compression:'Low'},1000))
})

test('batch dependency bundle contract',()=>{
  const bundled={...good,inputFormat:'OBJ' as const,inputKey:'temporary/'+id+'/input.zip',bundleEntry:'folder/model.obj'}
  assert.doesNotThrow(()=>checkJob(id,bundled,1000))
  assert.throws(()=>checkJob(id,{...bundled,bundleEntry:'../model.obj'},1000))
  assert.throws(()=>checkJob(id,{...bundled,inputKey:'temporary/'+id+'/input.obj'},1000))
  assert.throws(()=>checkJob(id,{...good,compression:'High'},1000))
})

test('package output key follows package operation',()=>{
  const bundle={...good,inputFormat:'OBJ' as const,inputKey:'temporary/'+id+'/input.zip',bundleEntry:'folder/model.obj'}
  assert.doesNotThrow(()=>checkJob(id,{...bundle,purpose:'preview'},1000))
  const compressed={...bundle,outputFormat:'OBJ' as const,compression:'High' as const,packageOutput:true,outputKey:'temporary/'+id+'/output.zip'}
  assert.doesNotThrow(()=>checkJob(id,compressed,1000))
  assert.throws(()=>checkJob(id,{...compressed,outputKey:good.outputKey},1000))
})

test('single GLB compression measures the original and retains it if the optimizer fails', async()=>{
  const {convertJob}=await import('./process')
  const dir=await mkdtemp(join(tmpdir(),'formshift-glb-'))
  try{
    const path=join(dir,'input.glb')
    const json=JSON.stringify({asset:{version:'2.0'},meshes:[{primitives:[]}],buffers:[{byteLength:4}]})
    const size=Math.ceil(json.length/4)*4
    const bytes=Buffer.alloc(32+size)
    bytes.write('glTF');bytes.writeUInt32LE(2,4);bytes.writeUInt32LE(bytes.length,8)
    bytes.writeUInt32LE(size,12);bytes.write('JSON',16);bytes.write(json.padEnd(size),20)
    bytes.writeUInt32LE(4,20+size);bytes.write('BIN',24+size)
    await writeFile(path,bytes)
    const config={sandbox:'trusted-local',python:'python3',scriptsDir:join(process.cwd(),'../worker/scripts'),
      optimizer:'/bin/false',maxOutputBytes:1024,threads:1,timeoutMs:10000,optimizerTimeoutMs:5000,memoryMb:128,
      maxTriangles:100,maxCells:100,maxArchiveMb:512,optimizerHeapMb:128} as import('./config').WorkerConfig
    const result=await convertJob(config,dir,path,'GLB','GLB','Low',new AbortController().signal)
    assert.equal(result.path,path)
    assert.equal(result.convertedBytes,bytes.length)
    assert.equal(result.compressionApplied,false)
  }finally{await rm(dir,{recursive:true,force:true})}
})
