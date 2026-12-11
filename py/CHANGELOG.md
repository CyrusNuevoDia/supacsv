# Changelog

## [0.1.2](https://github.com/CyrusNuevoDia/supacsv/compare/py-v0.1.1...py-v0.1.2) (2026-12-11)


### Bug Fixes

* **py:** ignore leading and mid-file blank lines in delimiter detection ([6061b76](https://github.com/CyrusNuevoDia/supacsv/commit/6061b76b1bb38579474628956b32b23dc0b06629))

## [0.1.1](https://github.com/CyrusNuevoDia/supacsv/compare/py-v0.1.0...py-v0.1.1) (2026-12-11)


### Bug Fixes

* **py:** handle chunk-boundary CR and split custom newlines during streaming skip ([a94c735](https://github.com/CyrusNuevoDia/supacsv/commit/a94c73502a2f087b5dc9401dd055952c0d7ad95b))


### Documentation

* **skills:** add TypeScript and Python migration skills ([eb18ac4](https://github.com/CyrusNuevoDia/supacsv/commit/eb18ac473b5fea1ec116cfe37160a47b7f9ebae1))

## 0.1.0 (2026-12-08)


### ⚠ BREAKING CHANGES

* **py:** add Python 3.15/3.15t support and opinionated load/loads/dump/dumps/stream API

### Features

* **py:** add native Python supacsv package with Rust SIMD core ([59be0b6](https://github.com/CyrusNuevoDia/supacsv/commit/59be0b6a595ffb723c670cfd49b9645be871e2e4))
* **py:** add Pyodide wasm32-emscripten SIMD128 support ([7404963](https://github.com/CyrusNuevoDia/supacsv/commit/7404963c421f6971799829afa43eeeab89ca55f0))
* **py:** add Python 3.15/3.15t support and opinionated load/loads/dump/dumps/stream API ([c5767c3](https://github.com/CyrusNuevoDia/supacsv/commit/c5767c38d629717465806ae03f1263135474e07f))
* **py:** add stdlib-compatible supacsv.csv drop-in module ([f4a4d2d](https://github.com/CyrusNuevoDia/supacsv/commit/f4a4d2d165a179983eba814523d217c6acd0caad))


### Bug Fixes

* **py:** eliminate escaped UTF-8 mojibake and optimize parallel quote-storm, columnar promotions, mixed-dict dumps, and DictReader fallback ([01e4ee8](https://github.com/CyrusNuevoDia/supacsv/commit/01e4ee8ac084f1d0614217b0eea697b2883c2be5))
* **py:** use per-worker epochs in Rust thread pool and cap default parallelism at cores - 1 ([cc49fe0](https://github.com/CyrusNuevoDia/supacsv/commit/cc49fe0b906d6735a96ccd6a5b3096f1a675b1f8))


### Performance Improvements

* **py:** accelerate SIMD parsing, producer string dedup, and columnar loading ([fdbf4b9](https://github.com/CyrusNuevoDia/supacsv/commit/fdbf4b9bfbd965a7b215bfe58ecda90058b62ccf))
* **py:** accelerate supacsv.csv reader, DictReader, writer, DictWriter with full stdlib parity ([961e274](https://github.com/CyrusNuevoDia/supacsv/commit/961e27447a01540ee8d8b7bff0a49dc705b870ac))
* **py:** add early StringEncoder cardinality bailout, macOS P-core cap, and parallel quoted stream predecoding ([6a707e8](https://github.com/CyrusNuevoDia/supacsv/commit/6a707e89f866e212b1d624f1d53934fd9a53b49f))
* **py:** add persistent background block producer and 1-row streaming boxer ([31c488b](https://github.com/CyrusNuevoDia/supacsv/commit/31c488bd54204844fd3680020fe55832f9690992))
* **py:** add persistent worker pool, Schubfach float_fmt, and parallel stream encoding ([004b1d4](https://github.com/CyrusNuevoDia/supacsv/commit/004b1d4735364b168db7c3bb97006814fd561617))
* **py:** add Ryū formatter, parallel direct-to-PyUnicode dumps, and hybrid worker budget ([bb495f0](https://github.com/CyrusNuevoDia/supacsv/commit/bb495f085de00b2ee721197bfb62d9ae79b6eee4))
* **py:** make CPython streaming faster than bulk parsing across all datasets ([b7046c3](https://github.com/CyrusNuevoDia/supacsv/commit/b7046c3ff441c3715ba9fd3997cde54a6ed572f4))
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
* publish 6-runtime benchmark CSVs, SVG charts, and READMEs ([3b50ca4](https://github.com/CyrusNuevoDia/supacsv/commit/3b50ca405609ec981ccb64a33229be6f8a39e2c4))
* **py:** add stdlib csv drop-in rows to Python benchmark summary ([fe697c4](https://github.com/CyrusNuevoDia/supacsv/commit/fe697c4a6c23c9da59296d75b99d1162eeb0af34))
* **py:** align py/benchmarks/README.md and CPython charts with ts/benchmarks ([8a8a79e](https://github.com/CyrusNuevoDia/supacsv/commit/8a8a79e90514ad8db98d9beac3f172ff00e86ff9))
* **py:** refresh CPython benchmarks, charts, and READMEs ([291a93d](https://github.com/CyrusNuevoDia/supacsv/commit/291a93d66b91c75737b3e742638c2fa1677e3870))
* **py:** use single summary range for encoding in benchmarks README ([bcda4f8](https://github.com/CyrusNuevoDia/supacsv/commit/bcda4f8e5f7c2c6ead66f231cfd3c719d4e90be3))
* refresh benchmarks, charts, and READMEs across Bun, Node, Chrome, and CPython ([5f4ed6f](https://github.com/CyrusNuevoDia/supacsv/commit/5f4ed6f0f90c96bd560ca5968b53f94a6c35d7d8))
* split root, ts/, and py/ READMEs with unified overview ([5d94486](https://github.com/CyrusNuevoDia/supacsv/commit/5d94486a0fa2c6bdb4ac3eb1bbc96c982b8233b3))
* update READMEs and AGENTS.md for Python API, 3.15/3.15t, and intelligent defaults ([b1ca3de](https://github.com/CyrusNuevoDia/supacsv/commit/b1ca3de66e890467fcfa9cd524a57df511e8e4e6))
