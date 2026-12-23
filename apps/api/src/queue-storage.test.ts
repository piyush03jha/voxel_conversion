import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateUpload, tokenHash } from './conversion/validation'
import { StorageService } from './conversion/storage.service'
import { ACCEPTED_FORMATS } from '../../../packages/shared/src/compatibility'

const good = { filename: 'model.stl', size: 100, outputFormat: 'GLB' }
test('metadata validation accepts large uploads and rejects invalid provider sizes', () => {
  assert.deepEqual(validateUpload(good), { inputFormat: 'STL', originalBytes: 100, outputFormat: 'GLB', compression: 'None', color: null })
  assert.equal(validateUpload({ ...good, size: 1024 ** 3, outputFormat:'STL', compression: 'High' }).compression, 'High')
  assert.throws(() => validateUpload({ ...good, color: '#ABCDEF' }))
  for (const bad of [{ size: 0 }, { size: 6 * 1024 ** 4 }, { size: Infinity }, { size: 1.5 }, { size: '10' }, { filename: '../test.stl' }, { filename: 'test.exe' }, { outputFormat: 'BVH' }, { outputFormat: 'FBX', compression: 'High' }, { color: '#abc' }, { compression: 'Extreme' }, { inputKey: 'arbitrary' }]) assert.throws(() => validateUpload({ ...good, ...bad }))
  assert.throws(() => validateUpload(null))
})
test('bearer token is hashed deterministically', () => {
  assert.equal(tokenHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})
test('presigned upload requires length, content type and conditional write', async () => {
  const keys = ['STORAGE_ENDPOINT', 'STORAGE_ACCESS_KEY_ID', 'STORAGE_SECRET_ACCESS_KEY', 'STORAGE_BUCKET']
  const old = keys.map((key) => process.env[key])
  Object.assign(process.env, { STORAGE_ENDPOINT: 'https://example.invalid', STORAGE_ACCESS_KEY_ID: 'fake-test-key', STORAGE_SECRET_ACCESS_KEY: 'fake-test-secret', STORAGE_BUCKET: 'test' })
  const storage = new StorageService()
  try {
    const url = new URL(await storage.signUpload('temporary/test/input.stl', 100, 60))
    assert.equal(url.searchParams.get('X-Amz-Expires'), '60')
    const headers = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
    for (const header of ['content-length', 'content-type', 'if-none-match']) assert.ok(headers.includes(header), header)
  } finally {
    storage.onModuleDestroy()
    keys.forEach((key, i) => { const value = old[i]; if (value === undefined) delete process.env[key]; else process.env[key] = value })
  }
})

test('preview requests are isolated and have fixed options', () => {
  for (const format of ACCEPTED_FORMATS) assert.equal(validateUpload({ ...good, filename:'model.'+format.toLowerCase(), purpose:'preview' }).purpose,'preview')
  assert.throws(()=>validateUpload({...good,purpose:'preview',compression:'High'}))
  assert.throws(()=>validateUpload({...good,purpose:'preview',outputFormat:'STL'}))
  assert.throws(()=>validateUpload({...good,purpose:'unknown'}))
})

test('bundle metadata and separate operations',()=>{
  assert.equal(validateUpload({filename:'a.obj',size:123,outputFormat:'GLB',bundleEntry:'folder/a.obj'}).bundleEntry,'folder/a.obj')
  for(const bundleEntry of ['../a.obj','/a.obj','a.gltf','a\\a.obj'])assert.throws(()=>validateUpload({filename:'a.obj',size:123,outputFormat:'GLB',bundleEntry}))
  assert.throws(()=>validateUpload({...good,compression:'High'}))
  assert.throws(()=>validateUpload({filename:'a.obj',size:123,outputFormat:'OBJ',compression:'High',bundleEntry:'a.obj'}))
})

test('package conversion, preview and same-format lossless compression',()=>{
  const source={filename:'root.gltf',size:12345,bundleEntry:'folder/root.gltf'}
  assert.equal(validateUpload({...source,outputFormat:'GLB',purpose:'preview'}).purpose,'preview')
  assert.equal(validateUpload({...source,outputFormat:'GLTF',compression:'Medium',packageOutput:true}).packageOutput,true)
  assert.throws(()=>validateUpload({...source,outputFormat:'GLTF',compression:'Medium'}))
  assert.throws(()=>validateUpload({...source,outputFormat:'GLB',compression:'High',packageOutput:true}))
  assert.equal(validateUpload({filename:'a.fbx',size:123,outputFormat:'OBJ',packageOutput:true}).packageOutput,true)
  assert.throws(()=>validateUpload({filename:'a.fbx',size:123,outputFormat:'GLB',packageOutput:true}))
})

test('size goals only apply to standalone same-format compression',()=>{
  const request={...good,outputFormat:'STL',compression:'High',size:4096,targetBytes:2048}
  assert.equal(validateUpload(request).targetBytes,2048)
  for(const targetBytes of [-1,1,Infinity,4096,3000.5]){
    assert.throws(()=>validateUpload({...request,targetBytes}))
  }
  assert.throws(()=>validateUpload({...request,compression:'None'}))
})
