"""Bounded static mesh routes. Input preflight runs before this subprocess.
Work in millimetres, Z-up. OBJ uses metres, Y-up and PLY metres, Z-up.
"""
import math
import json
import os
import runpy
import struct
import sys
import zipfile
from array import array
from pathlib import Path

HERE = Path(__file__).parent
dense = runpy.run_path(str(HERE / 'dense-mesh-to-glb.py'))
mf = runpy.run_path(str(HERE / 'threemf-to-glb.py'))
LIMIT = int(os.environ.get('WORKER_MAX_TRIANGLES', '4000000'))


def triangles(vertices, indices, project, flip=False):
    for i in range(0, len(indices), 3):
        a, b, c = indices[i:i+3]
        yield tuple(x for k in ((a,c,b) if flip else (a,b,c))
                    for x in project(*vertices[k*3:k*3+3]))


def model_triangles(path):
    with zipfile.ZipFile(path) as archive:
        root = mf['find_root_part'](archive)
        reader = mf['GlbBuilder'](archive, root, None)
        unit = reader.part(root).unit.lower()
        scale = mf['UNIT_TO_METERS'][unit] * 1000
        visited = 0

        def visit(part, item, stack, transforms, mirrored):
            nonlocal visited
            oid, ref, matrix = item
            part = reader.part(ref or part.path)
            key = part.path, oid
            visited += 1
            if key in stack or len(stack) >= mf['MAX_DEPTH'] or visited > mf['MAX_NODES']:
                raise ValueError('component budget')
            if part.unit.lower() != unit:
                raise mf['Unsupported']('mixed component units')
            obj = part.objects[oid]
            if obj['type'] in mf['SKIP_OBJECT_TYPES']:
                return
            if matrix:
                a,b,c,d,e,f,g,h,i = matrix[:9]
                det = a*(e*i-f*h)-b*(d*i-f*g)+c*(d*h-e*g)
                if not det or not math.isfinite(det):
                    raise ValueError('singular transform')
                mirrored ^= det < 0
                transforms = (matrix,) + transforms

            def project(x,y,z):
                for a,b,c,d,e,f,g,h,i,u,v,w in transforms:
                    x,y,z = a*x+d*y+g*z+u, b*x+e*y+h*z+v, c*x+f*y+i*z+w
                return x*scale,y*scale,z*scale

            if obj['verts'] is not None:
                yield from triangles(obj['verts'], obj['tris'], project, mirrored)
            for child in obj['comps']:
                yield from visit(part, child, stack+(key,), transforms, mirrored)

        for item in reader.part(root).items:
            yield from visit(reader.part(root), item, (), (), False)


def source(path, ext):
    if ext == '3MF':
        return model_triangles(path)
    if ext == 'STL':
        return dense['stl_triangles'](path, *dense['stl_kind'](path))
    if ext == 'PLY':
        v,t,_ = dense['read_ply'](path, triangles_only=True)
        return triangles(v,t,lambda x,y,z:(1000*x,1000*y,1000*z))
    if ext == 'OBJ':
        with open(path,'rb') as f:
            for line in f:
                words = line.split()
                if not words or words[0].startswith(b'#'):
                    continue
                if (words[0] not in (b'v',b'f',b'vn',b'vt',b'o',b'g',b's',b'mtllib',b'usemtl')
                    or words[0] in (b'v',b'f') and (not line.startswith(words[0]+b' ') or len(words)!=4)):
                    raise dense['Unsupported']('complex OBJ')
        v,t,_ = dense['read_obj'](path)
        return triangles(v,t,lambda x,y,z:(1000*x,-1000*z,1000*y))
    raise ValueError('unexpected source')


def write_stl(out, t):
    x,y,z,b,c,d,e,f,g = t
    b,c,d,e,f,g = b-x,c-y,d-z,e-x,f-y,g-z
    normal = (c*g-d*f,d*e-b*g,b*f-c*e)
    length = math.hypot(*normal) or 1
    out.write(struct.pack('<12fH', *(n/length for n in normal), *t, 0))


def convert(path, output, ext, target):
    if target == 'PREVIEW':
        preview = runpy.run_path(str(HERE / 'preview_mesh.py'))
        _,count = dense['stl_kind'](path)
        count = count or sum(1 for _ in source(path, ext))
        step = max(1,math.ceil(count/preview['MAX_TRIANGLES']))
        positions = array('f')
        for i,t in enumerate(source(path, ext)):
            if i % step == 0:
                for x,y,z in zip(t[::3], t[1::3], t[2::3]):
                    positions.extend((x/1000,z/1000,-y/1000))
        axes = [positions[i::3] for i in range(3)]
        preview['write_positions'](output, positions, list(map(min,axes)), list(map(max,axes)))
        return
    count = 0
    lo, hi = [math.inf]*3, [-math.inf]*3
    with open(output,'wb') as out:
        if target == 'STL':
            out.write(bytes(84))
        if target == 'PLY':
            _,n = dense['stl_kind'](path)
            n = n or sum(1 for _ in source(path,ext))
            out.write(f'ply\nformat binary_little_endian 1.0\nelement vertex {3*n}\nproperty float x\nproperty float y\nproperty float z\nelement face {n}\nproperty list uchar int vertex_indices\nend_header\n'.encode())
        for count,t in enumerate(source(path,ext),1):
            if count > LIMIT or not all(math.isfinite(x) and abs(x)<=1e30 for x in t):
                raise ValueError('invalid mesh')
            if target == 'STL':
                for axis in range(3):
                    a,b,c=t[axis::3]
                    lo[axis]=min(lo[axis],a,b,c)
                    hi[axis]=max(hi[axis],a,b,c)
                write_stl(out,t)
            elif target == 'OBJ':
                for x,y,z in zip(t[::3],t[1::3],t[2::3]):
                    out.write(('v %.9g %.9g %.9g\n' % (x/1000,z/1000,-y/1000)).encode())
                out.write(f'f {3*count-2} {3*count-1} {3*count}\n'.encode())
            elif target == 'PLY':
                out.write(struct.pack('<9f',*(x/1000 for x in t)))
            else:
                raise ValueError('unexpected target')
        if not count:
            raise ValueError('empty mesh')
        if target == 'STL':
            out.seek(80)
            out.write(struct.pack('<I',count))
            with open(str(output)+'.bounds.json','w') as metrics:
                json.dump({'count':count,'bounds':lo+hi},metrics)
        if target == 'PLY':
            if n != count:
                raise ValueError('face count mismatch')
            for i in range(0,3*n,3):
                out.write(struct.pack('<Biii',3,i,i+1,i+2))


if __name__ == '__main__':
    try:
        convert(*sys.argv[1:])
    except (mf['Unsupported'], dense['Unsupported']):
        sys.exit(3)
