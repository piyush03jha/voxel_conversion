"""Repack self-contained, single-buffer glTF with no scene re-export."""
import base64
import json
import struct
import sys


def repack(source, output):
    with open(source,'rb') as f:
        doc=json.load(f)
    buffers=doc.get('buffers',[])
    if len(buffers)!=1 or any('uri' in image for image in doc.get('images',[])):
        return False
    buffer=buffers[0]
    uri=buffer.pop('uri','')
    prefix,_,data=uri.partition(',')
    if prefix not in ('data:application/octet-stream;base64','data:application/gltf-buffer;base64'):
        return False
    raw=base64.b64decode(data,validate=True)
    if len(raw)!=buffer['byteLength'] or not raw:
        raise ValueError('invalid buffer length')
    body=json.dumps(doc,separators=(',',':'),allow_nan=False).encode()
    body+=b' '*(-len(body)%4)
    padding=b'\x00'*(-len(raw)%4)
    size=28+len(body)+len(raw)+len(padding)
    with open(output,'wb') as f:
        f.write(struct.pack('<4sIII4s',b'glTF',2,size,len(body),b'JSON'))
        f.write(body)
        f.write(struct.pack('<I4s',len(raw)+len(padding),b'BIN\0'))
        f.write(raw)
        f.write(padding)
    return True


if __name__=='__main__':
    if not repack(*sys.argv[1:]):
        sys.exit(3)
