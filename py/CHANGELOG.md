# Changelog

## [2.0.0](https://github.com/CyrusNuevoDia/supacsv/compare/py-v1.0.0...py-v2.0.0) (2026-12-07)


### ⚠ BREAKING CHANGES

* **py:** add Python 3.15/3.15t support and opinionated load/loads/dump/dumps/stream API

### Features

* **py:** add native Python supacsv package with Rust SIMD core ([59be0b6](https://github.com/CyrusNuevoDia/supacsv/commit/59be0b6a595ffb723c670cfd49b9645be871e2e4))
* **py:** add Python 3.15/3.15t support and opinionated load/loads/dump/dumps/stream API ([c5767c3](https://github.com/CyrusNuevoDia/supacsv/commit/c5767c38d629717465806ae03f1263135474e07f))
* **py:** add stdlib-compatible supacsv.csv drop-in module ([f4a4d2d](https://github.com/CyrusNuevoDia/supacsv/commit/f4a4d2d165a179983eba814523d217c6acd0caad))


### Performance Improvements

* **py:** accelerate supacsv.csv reader, DictReader, writer, DictWriter with full stdlib parity ([961e274](https://github.com/CyrusNuevoDia/supacsv/commit/961e27447a01540ee8d8b7bff0a49dc705b870ac))
* **py:** add Ryū formatter, parallel direct-to-PyUnicode dumps, and hybrid worker budget ([bb495f0](https://github.com/CyrusNuevoDia/supacsv/commit/bb495f085de00b2ee721197bfb62d9ae79b6eee4))
* **py:** optimize writer and DictWriter past Polars with bounded parallel encoding ([a90e652](https://github.com/CyrusNuevoDia/supacsv/commit/a90e6525362415a5cd05e5f85d461eba3efa288a))
* **py:** round 1 autoresearch — 1.70x geomean speedup across parse, stream, csv, encode ([3f189e4](https://github.com/CyrusNuevoDia/supacsv/commit/3f189e4a870018680981db2c25b19bb70dbc59af))
* **py:** round 2 autoresearch — +38% over R1, 2.36x cumulative geomean speedup ([82728e3](https://github.com/CyrusNuevoDia/supacsv/commit/82728e325374413312a772b8eed7b514404668d8))
* **py:** round 2 drop-in csv — 7.85x-8.55x DictWriter, 6x writer, 2.6x-3.8x reader ([6b8d450](https://github.com/CyrusNuevoDia/supacsv/commit/6b8d450598dbc26dab30a42dd10696c7564db152))
* **py:** round 3 autoresearch — +7.3% over R2, 2.52x cumulative geomean speedup ([55c3ad9](https://github.com/CyrusNuevoDia/supacsv/commit/55c3ad9b711761ee4c984c6cff7cf240e0c954f6))
* **ts,py:** cross-pollinate WASM and Rust streaming, scanning, and columnar optimizations ([bb474bf](https://github.com/CyrusNuevoDia/supacsv/commit/bb474bf2f636c88b2ee15f64a7d25b13e6b14336))


### Documentation

* **bench:** add symmetric ts/benchmarks and py/benchmarks with Python SVG charts ([7914160](https://github.com/CyrusNuevoDia/supacsv/commit/7914160a266fe2203104d44ab073b6a270f6501b))
* **bench:** refresh cpython.csv and CPython SVG charts after drop-in csv speedups ([8a80fbb](https://github.com/CyrusNuevoDia/supacsv/commit/8a80fbbd568f2ba029704837c1a53a600c2164c0))
* **bench:** update cpython.csv and CPython SVG charts for Round 2 drop-in speedups ([4fbfc1c](https://github.com/CyrusNuevoDia/supacsv/commit/4fbfc1c72920683521523028bc4468c0a9fc745b))
* **py:** align py/benchmarks/README.md and CPython charts with ts/benchmarks ([8a8a79e](https://github.com/CyrusNuevoDia/supacsv/commit/8a8a79e90514ad8db98d9beac3f172ff00e86ff9))
* **py:** use single summary range for encoding in benchmarks README ([bcda4f8](https://github.com/CyrusNuevoDia/supacsv/commit/bcda4f8e5f7c2c6ead66f231cfd3c719d4e90be3))
* split root, ts/, and py/ READMEs with unified overview ([5d94486](https://github.com/CyrusNuevoDia/supacsv/commit/5d94486a0fa2c6bdb4ac3eb1bbc96c982b8233b3))
* update READMEs and AGENTS.md for Python API, 3.15/3.15t, and intelligent defaults ([b1ca3de](https://github.com/CyrusNuevoDia/supacsv/commit/b1ca3de66e890467fcfa9cd524a57df511e8e4e6))
