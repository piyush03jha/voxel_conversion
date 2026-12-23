#!/usr/bin/env python3
"""Basic format checks, not full semantic validation."""
import os
import json
import math
import struct
import sys
import zipfile
import xml.etree.ElementTree as ET

def check(path, ext, packaged=False):
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(4096)
    if not size:
        raise ValueError("empty output")
    if ext == "STL":
        if len(head) < 84 or size != 84 + 50 * struct.unpack_from("<I", head, 80)[0] or size == 84:
            raise ValueError("bad binary STL")
        lo=[math.inf]*3
        hi=[-math.inf]*3
        with open(path,"rb") as stream:
            stream.seek(84)
            for block in iter(lambda: stream.read(500000), b""):
                for record in struct.iter_unpack("<12fH",block):
                    if not all(map(math.isfinite,record[:12])):
                        raise ValueError("non-finite STL")
                    for axis in range(3):
                        a,b,c=record[3+axis],record[6+axis],record[9+axis]
                        lo[axis]=min(lo[axis],a,b,c)
                        hi[axis]=max(hi[axis],a,b,c)
        metrics=path+'.bounds.json'
        if os.path.exists(metrics):
            with open(metrics) as f:
                expected=json.load(f)
            if expected['count']!=(size-84)//50 or not all(math.isclose(a,b,rel_tol=1e-6,abs_tol=1e-5) for a,b in zip(lo+hi,expected['bounds'])):
                raise ValueError('STL dimension or triangle count mismatch')
    elif ext == "PLY":
        if not head.startswith(b"ply") or b"end_header" not in head or b"element vertex " not in head or b"element face " not in head:
            raise ValueError("bad PLY")
    elif ext == "OBJ":
        with open(path, "rb") as f:
            found = False
            for line in f:
                line = line.lstrip()
                if line.split(None, 1)[:1] == [b"mtllib"] and not packaged:
                    raise ValueError("external OBJ material")
                if line.startswith(b"f "):
                    found = True
            if not found:
                raise ValueError("empty OBJ")
    elif ext == "FBX":
        if not head.startswith(b"Kaydara FBX Binary"):
            raise ValueError("bad FBX")
    elif ext in ("USD", "USDA", "USDC"):
        if not head.startswith((b"#usda", b"PXR-USDC")):
            raise ValueError("bad USD")
        if ext == "USDA" and not head.startswith(b"#usda") or ext == "USDC" and not head.startswith(b"PXR-USDC"):
            raise ValueError("incorrect USD encoding")
    elif ext in ("3MF", "USDZ"):
        with zipfile.ZipFile(path) as z:
            entries = z.infolist()
            if not entries or len(entries) > 10000 or sum(e.file_size for e in entries) > 512 * 1024 * 1024:
                raise ValueError("archive limits")
            if ext == "3MF" and not {"[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model"}.issubset(z.namelist()):
                raise ValueError("bad 3MF")
            if ext == "USDZ" and (not entries[0].filename.lower().endswith((".usd", ".usda", ".usdc")) or any(e.compress_type != zipfile.ZIP_STORED for e in entries)):
                raise ValueError("bad USDZ")
    elif ext == "ABC":
        if not head.startswith((b"Ogawa", b"\x89HDF\r\n\x1a\n")):
            raise ValueError("bad Alembic")
    elif ext == "BVH":
        if not head.lstrip().startswith(b"HIERARCHY"):
            raise ValueError("bad BVH")
    elif ext == "SVG":
        if ET.parse(path).getroot().tag not in ("svg", "{http://www.w3.org/2000/svg}svg"):
            raise ValueError("bad SVG")
    elif ext == "PDF":
        if not head.startswith(b"%PDF-"):
            raise ValueError("bad PDF")
    else:
        raise ValueError("unsupported output")

if __name__ == "__main__":
    check(sys.argv[1], sys.argv[2], sys.argv[3:] == ["--package"])
