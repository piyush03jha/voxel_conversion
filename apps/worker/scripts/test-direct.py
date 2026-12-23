import json, pathlib, runpy, struct, subprocess, sys, tempfile, unittest
HERE = pathlib.Path(__file__).parent
units = runpy.run_path(str(HERE/'test-units.py'))

class Direct(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            def convert(src,target):
                out = root/('out.'+target.lower())
                subprocess.run([sys.executable,'-I',str(HERE/'direct-mesh.py'),str(src),str(out),src.suffix[1:].upper(),target],check=True)
                return out
            for unit,factor in [('millimeter',1),('inch',25.4),('meter',1000)]:
                src = root/'source.3mf'
                units['fixture'](src,unit)
                stl = convert(src,'STL')
                verify=[sys.executable,'-I',str(HERE/'verify-output.py'),str(stl),'STL']
                subprocess.run(verify,check=True)
                metrics=pathlib.Path(str(stl)+'.bounds.json')
                data=json.loads(metrics.read_text())
                data['bounds'][0]+=1
                metrics.write_text(json.dumps(data))
                self.assertNotEqual(subprocess.run(verify,capture_output=True).returncode,0)
                stl=convert(src,'STL')
                for model in [stl,convert(src,'OBJ'),convert(stl,'OBJ'),convert(stl,'PLY')]:
                    n,dims = units['bounds'](model if model==stl else convert(model,'STL'))
                    self.assertEqual(n,4)
                    for i,d in enumerate(dims):
                        self.assertAlmostEqual(d/(20*(i+1)*factor),1,places=5)
                data=convert(stl,'PREVIEW').read_bytes()
                doc=json.loads(data[20:20+struct.unpack_from('<I',data,12)[0]])
                self.assertEqual(doc['accessors'][0]['count'],12)

    def test_package_materials(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=pathlib.Path(tmp)/'model.obj'
            path.write_text('mtllib model.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n')
            cmd=[sys.executable,'-I',str(HERE/'verify-output.py'),str(path),'OBJ']
            self.assertNotEqual(subprocess.run(cmd,capture_output=True).returncode,0)
            subprocess.run(cmd+['--package'],check=True)

if __name__=='__main__':unittest.main()
