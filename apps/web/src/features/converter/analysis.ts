import {readMesh} from './mesh-codec'

// Exact coordinate welding avoids merging nearby but distinct surfaces.
export function inspectMesh(mesh:ReturnType<typeof readMesh>){
  const {indices,positions}=mesh
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity]
  const ids=new Map<string,number>()
  const edges=new Map<number,number>()
  const parents:number[]=[]
  const detailed=indices.length<=300000
  function root(id:number){
    while(parents[id]!==id){parents[id]=parents[parents[id]];id=parents[id]}
    return id
  }
  function point(index:number){
    const i=3*index
    const p=[positions[i]*1000,-positions[i+2]*1000,positions[i+1]*1000]
    for(let j=0;j<3;j++){
      lo[j]=Math.min(lo[j],p[j])
      hi[j]=Math.max(hi[j],p[j])
    }
    return p
  }
  function weld(p:number[]){
    const key=p.join(',')
    let id=ids.get(key)
    if(id===undefined){id=parents.length;parents.push(id);ids.set(key,id)}
    return id
  }
  function edge(a:number,b:number){
    const key=Math.min(a,b)*1000000+Math.max(a,b)
    // Count in high bits and sum of edge directions in low bits.
    edges.set(key,(edges.get(key)??0)+1000000+(a<b?1:-1))
    parents[root(a)]=root(b)
  }
  let area=0,volume=0,degenerate=0
  for(let i=0;i<indices.length;i+=3){
    const a=point(indices[i]),b=point(indices[i+1]),c=point(indices[i+2])
    const [x,y,z]=b.map((v,k)=>v-a[k]),[u,v,w]=c.map((t,k)=>t-a[k])
    const nx=y*w-z*v,ny=z*u-x*w,nz=x*v-y*u
    const magnitude=Math.hypot(nx,ny,nz)
    if(!magnitude){degenerate++;continue}
    area+=magnitude/2
    volume+=(a[0]*nx+a[1]*ny+a[2]*nz)/6
    if(detailed){
      const [p,q,r]=[a,b,c].map(weld)
      edge(p,q);edge(q,r);edge(r,p)
    }
  }
  let open=0,nonManifold=0,winding=0
  for(const value of edges.values()){
    const count=Math.round(value/1000000)
    if(count===1)open++
    else if(count>2)nonManifold++
    else if(value!==2000000)winding++
  }
  const parts=parents.filter((v,i)=>v===i).length
  const closed=detailed&&!open&&!nonManifold&&!winding&&!degenerate&&parts===1
  return {dimensions:hi.map((x,i)=>x-lo[i]),triangles:indices.length/3,vertices:positions.length/3,
    area,volume:closed?Math.abs(volume):null,inward:closed&&volume<0,degenerate,
    topology:detailed?{open,nonManifold,winding,parts}:null}
}
export type Report=ReturnType<typeof inspectMesh>
