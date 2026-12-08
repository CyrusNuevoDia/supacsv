---
name: supacsv-py
description: Migrate Python CSV/TSV code from stdlib csv, pandas.read_csv, polars, or pyarrow.csv to supacsv. Use when replacing csv.reader/DictReader/writer/DictWriter, speeding up CSV parsing or serialization, removing heavy DataFrame dependencies for simple CSV I/O, or streaming large CSV/TSV files in Python (CPython 3.10-3.15, free-threaded 3.14t/3.15t, Pyodide).
---

# Migrating Python Code to `supacsv`

`supacsv` (`v0.1.0`) is a zero-dependency, Rust SIMD-accelerated RFC 4180 CSV/TSV parser, encoder, and stdlib `csv` drop-in for Python (`>=3.10`, including free-threaded `3.14t`/`3.15t` and Pyodide).

## Install

```bash
pip install supacsv
# or
uv add supacsv

# Optional: immutable frozendict rows on Python < 3.15 (native on 3.15+)
pip install "supacsv[compat]"
# or
uv add "supacsv[compat]"
```

## Choose a Migration Path

1. **Zero-change stdlib drop-in (`from supacsv import csv`)**
   Replace `import csv` with `from supacsv import csv`. Keeps 100% CPython `csv` semantics: mutable `list[str]` / `dict[str, str]` rows, custom dialects, `Sniffer`, `field_size_limit`, `Error` types, and exact `TextIOWrapper` file cursor position on early exit or parse error. Use this when existing code mutates rows in place, relies on non-RFC-4180 dialects (`escapechar`, `skipinitialspace`, `strict`, custom `quotechar`), or must preserve byte-for-byte stdlib behavior.

2. **High-level opinionated API (`import supacsv`)**
   Use `supacsv.{load, loads, dump, dumps, stream, detect_delimiter, detect_newline}` for new code or when simplifying verbose `open(...) + csv.DictReader(...)` / `pandas.read_csv(...)` boilerplate. Defaults to `header=True`, `cast=True`, and quote-aware delimiter/newline autodetection. Pass a file path directly to `load`, `dump`, `stream.load`, or `stream.dump` so Rust reads/writes without Python I/O overhead.

## High-Level API Reference (`v0.1.0`)

```python
import supacsv

# Whole-input parse (accepts path/PathLike/TextIO/BinaryIO for load; str/bytes/bytearray/memoryview for loads)
supacsv.load(fp_or_path, *, header=True, cast=True, layout="rows", columns=None, skip=0, limit=None, delimiter=None, newline=None)
supacsv.loads(data, *, header=True, cast=True, layout="rows", columns=None, skip=0, limit=None, delimiter=None, newline=None)

# Whole-input encode (accepts rows or columnar mapping; writes bytes to binary handles, str to text handles)
supacsv.dump(data, fp_or_path, *, header=None, delimiter=",", newline="\r\n", layout=None)
supacsv.dumps(data, *, header=None, delimiter=",", newline="\r\n", layout=None) -> str

# Constant-memory streaming parse (returns RowStream: iterator + context manager + .close())
supacsv.stream.load(fp_or_path, *, header=True, cast=True, columns=None, skip=0, limit=None, delimiter=None, newline=None)
supacsv.stream.loads(data_or_chunks, *, header=True, cast=True, columns=None, skip=0, limit=None, delimiter=None, newline=None)

# Constant-memory streaming encode
supacsv.stream.dump(rows, fp_or_path, *, header=None, delimiter=",", newline="\r\n", batch_size=8192)
supacsv.stream.dumps(rows, *, header=None, delimiter=",", newline="\r\n", batch_size=8192) -> Iterator[str]

# Format detection
supacsv.detect_delimiter(data) -> str
supacsv.detect_newline(data) -> str
```

**Return shapes:**
- `header=True` (or explicit `Sequence[str]`): `frozendict` per row (native PEP 814 on 3.15+, `frozendict` package via `supacsv[compat]` on `<3.15`, `dict` fallback otherwise).
- `header=False`: `tuple` per row.
- `layout="columns"` with `header=True`: mapping of `{col_name: array.array('q' | 'd') | tuple}` (`'q'` for ints, `'d'` for floats, `tuple` for strings/mixed). With `header=False`: `tuple` of columns.

**`cast` option:** `True` (default autocast), `False` (all `str`), a `Callable[[str], Any]`, a `Sequence` of specs, or a `Mapping[str | int, str | Callable[[str], Any]]` using `"str"`/`"string"`, `"int"`/`"integer"`, `"float"`, `"number"`, `"bool"`/`"boolean"`, or a custom callable.

## Migration Recipes

### 1. Stdlib `csv` — Zero-Change Drop-In

```python
# Before
import csv

with open("data.csv", encoding="utf-8", newline="") as f:
    rows = list(csv.DictReader(f))

with open("out.csv", "w", encoding="utf-8", newline="") as f:
    w = csv.DictWriter(f, fieldnames=["id", "name"])
    w.writeheader()
    w.writerows(rows)

# After (only the import changes)
from supacsv import csv

with open("data.csv", encoding="utf-8", newline="") as f:
    rows = list(csv.DictReader(f))

with open("out.csv", "w", encoding="utf-8", newline="") as f:
    w = csv.DictWriter(f, fieldnames=["id", "name"])
    w.writeheader()
    w.writerows(rows)
```

Works identically for `csv.reader`, `csv.writer`, `csv.DictReader`, `csv.DictWriter`, `csv.Sniffer`, `csv.register_dialect`, `csv.field_size_limit`, `csv.Error`, and `QUOTE_*`.

