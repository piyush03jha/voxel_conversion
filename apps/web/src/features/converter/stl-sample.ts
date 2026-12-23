// Read fixed-size windows and retain only evenly spaced facets, never the entire upload.
export async function sampleStl(file:File,signal:AbortSignal,update:(sample:File)=>void){
  const header=new DataView(await file.slice(0,84).arrayBuffer())
  const count=header.getUint32(80,true)
  if(!count || count*50+84!==file.size || count>40000000)return
  const budget=window.innerWidth<700?40000:85000
  const step=Math.ceil(count/budget)
  const bytes=new Uint8Array(84+Math.ceil(count/step)*50)
  const view=new DataView(bytes.buffer)
  let saved=0,partial=false
  for(let first=0;first<count;first+=32768){
    signal.throwIfAborted()
    const end=Math.min(count,first+32768)
    const chunk=new Uint8Array(await file.slice(84+50*first,84+50*end).arrayBuffer())
    signal.throwIfAborted()
    for(let i=Math.ceil(first/step)*step;i<end;i+=step){
      const start=(i-first)*50
      bytes.set(chunk.subarray(start,start+48),84+50*saved++)
    }
    if(end===count||(!partial&&saved>=12000)){
      view.setUint32(80,saved,true)
      update(new File([bytes.subarray(0,84+50*saved)],'sample.stl'))
      partial=true
    }
  }
}
