// Use an isolated, throwaway Redis. Storage is intentionally in memory.
import assert from 'node:assert/strict'
import {QueueService} from '../dist/apps/api/src/conversion/queue.service.js'
import {reservedBytes,reserveOutput,cancelKey} from '../dist/packages/shared/src/jobs.js'
import {Worker} from 'bullmq'
if(!process.env.TEST_REDIS_URL)throw Error('Set TEST_REDIS_URL to an empty test Redis instance')
Object.assign(process.env,{QUEUE_TEST_MODE:'true',QUEUE_ACCEPT_JOBS:'true',REDIS_URL:process.env.TEST_REDIS_URL})
const objects=new Map()
const storage={configured:true,async head(key){return objects.get(key)},async signUpload(key,size){
  objects.set(key,{ContentLength:size,ETag:'"abc"'})
  return key
},async copy(from,to){objects.set(to,objects.get(from))},async remove(key){objects.delete(key)}}
const service=new QueueService(storage)
await service.onModuleInit()
const {redis,queue}=service
const auth=s=>'Bearer '+s.token
const body={filename:'shape.stl',size:300,outputFormat:'GLB'}
let worker
try{
  const preview=await service.singleUpload({...body,purpose:'preview'},'127.0.0.1')
  await service.submit(preview.id,auth(preview))
  assert.equal((await service.status(preview.id,auth(preview))).position,1)
  assert.equal(await redis.eval(reserveOutput,1,reservedBytes,preview.id,101,400),0)
  assert.equal(await redis.eval(reserveOutput,1,reservedBytes,preview.id,100,400),1)
  const until=async (s,state)=>{
    for(let i=0;i<100;i++){
      if((await service.status(s.id,auth(s))).status===state)return
      await new Promise(resolve=>setTimeout(resolve,50))
    }
    throw Error('Did not reach '+state)
  }
  worker=new Worker(queue.name,async job=>{
    if(job.data.purpose==='conversion'){
      for(let i=0;i<100 && !await redis.exists(cancelKey(job.id));i++)await new Promise(resolve=>setTimeout(resolve,50))
      assert.ok(await redis.exists(cancelKey(job.id)))
    }
    return {outputBytes:100}
  },{connection:{url:process.env.TEST_REDIS_URL}})
  await until(preview,'completed')
  await assert.rejects(service.reuse(preview.id,body,'Bearer '+'0'.repeat(64)))
  const child=await service.reuse(preview.id,body,auth(preview))
  assert.equal(child.reused,true)
  await service.submit(child.id,auth(child))
  await until(child,'active')
  await service.cancel(child.id,auth(child))
  await until(child,'cancelled')
  assert.ok(await redis.exists(cancelKey(child.id)))
  await worker.close()
  await service.sweep()
  assert.equal(await redis.scard('formshift:{sessions}:slots'),0)
  console.log('PASS preview reuse, isolation, queue position, output budget, active cancellation and slot release')
} finally {
  await worker?.close()
  await service.onModuleDestroy()
}
