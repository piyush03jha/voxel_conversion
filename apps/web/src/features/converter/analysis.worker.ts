import {inspectMesh} from './analysis'
import {readMesh,resizedMesh} from './mesh-codec'
import {getFormatFromFilename} from './compatibility'
import {LOCAL_MAX_BYTES} from './browser-route'

self.onmessage=async({data}:{data:{file:File;scale?:number[];color?:string}})=>{
  try{
    const format=getFormatFromFilename(data.file.name)
    if(!format||data.file.size>LOCAL_MAX_BYTES)throw Error()
    const mesh=readMesh(await data.file.arrayBuffer(),format)
    self.postMessage(data.scale?{blob:resizedMesh(mesh,data.scale,data.color)}:{report:inspectMesh(mesh)})
  }catch{self.postMessage({error:'Local inspection supports simple triangle meshes within the browser limits. Conversion is still available.'})}
}