### 2. Stdlib `csv` — Upgrade to High-Level API

```python
# Before
import csv

with open("data.csv", encoding="utf-8", newline="") as f:
    rows = [
        {"id": int(r["id"]), "name": r["name"], "score": float(r["score"])}
        for r in csv.DictReader(f)
    ]

with open("out.csv", "w", encoding="utf-8", newline="") as f:
    w = csv.DictWriter(f, fieldnames=["id", "name", "score"])
    w.writeheader()
    w.writerows(rows)

# After
import supacsv

rows = supacsv.load("data.csv")                  # auto-detects delimiter/newline, casts numbers/bools
supacsv.dump(rows, "out.csv")                    # writes header automatically for mappings
```

For headerless files:

```python
# Before
with open("matrix.tsv", encoding="utf-8", newline="") as f:
    rows = [row for row in csv.reader(f, delimiter="\t")]

# After
rows = supacsv.load("matrix.tsv", header=False, cast=False)  # -> list[tuple[str, ...]]
```

### 3. `pandas.read_csv` / `to_csv` (When You Only Need Fast Parsing or Columnar Arrays)

If code pulls in `pandas`, `polars`, or `pyarrow.csv` solely to load numeric/string columns, filter columns, slice rows, or export CSVs without DataFrame operations, replace it with `supacsv`:

```python
# Before (pandas)
import pandas as pd

df = pd.read_csv("metrics.csv", usecols=["id", "score"], skiprows=0, nrows=10_000)
ids = df["id"].to_numpy()
scores = df["score"].to_numpy()
df.to_csv("out.csv", index=False)

# After (supacsv — zero dependencies, packed array.array('q'|'d'))
import supacsv

cols = supacsv.load(
    "metrics.csv",
    layout="columns",
    columns=["id", "score"],
    limit=10_000,
)
ids = cols["id"]        # array('q', ...) — buffer-protocol compatible (memoryview / numpy.frombuffer)
scores = cols["score"]  # array('d', ...)
supacsv.dump(cols, "out.csv")
```

For per-column type control (like `dtype={"zip_code": str}` in `pandas.read_csv`):

```python
rows = supacsv.load("users.csv", cast={"zip_code": "str", "created_at": parse_iso})
```

### 4. Streaming Large Files & Chunk Iterables

```python
# Before (stdlib)
import csv

with open("huge.csv", encoding="utf-8", newline="") as src, open(
    "filtered.csv", "w", encoding="utf-8", newline=""
) as dst:
    reader = csv.DictReader(src)
    writer = csv.DictWriter(dst, fieldnames=["id", "score"])
    writer.writeheader()
    for row in reader:
        if float(row["score"]) >= 90.0:
            writer.writerow({"id": row["id"], "score": row["score"]})

# After (supacsv constant-memory stream)
import supacsv

with supacsv.stream.load("huge.csv", columns=["id", "score"]) as rows:
    high = (r for r in rows if r["score"] >= 90.0)
    supacsv.stream.dump(high, "filtered.csv", header=["id", "score"])
```

Streaming from an HTTP response or chunk generator:

```python
with supacsv.stream.loads(response.iter_bytes()) as rows:
    for row in rows:
        process(row)
```

For `asyncio` codebases, `supacsv.stream` is synchronous and releases the GIL, so offload blocking file reads via `await asyncio.to_thread(supacsv.load, path)`.

## Migration Gotchas

- **`cast=True` is the default on `supacsv.{load,loads,stream.load,stream.loads}`:** Numeric strings (`"00123"`, `"42"`) and booleans cast automatically, whereas stdlib `csv` always returns `str`. Pass `cast=False` to preserve all fields as strings, or `cast={"zip": "str"}` to keep specific columns as strings while autocasting the rest.
- **Rows are immutable (`frozendict` / `tuple`):** `header=True` returns `frozendict` (on Python 3.15+ or with `supacsv[compat]`) and `header=False` returns `tuple`. If downstream code mutates rows in place (`row["x"] = ...` or `row.append(...)`), either copy (`dict(row)` / `list(row)`) or use `from supacsv import csv`.
- **Top-level `supacsv` does not re-export stdlib `csv` names:** Always import stdlib replacements via `from supacsv import csv`, not `from supacsv import DictReader`.
- **Default `newline` on encode is `"\r\n"` (RFC 4180):** Pass `newline="\n"` when migrating from `pandas.to_csv` or `unix_dialect` if downstream diffs expect LF line endings.
- **`header=None` on `dump`/`dumps`:** Emits a header row automatically for mappings and columnar dicts, and omits it for sequences/tuples. Pass `header=False` to suppress or `header=["col1", "col2"]` to pin column order (especially when streaming an empty generator to `stream.dump`).
- **Free-threaded Python & Pyodide:** `supacsv._core` sets `gil_used = false` and runs safely across threads on CPython `3.14t`/`3.15t`, and ships WASM SIMD128 wheels for Pyodide.

## Verification Checklist

1. Run existing unit/integration tests and check for any `TypeError` from mutating `frozendict`/`tuple` rows or comparing casted `int`/`float`/`bool` values against `str` expectations.
2. Verify string-typed IDs (ZIP codes, phone numbers, leading-zero codes) use `cast=False` or `cast={"col": "str"}`.
3. Check encoded outputs for expected line endings (`\r\n` vs `\n`) and header presence when writing empty iterables.
4. If migrating from `pandas`/`polars`/`pyarrow`, remove unused imports and dependencies from `pyproject.toml`, then run your type checker (`mypy`/`pyright`) and test suite.
