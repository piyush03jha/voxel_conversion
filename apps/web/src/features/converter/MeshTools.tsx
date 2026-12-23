import {useEffect,useRef,useState} from 'react'
import type {Report} from './analysis'
import {LOCAL_MAX_BYTES} from './browser-route'
import {PrintNextStep} from '../guides/VoxelLinks'

const units={mm:1,cm:10,m:1000,in:25.4}
const format=(x:number)=>x.toLocaleString(undefined,{maximumSignificantDigits:6})
export default function MeshTools({file}:{file:File}){
  const [report,setReport]=useState<Report>()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [unit,setUnit]=useState<keyof typeof units>('mm')
  const [locked,setLocked]=useState(true)
  const [scale,setScale]=useState([1,1,1])
  const [color,setColor]=useState('#77cfa7')
  const [paint,setPaint]=useState(false)
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  const active=useRef<Worker|null>(null)
  useEffect(()=>()=>{clearTimeout(timer.current);active.current?.terminate()},[])
  if(!/\.(stl|obj|ply)$/i.test(file.name)||file.size>LOCAL_MAX_BYTES)return null
  function run(save=false){
    if(active.current)return
    setBusy(true);setError('')
    const worker=new Worker(new URL('./analysis.worker.ts',import.meta.url),{type:'module'})
    active.current=worker
    timer.current=setTimeout(()=>finish('Model analysis timed out.'),30000)
    function finish(message=''){
      clearTimeout(timer.current);worker.terminate();active.current=null;setError(message);setBusy(false)
    }
    worker.onerror=()=>finish('Local mesh tools unavailable.')
    worker.onmessage=({data})=>{
      if(data.report)setReport(data.report)
      if(data.blob){
        const link=document.createElement('a')
        link.href=URL.createObjectURL(data.blob)
        link.download=file.name.replace(/\.[^.]+$/,'')+'-scaled.'+(paint?'glb':'stl')
        link.click()
        setTimeout(()=>URL.revokeObjectURL(link.href),30000)
      }
      finish(data.error)
    }
    worker.postMessage({file,scale:save?scale:undefined,color:paint?color:undefined})
  }
  const topology=report?.topology
  return <details className="mesh-tools">
    <summary>Dimensions, print checks &amp; resize</summary>
    <p>Local geometry only. STL assumes millimetres. OBJ and PLY assume metres.</p>
    {!report&&<button className="job-action" disabled={busy} onClick={()=>run()}>{busy?'Checking mesh…':'Analyze model'}</button>}
    {error&&<p role="alert">{error}</p>}
    {report&&<>
      <p>{format(report.triangles)} {report.triangles===1?'triangle':'triangles'} · {format(report.vertices)} vertex records · {format(report.area)} mm²
        {report.volume!==null?' · '+format(report.volume/1000)+' cm³ estimated':''}</p>
      <p>{report.degenerate} degenerate faces · {topology?
        [topology.parts+' connected component(s)',topology.open+' boundary edges',topology.nonManifold+' non-manifold edges',topology.winding+' winding conflicts'].join(' · '):
        'Edge checks skipped above 100,000 triangles.'} {report.inward&&'Check inward-facing normals.'}</p>
      <p>Check wall thickness, intersections and supports in your slicer before printing.</p>
      <div className="dimensions">
        {report.dimensions.map((d,i)=><label key={i}>{['Width','Depth','Height'][i]}
          <input type="number" step="any" min="0" disabled={!d} value={Number((d*scale[i]/units[unit]).toPrecision(8))}
            onChange={e=>{
              const factor=Number(e.target.value)*units[unit]/d
              setScale(scale.map((v,k)=>locked||k===i?factor:v))
            }}/>
        </label>)}
        <label>Units<select value={unit} onChange={e=>setUnit(e.target.value as keyof typeof units)}>{Object.keys(units).map(u=><option key={u}>{u}</option>)}</select></label>
      </div>
      <label><input type="checkbox" checked={locked} onChange={()=>{setLocked(!locked);setScale([1,1,1])}}/> Lock proportions</label>
      <button className="text-button" onClick={()=>setScale([1,1,1])}>Reset dimensions</button>
      <label><input type="checkbox" checked={paint} onChange={()=>setPaint(!paint)}/> Export solid color GLB</label>
      {paint&&<div className="paint"><input aria-label="Color" type="color" value={/^#[a-f0-9]{6}$/i.test(color)?color:'#000000'} onChange={e=>setColor(e.target.value)}/>
        <input aria-label="HEX color" maxLength={7} value={color} onChange={e=>setColor(e.target.value)}/></div>}
      <button className="job-action" onClick={()=>run(true)} disabled={busy||scale.some(x=>x<0.0001||x>10000)||paint&&!/^#[a-f0-9]{6}$/i.test(color)}>Download scaled {paint?'GLB':'STL'}</button>
      <p>Exports a separate geometry copy. The original conversion settings stay unchanged.</p>
      <PrintNextStep placement="print_check"/>
    </>}
  </details>
}
