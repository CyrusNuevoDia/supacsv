# supacsv benchmarks

**`supacsv` is the fastest CSV/TSV library for JavaScript — 2.5×–19.8× faster parsing, crossing 2 GB/s on Bun and 1.8 GB/s on Node, and holding 60fps in Chrome with zero dependencies.**

## Summary

Geometric-mean speedup ranges of `supacsv` over every library across all modes (objects & arrays, raw strings & autocast):

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` |
| --- | ---: | ---: | ---: |
| Parsing | **2.5×–19.8×** faster (255–688 MB/s) | **2.8×–17.7×** faster (234–418 MB/s) | **3.1×–17.5×** faster (80–677 MB/s) |
| Streaming | **2.8×–37.2×** faster (948–1,142 MB/s) | **3.4×–33.8×** faster (743–762 MB/s) | **4.4×–23.4×** faster (253–840 MB/s) |
| Encoding | **3.4×–9.5×** faster (170–2,066 MB/s) | **2.3×–6.5×** faster (126–487 MB/s) | **5.1×–13.4×** faster (106–1,248 MB/s) |

## Charts

![](../../assets/speed-vs-ram-bun.svg)

![](../../assets/encode-speed-vs-ram-bun.svg)

![](../../assets/speed-vs-ram-node.svg)

![](../../assets/encode-speed-vs-ram-node.svg)

![](../../assets/speed-vs-ram-chrome.svg)

![](../../assets/encode-speed-vs-ram-chrome.svg)

## Methodology

- **Throughput & memory:** In-memory speeds are `mitata` `p50` medians. Peak RSS Δ is measured in isolated subprocesses (one per dataset and library) after a 2-row init warmup and before full-file execution so V8/JSC arena retention cannot skew later measurements. Streaming (`1M` and `10M` rows) and columnar (`layout: "columns"` vs native DataFrame readers) run sequentially with adaptive sample counts.
- **Browser measurements:** Headless Chrome `158` via CDP with `--enable-precise-memory-info --js-flags=--expose-gc`, recording median wall time, worst-case `requestAnimationFrame` delta (`> 16.7 ms` drops 60fps frames), and peak JS heap Δ across `File` inputs.
- **Environment:** Apple M3 Max (`arm64`) · `Bun 1.4.5`, `Node v26.14.0`, `Headless Chrome 158` · `supacsv 1.0.0`, `papaparse 5.5.2`, `d3-dsv 3.0.1`, `@std/csv 1.0.6`, `csv 6.6.4`, `fast-csv 5.0.8`, `csv-parser 3.2.1`, `neat-csv 7.0.0`, and `nodejs-polars 0.26.2`.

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

These benchmarks compare 9 CSV and TSV libraries (including native Rust bindings `nodejs-polars`) across parsing (objects and arrays, raw strings and autocast), encoding/stringifying, peak RSS memory, and browser UI frame smoothness on Bun `1.4.5`, Node `v26.14.0`, and Headless Chrome `158`, from `3.8 KB` (150 rows) to `1.65 GB` (10,000,000 rows).

Full raw results are published as CSVs right in this directory:

- [bun.csv](bun.csv) — objects & arrays × strings & autocast, columnar, encode, 1M & 10M streaming
- [node.csv](node.csv) — objects & arrays × strings & autocast, columnar, encode, 1M & 10M streaming
- [chrome.csv](chrome.csv) — objects & arrays × strings & autocast parsing and `encode` to `Blob` (wall time, max rAF, peak JS heap Δ, Web Worker status)
