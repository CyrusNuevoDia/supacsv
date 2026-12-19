# Changelog

## [0.1.3](https://github.com/CyrusNuevoDia/supacsv/compare/ts-v0.1.2...ts-v0.1.3) (2026-12-19)


### Bug Fixes

* **ts:** resolve client worker pool, preload, abort, and cursor defects ([e6631ce](https://github.com/CyrusNuevoDia/supacsv/commit/e6631cedff3fe9af5c06d9cbb9a7d7f384851d3e))
* **ts:** resolve core parser, streaming, BOM, projection, and encoder defects ([d5d15a2](https://github.com/CyrusNuevoDia/supacsv/commit/d5d15a228c89a360c6dda7246a0aa0506a3f399a))
* **ts:** resolve parallel thread pool, shared-f64 barrier, header, and encode defects ([a884289](https://github.com/CyrusNuevoDia/supacsv/commit/a88428996d52ca55557f832b63ccd8608564427b))

## [0.1.2](https://github.com/CyrusNuevoDia/supacsv/compare/ts-v0.1.1...ts-v0.1.2) (2026-12-11)


### Bug Fixes

* **ts:** standardize blank-line skipping in delimiter detection, parallel headers, and empty columnar results ([0c129ff](https://github.com/CyrusNuevoDia/supacsv/commit/0c129ff2eef1be13d7fa0b89c369a0b52af575a8))

## [0.1.1](https://github.com/CyrusNuevoDia/supacsv/compare/ts-v0.1.0...ts-v0.1.1) (2026-12-11)


### Bug Fixes

* **ts:** harden WASM projection, parallel columnar, and streaming skip edge cases ([1eb8e1b](https://github.com/CyrusNuevoDia/supacsv/commit/1eb8e1ba9ca37e4dd96a1e06e90b8985fdee57de))
* **ts:** support ReadableStream and iterable inputs in browser stream.parse ([c27e587](https://github.com/CyrusNuevoDia/supacsv/commit/c27e587a11ddc6e94a4a18640843ec62bd1bb60d))

## 0.1.0 (2026-12-08)


### ⚠ BREAKING CHANGES

* **ts:** remove packed option and always return packed columns in client/parallel

### Features

* **ts:** remove packed option and always return packed columns in client/parallel ([6ccf4a9](https://github.com/CyrusNuevoDia/supacsv/commit/6ccf4a9ef8473b8f03669b256de43e722afba752))
* **ts:** unify root entrypoint to async-by-default with sync subpath ([1ec60fa](https://github.com/CyrusNuevoDia/supacsv/commit/1ec60fa22055b82942877ca1b417273ee16a11bc))


### Bug Fixes

* **py:** use per-worker epochs in Rust thread pool and cap default parallelism at cores - 1 ([cc49fe0](https://github.com/CyrusNuevoDia/supacsv/commit/cc49fe0b906d6735a96ccd6a5b3096f1a675b1f8))


### Performance Improvements

* **ts,py:** cross-pollinate WASM and Rust streaming, scanning, and columnar optimizations ([bb474bf](https://github.com/CyrusNuevoDia/supacsv/commit/bb474bf2f636c88b2ee15f64a7d25b13e6b14336))
* **ts:** add 3-engine non-JIT V8 bytes encoder, pooled f64 cache, and wide/long-quote fast paths ([ec27e78](https://github.com/CyrusNuevoDia/supacsv/commit/ec27e78d7a3dca110b5afcb97184a2558de26b47))
* **ts:** add FastUTF8StreamDecoder, Node Readable fast path, static WASM reader, and parallel huge-cell row parsing ([4990d3c](https://github.com/CyrusNuevoDia/supacsv/commit/4990d3c32d0800fdd4335925ad74b2b9d91895ec))
* **ts:** add shared WebAssembly.Memory columnar packer and restore hybrid core budget ([e7e19f5](https://github.com/CyrusNuevoDia/supacsv/commit/e7e19f500aa8866f3cc2f9e8bf8d70eb166e5114))
* **ts:** add two-pass parallel bytes/stringify and remove static worker caps ([887a608](https://github.com/CyrusNuevoDia/supacsv/commit/887a6084dee80c39b1043423ad4878c0ce883c3b))
* **ts:** add WASM SWAR f64 cast, canonical prefix-XOR scanner, and parse fast paths ([61783db](https://github.com/CyrusNuevoDia/supacsv/commit/61783db5532cfcdab2c1651c56817be274034676))
* **ts:** add zero-copy worker columns, direct stringify, and backpressure in client ([623cecd](https://github.com/CyrusNuevoDia/supacsv/commit/623cecd7aa330ae3514d2e9db67e6538c24bccd8))
* **ts:** decouple static WASM callback batch from closure watchpoints and overlap parallel row decode ([cba2fd0](https://github.com/CyrusNuevoDia/supacsv/commit/cba2fd027a7647d7ee472ddc91ed6ffcd8992bd6))
* **ts:** gate parallel row-object parse away from dense UTF-8 and short-cell quoted files ([f753341](https://github.com/CyrusNuevoDia/supacsv/commit/f753341563f5e1c102bc43f342195a2d1e510258))
* **ts:** optimize encoding, streaming bytes, and wide-schema JIT ([7841be8](https://github.com/CyrusNuevoDia/supacsv/commit/7841be82e02851b0f5dabd27ee78779d03be16ac))
* **ts:** pool shared f64 WASM scratch memory, chunked kernels, and flat-string parallel encoding ([4a1875b](https://github.com/CyrusNuevoDia/supacsv/commit/4a1875bb3b35a880f77c8d12ab241b9a4ad0738a))
* **ts:** speed up UTF-8/multiline parsing, parallel Chrome DFA slicing, and direct-write columnar SAB ([dc1febe](https://github.com/CyrusNuevoDia/supacsv/commit/dc1febe012a7164f35dd582896cabb3d570887a4))
