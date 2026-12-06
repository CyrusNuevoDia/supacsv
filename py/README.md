# supacsv (Python)

A zero-dependency Rust SIMD drop-in replacement for Python's built-in `csv` module (Python 3.10–3.14).

## Usage

Swap one import line:

```python
import supacsv as csv
# or:
from supacsv import csv

with open("data.csv", encoding="utf-8", newline="") as f:
    for row in csv.reader(f):
        ...

with open("data.csv", encoding="utf-8", newline="") as f:
    for row in csv.DictReader(f):
        ...

with open("out.csv", "w", encoding="utf-8", newline="") as f:
    w = csv.DictWriter(f, fieldnames=["id", "name"])
    w.writeheader()
    w.writerows(rows)
```

All stdlib `csv` symbols (`reader`, `DictReader`, `writer`, `DictWriter`, `Sniffer`, `Dialect`, `excel`, `excel_tab`, `unix_dialect`, `Error`, `QUOTE_*`, `register_dialect`, `get_dialect`, `list_dialects`, `unregister_dialect`, `field_size_limit`) are exported with exact stdlib parity.

## Benchmarks

See [benchmarks/README.md](benchmarks/README.md) for speed vs. peak RSS charts, methodology, and raw results ([benchmarks/cpython.csv](benchmarks/cpython.csv)).
