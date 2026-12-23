# Converter pipeline

## Deployment

Roll out the worker and API together before shipping the web bundle. Existing deployments keep explicitly configured values. Set JOB_RETENTION_SECONDS=7200 to use the new two-hour default after submission. The upload window is separate. Keep public admission disabled until the sandbox, object storage and production worker image pass integration tests.

- TEMP_INPUT_BUDGET_GIB covers outstanding and retained source bytes plus outputs reserved atomically just before publication. Each storage copy has its own reservation. An output can be declined if capacity changes during processing. Keep provider lifecycle rules for orphan cleanup.
- CLIENT_UPLOADS_PER_MINUTE defaults to 12 per observed client address. UPLOADS_PER_MINUTE remains a global guard. An unconfigured reverse proxy may share one address across visitors. Check proxy topology before enabling public traffic. The API does not trust arbitrary forwarded headers.
- A completed standalone input preview can be reused from the same tab for the same File object. A bearer-authorized copy checks the source ETag, size and format. This saves another client upload but still requires storage space for a copy.
- The minute sweep schedules standalone preview expiry after 15 minutes and failed sessions after five minutes. Ordinary completed inputs are released when safe. Single PUT cleanup waits until signed URLs expire plus one minute. Batch sources remain available for dependent operations through normal retention. Existing signed downloads can remain valid until their expiry or object removal.
- New conversions use size classes, with previews lower priority. The sweep promotes work waiting at least two minutes. ETA prefers three or more recent samples for the route and size class and falls back to pooled conversion data. Cancellation signals the worker through Redis. Active subprocesses are interrupted cooperatively through the existing abort and process-group cleanup path.

## Geometry and files

- Direct exports support STL to OBJ or PLY, OBJ or PLY to STL, and core 3MF to STL or OBJ. The supported subset uses Z-up millimetres for STL, Z-up metres for PLY and Y-up metres for OBJ. These static exports omit materials. Complex content explicitly reported as unsupported can use Blender. Corrupt inputs and exhausted resource budgets do not trigger retries.
- The direct STL writer collects transformed bounds and facet count. Verification checks the serialized geometry against both, with floating-point tolerance. This checks serialization. Regression fixtures separately check scale, orientation and component transforms.
- Embedded single-buffer glTF with compatible buffer data can be repacked directly to GLB under a bounded size threshold. GLB optimization keeps the original if the candidate grows or loses an entire checked category of scene data. These checks cannot guarantee visual equivalence.
- Packaged OBJ files may reference local material files. The packager checks dependencies, paths and archive CRCs. Single-file OBJ still rejects material libraries.
- Compression targets are best effort. The web app selects a preset from the requested ratio. For STL, OBJ and PLY the worker also estimates a decimation ratio from the uncompressed export size, retaining a floor of 30 percent for the modifier. GLB and lossless 3MF use the selected preset. Check the reported result before use.

## Viewer and inspection

Browser input limits are 5, 10 or 20 MiB based on available device memory hints, with a separate 200,000 triangle ceiling. Large binary STL inputs can display a progressive sample up to 40 million source facets. The sample is never passed to conversion. Once both geometry previews are loaded, Compare links their cameras. Each model is fitted independently, so compare numeric dimensions for scale.

Local mesh tools accept supported simple STL, OBJ and PLY inputs. They report dimensions, vertex records, area, degeneracy and triangle counts. Exact vertex welding, edge checks, connected components and signed volume estimation are bounded to 100,000 faces. Volume requires one consistently oriented closed component. Intersections, wall thickness, supports and mechanical strength require separate review. Resizing produces a separate STL or a solid-color GLB. Color uses a material on the exported geometry. The original file is unchanged.

## Developer checks

Run npm run setup, npm test, npm run build, npm run lint, npm run test:browser, npm run test:batch, npm run test:native, npm run test:large, npm run test:export and npm run test:direct. Run npm run test:units in a Blender environment with the pinned 3MF add-on. For the queue lifecycle test, build the API and set TEST_REDIS_URL to a disposable empty Redis instance before running npm run smoke:lifecycle. That test uses in-memory storage. Run the separate storage and conversion smoke tests against isolated infrastructure.
