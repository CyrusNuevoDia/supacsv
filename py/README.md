# supacsv (Python)

**The simplest, fastest RFC 4180 CSV/TSV parser and encoder for Python — powered by a native Rust SIMD engine with zero runtime dependencies.**

## Installation

```bash
pip install supacsv
# or with uv
uv add supacsv
```

Supports Python `3.10`–`3.14` with complete PEP 561 type annotations (`py.typed`).

## Quickstart

```python
from pathlib import Path
import supacsv

# Parse str, bytes, bytearray, memoryview, Path, or file-like objects
# Defaults: header=True, cast=True
rows = supacsv.parse("year,age,people\r\n1850,20,1017281\r\n")
# -> [{"year": 1850, "age": 20, "people": 1017281}]

# Pass header=False for list-of-lists
matrix = supacsv.parse("1,2\n3,4\n", header=False)
# -> [[1, 2], [3, 4]]

# Project columns or parse into unboxed array.array columns
subset = supacsv.parse(Path("diamonds.csv"), columns=["carat", "price"])
cols = supacsv.parse(Path("diamonds.csv"), layout="columns")
# -> {"carat": array('d', [...]), "cut": [...], "price": array('q', [...]), ...}

# Sync streaming over files, iterators, str, or bytes in O(1) memory
for row in supacsv.stream.parse(Path("large.csv"), skip=1, limit=1000):
    ...

# Async streaming over AsyncIterable or async file-like objects
async for row in supacsv.stream.parse(async_byte_chunks):
    ...

# Serialize back to RFC 4180 str or UTF-8 bytes
text = supacsv.stringify(rows)
raw = supacsv.bytes(rows)

# Stream-encode large datasets
for chunk in supacsv.stream.bytes(rows):
    ...
```

## API

- `supacsv.parse(source, *, delimiter=None, newline=None, header=True, cast=True, columns=None, layout="rows", skip=0, limit=None)`
- `supacsv.stringify(data, *, delimiter=",", newline="\r\n", header=None, cast=True) -> str`
- `supacsv.bytes(data, *, delimiter=",", newline="\r\n", header=None, cast=True) -> bytes`
- `supacsv.detect_delimiter(source) -> str` / `supacsv.detect_newline(source) -> str`
- `supacsv.stream.parse(source, ...)` / `supacsv.stream.aparse(source, ...)`
- `supacsv.stream.stringify(data, ...)` / `supacsv.stream.astringify(data, ...)`
- `supacsv.stream.bytes(data, ...)` / `supacsv.stream.abytes(data, ...)`

## Development

```bash
cd py
uv sync
uv run ruff check src tests && uv run ruff format --check src tests
uv run mypy src tests && uv run pyright src tests
uv run pytest -v
```
