# supacsv benchmarks

**`supacsv` is the fastest CSV/TSV library for JavaScript — 2.6×–21.4× faster parsing, 1.5×–19.2× faster streaming, and 3.9×–13.3× faster UTF-8 byte encoding, crossing 2.8 GB/s on Bun and holding 60fps in Chrome with zero dependencies.**

## Summary

Geometric-mean speedup ranges of `supacsv` over every benchmarked library across `parse`, `stream.parse`, `bytes`, and `stream.bytes` on all 6 core datasets (+ 1M/10M streaming):

| Operation | Bun `1.5.0` | Node `v26.14.0` | Chrome `158` | Workerd `2026-12` |
| --- | ---: | ---: | ---: | ---: |
| `parse` | **2.9×–21.4×** faster (293–2,803 MB/s) | **2.7×–16.8×** faster (240–393 MB/s) | **2.9×–16.8×** faster (82–691 MB/s) | **2.6×–8.5×** faster (85–300 MB/s) |
| `stream.parse` | **1.5×–17.0×** faster (125–947 MB/s) | **2.1×–17.6×** faster (71–755 MB/s) | **4.1×–19.2×** faster (41–846 MB/s) | **1.9×–9.4×** faster (124–316 MB/s) |
| `bytes` | **4.7×–12.1×** faster (271–1,663 MB/s) | **3.9×–10.7×** faster (172–1,005 MB/s) | **4.5×–12.6×** faster (137–891 MB/s) | **1.1×–3.7×** faster (90–325 MB/s) |
| `stream.bytes` | **5.3×–12.0×** faster (280–1,178 MB/s) | **4.4×–10.7×** faster (172–1,134 MB/s) | **5.2×–13.3×** faster (100–1,168 MB/s) | **1.1×–11.6×** faster (92–315 MB/s) |

## Charts

![](../../assets/speed-vs-ram-bun.svg)

![](../../assets/encode-speed-vs-ram-bun.svg)

![](../../assets/speed-vs-ram-node.svg)

![](../../assets/encode-speed-vs-ram-node.svg)

![](../../assets/speed-vs-ram-chrome.svg)

![](../../assets/encode-speed-vs-ram-chrome.svg)

![](../../assets/speed-vs-ram-workerd.svg)

![](../../assets/encode-speed-vs-ram-workerd.svg)

## Methodology

- **Throughput & memory:** In-memory speeds are `mitata` `p50` medians. Encoding benchmarks measure UTF-8 `Uint8Array` output (`bytes` and `stream.bytes`) across every runtime so all libraries produce identical wire bytes. Peak RSS Δ is measured in isolated subprocesses (one per dataset and library) after a 2-row init warmup and before full-file execution so V8/JSC arena retention cannot skew later measurements. Streaming (`1M` and `10M` rows) and columnar (`layout: "columns"` vs native DataFrame readers) run sequentially with adaptive sample counts.
- **Browser & edge measurements:** Headless Chrome `158` via CDP with `--enable-precise-memory-info --js-flags=--expose-gc` records median wall time, worst-case `requestAnimationFrame` delta (`> 16.7 ms` drops 60fps frames), and peak JS heap Δ across `File` inputs. Cloudflare `workerd 2026-12-02` runs inside isolated V8 isolates using static WASM SIMD128 and zero `new Function()`.
- **Environment:** Apple M3 Max (`arm64`) · `Bun 1.5.0`, `Node v26.14.0`, `Headless Chrome 158`, `workerd 2026-12-02` · `supacsv 0.1.3`, `papaparse 5.5.2`, `d3-dsv 3.0.1`, `@std/csv 1.0.6`, `csv 6.6.4`, `fast-csv 5.0.8`, `csv-parser 3.2.1`, `neat-csv 7.0.0`, and `nodejs-polars 0.26.2`.

## Reproducing the results

Run benchmarks with `just` (datasets download automatically; defaults to `supacsv` only, pass `--lib '*'` for all libraries):

```bash
bun install
just ts benchmark bun                                    # supacsv only
just ts benchmark bun --lib supacsv,d3-dsv,nodejs-polars # compare specific libraries
just ts benchmark chrome --lib all                       # all browser libraries
just ts benchmark --lib all                              # full Bun + Node + Chrome suite
```

## Raw results

These benchmarks compare 9 CSV and TSV libraries (including native Rust bindings `nodejs-polars`) across parsing (objects and arrays, raw strings and autocast), encoding/stringifying, peak RSS memory, and browser UI frame smoothness on Bun `1.5.0`, Node `v26.14.0`, and Headless Chrome `158`, from `3.8 KB` (150 rows) to `1.65 GB` (10,000,000 rows).

Full raw results are published as CSVs right in this directory:

- [bun.csv](bun.csv) — `parse` (objects & arrays × strings & autocast), columnar, `bytes`, `stream.bytes`, and 1M & 10M `stream.parse`
- [node.csv](node.csv) — `parse` (objects & arrays × strings & autocast), columnar, `bytes`, `stream.bytes`, and 1M & 10M `stream.parse`
- [chrome.csv](chrome.csv) — `parse`, `stream.parse`, `bytes`, and `stream.bytes` to `Blob` (wall time, max rAF, peak JS heap Δ, Web Worker status)
- [workerd.csv](workerd.csv) — Cloudflare `workerd` V8 isolate `parse`, `stream.parse`, `bytes`, and `stream.bytes` across 6 datasets
