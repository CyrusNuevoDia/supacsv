# Changelog

## [5.0.0](https://github.com/CyrusNuevoDia/supacsv/compare/ts-v4.0.0...ts-v5.0.0) (2026-12-07)


### ⚠ BREAKING CHANGES

* **ts:** remove packed option and always return packed columns in client/parallel

### Features

* **ts:** remove packed option and always return packed columns in client/parallel ([6ccf4a9](https://github.com/CyrusNuevoDia/supacsv/commit/6ccf4a9ef8473b8f03669b256de43e722afba752))


### Performance Improvements

* **ts,py:** cross-pollinate WASM and Rust streaming, scanning, and columnar optimizations ([bb474bf](https://github.com/CyrusNuevoDia/supacsv/commit/bb474bf2f636c88b2ee15f64a7d25b13e6b14336))
* **ts:** add shared WebAssembly.Memory columnar packer and restore hybrid core budget ([e7e19f5](https://github.com/CyrusNuevoDia/supacsv/commit/e7e19f500aa8866f3cc2f9e8bf8d70eb166e5114))
* **ts:** speed up UTF-8/multiline parsing, parallel Chrome DFA slicing, and direct-write columnar SAB ([dc1febe](https://github.com/CyrusNuevoDia/supacsv/commit/dc1febe012a7164f35dd582896cabb3d570887a4))
