"""Pyodide (WASM SIMD128) throughput + isolated Peak RSS Δ benchmark runner.

Runs each ``(mode, dataset, library)`` case inside an isolated
``py/.pyodide-venv/bin/python`` subprocess, caches results via ``cache.py``,
exports ``py/benchmarks/pyodide.csv`` on full runs, and prints a geometric-mean
speedup summary table.

Usage:
    uv run python scripts/benchmark/pyodide.py [filter] [--lib a,b,c|all] \\
        [--fast] [--fresh]
"""

from __future__ import annotations

import csv as stdlib_csv
import hashlib
import json
import math
import platform
import subprocess
import sys
from pathlib import Path
from typing import Annotated, Any

import typer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cache import dataset_stat, load_cached, save_cached
from cases import (
    BENCH_SCRIPTS_DIR,
    DATASETS_DIR,
    REPO_ROOT,
    STREAM_ENCODE_BATCH,
    normalize_lib,
)

PY_DIR = REPO_ROOT / "py"
PYODIDE_VENV = PY_DIR / ".pyodide-venv"
PYODIDE_PYTHON = PYODIDE_VENV / "bin" / "python"
OUT_CSV = PY_DIR / "benchmarks" / "pyodide.csv"

RESULT_PREFIX = "__SUPACSV_PYODIDE_RESULT__"

CORE_DATASETS: list[str] = [
    "titanic.csv",
    "airports.csv",
    "i18n-catalog-utf8.csv",
    "crm-multiline-crlf.csv",
    "telemetry-wide-120cols.csv",
    "iot-numeric-dense.csv",
]

MODES: list[str] = [
    "dict_reader",
    "stream_dict",
    "write_dicts",
    "stream_write_dicts",
]

MODE_LABELS: dict[str, str] = {
    "dict_reader": "parse",
    "stream_dict": "stream.parse",
    "write_dicts": "dumps",
    "stream_write_dicts": "stream.dumps",
}

FIELDNAMES = [
    "mode",
    "dataset",
    "size_bytes",
    "library",
    "rows_or_bytes",
    "median_ms",
    "mib_per_s",
    "peak_rss_delta_mib",
]

app = typer.Typer(
    add_completion=False,
    help=(
        "Run Pyodide (WASM SIMD128) speed + RAM benchmarks and export "
        "py/benchmarks/pyodide.csv."
    ),
)

_PROBE_SCRIPT = """\
import importlib.metadata
import json
import platform
import sys

info = {
    "python_version": platform.python_version(),
    "pyodide_version": None,
    "supacsv_ok": False,
    "supacsv_version": None,
    "pandas_version": None,
}
try:
    import pyodide  # type: ignore[import-not-found]
    info["pyodide_version"] = getattr(pyodide, "__version__", None)
except Exception:
    pass
try:
    import supacsv  # type: ignore[import-not-found]
    info["supacsv_ok"] = True
    try:
        info["supacsv_version"] = importlib.metadata.version("supacsv")
    except Exception:
        info["supacsv_version"] = getattr(supacsv, "__version__", "unknown")
except Exception:
    pass
try:
    import pandas  # type: ignore[import-not-found]
    info["pandas_version"] = getattr(pandas, "__version__", "unknown")
except Exception:
    pass
print("__SUPACSV_PYODIDE_RESULT__" + json.dumps(info))
"""

_WORKER_SCRIPT = """\
import csv as stdlib_csv
import gc
import io
import json
import statistics
import sys
import time
from pathlib import Path

mode = sys.argv[1]
dataset = sys.argv[2]
dataset_path = Path(sys.argv[3])
lib = sys.argv[4]
fast = sys.argv[5] == "1"
stream_batch = int(sys.argv[6])


def _rss_mib() -> float:
    try:
        import resource

        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if rss > 0:
            if sys.platform == "darwin":
                return rss / (1024.0 * 1024.0)
            return rss / 1024.0
    except Exception:
        pass
    try:
        import js  # type: ignore[import-not-found]

        rss = float(js.process.memoryUsage().rss)
        if rss > 0:
            return rss / (1024.0 * 1024.0)
    except Exception:
        pass
    return 0.0


def _warmup_tiny(target_lib: str) -> None:
    tiny = "a,b\\n1,2\\n3,4\\n"
    tiny_bytes = tiny.encode("utf-8")
    if target_lib == "supacsv":
        import supacsv

        supacsv.loads(tiny)
        supacsv.dumps([{"a": 1, "b": 2}])
        list(supacsv.stream.dumps([{"a": 1, "b": 2}]))
    elif target_lib == "stdlib csv":
        list(stdlib_csv.DictReader(io.StringIO(tiny)))
    elif target_lib == "pandas":
        import pandas as pd

        pd.read_csv(io.BytesIO(tiny_bytes))
    else:
        raise ValueError(f"Unknown lib: {target_lib}")


enc = "utf-8-sig" if dataset == "crm-multiline-crlf.csv" else "utf-8"
size_bytes = dataset_path.stat().st_size

_warmup_tiny(lib)

write_payload = None
fieldnames = []
if mode in ("write_dicts", "stream_write_dicts"):
    if lib in ("supacsv", "stdlib csv"):
        with dataset_path.open("r", encoding=enc, newline="") as f:
            dr = stdlib_csv.DictReader(f)
            fieldnames = list(dr.fieldnames or [])
            write_payload = list(dr)
    elif lib == "pandas":
        import pandas as pd

        write_payload = pd.read_csv(dataset_path)

if mode == "dict_reader":
    if lib == "supacsv":
        import supacsv

        def run_once() -> int:
            return len(supacsv.load(dataset_path))
    elif lib == "stdlib csv":

        def run_once() -> int:
            with dataset_path.open("r", encoding=enc, newline="") as f:
                return len(list(stdlib_csv.DictReader(f)))
    elif lib == "pandas":
        import pandas as pd

        def run_once() -> int:
            return len(pd.read_csv(dataset_path).to_dict("records"))
    else:
        raise ValueError(f"Unsupported lib: {lib}")
elif mode == "stream_dict":
    if lib == "supacsv":
        import supacsv

        def run_once() -> int:
            with supacsv.stream.load(dataset_path) as rows:
                return sum(1 for _ in rows)
    elif lib == "stdlib csv":

        def run_once() -> int:
            with dataset_path.open("r", encoding=enc, newline="") as f:
                return sum(1 for _ in stdlib_csv.DictReader(f))
    elif lib == "pandas":
        import pandas as pd

        def run_once() -> int:
            total = 0
            for chunk in pd.read_csv(dataset_path, chunksize=50_000):
                total += len(chunk.to_dict("records"))
            return total
    else:
        raise ValueError(f"Unsupported lib: {lib}")
elif mode == "write_dicts":
    if lib == "supacsv":
        import supacsv

        def run_once() -> int:
            return len(supacsv.dumps(write_payload))
    elif lib == "stdlib csv":

        def run_once() -> int:
            buf = io.StringIO()
            w = stdlib_csv.DictWriter(buf, fieldnames=fieldnames)
            w.writeheader()
            w.writerows(write_payload)
            return len(buf.getvalue())
    elif lib == "pandas":

        def run_once() -> int:
            return len(write_payload.to_csv(index=False))
    else:
        raise ValueError(f"Unsupported lib: {lib}")
elif mode == "stream_write_dicts":
    if lib == "supacsv":
        import supacsv

        def run_once() -> int:
            return sum(len(chunk) for chunk in supacsv.stream.dumps(write_payload))
    elif lib == "stdlib csv":

        def run_once() -> int:
            total = 0
            for i in range(0, len(write_payload), stream_batch):
                buf = io.StringIO()
                w = stdlib_csv.DictWriter(buf, fieldnames=fieldnames)
                if i == 0:
                    w.writeheader()
                w.writerows(write_payload[i : i + stream_batch])
                total += len(buf.getvalue())
            return total
    elif lib == "pandas":

        def run_once() -> int:
            total = 0
            n = len(write_payload)
            for i in range(0, n, stream_batch):
                total += len(
                    write_payload.iloc[i : i + stream_batch].to_csv(
                        index=False, header=(i == 0)
                    )
                )
            return total
    else:
        raise ValueError(f"Unsupported lib: {lib}")
else:
    raise ValueError(f"Unsupported mode: {mode}")

# Isolated Peak RSS delta: measured right after tiny init warmup + input preload,
# across the first full-file run (exact same methodology as ram.py).
gc.collect()
base_rss = _rss_mib()
t0 = time.perf_counter()
rows_or_bytes = run_once()
first_s = time.perf_counter() - t0
peak_rss_delta = max(0.0, _rss_mib() - base_rss)

is_small = size_bytes < 1_000_000
if is_small:
    # One extra warmup for small files; adaptive timed iterations.
    run_once()
    iters = 5 if fast else (15 if first_s < 0.05 else 9)
else:
    iters = 3 if (fast or first_s > 2.0) else 5

gc.collect()
samples = []
for _ in range(iters):
    start = time.perf_counter()
    run_once()
    samples.append(time.perf_counter() - start)

median_s = float(statistics.median(samples))
size_mib = size_bytes / (1024.0 * 1024.0)
mib_per_s = size_mib / median_s if median_s > 0 else 0.0

payload = {
    "mode": mode,
    "dataset": dataset,
    "size_bytes": size_bytes,
    "library": lib,
    "rows_or_bytes": rows_or_bytes,
    "median_ms": round(median_s * 1000.0, 3),
    "mib_per_s": round(mib_per_s, 2),
    "peak_rss_delta_mib": round(peak_rss_delta, 2),
}
print("__SUPACSV_PYODIDE_RESULT__" + json.dumps(payload))
"""


def _extract_result(stdout: str) -> dict[str, Any]:
    for line in reversed(stdout.splitlines()):
        if line.startswith(RESULT_PREFIX):
            return json.loads(line[len(RESULT_PREFIX) :])
    raise RuntimeError(f"Missing result marker in Pyodide output:\n{stdout}")


def _probe_pyodide_env() -> dict[str, Any]:
    if not PYODIDE_PYTHON.is_file():
        raise typer.BadParameter(
            f"Pyodide venv not found at {PYODIDE_PYTHON}. "
            "Run `just py benchmark pyodide` (or `just py build-pyodide` and "
            "`uvx --python 3.14 --from pyodide-build pyodide venv .pyodide-venv`)."
        )
    proc = subprocess.run(
        [str(PYODIDE_PYTHON), "-c", _PROBE_SCRIPT],
        cwd=str(PY_DIR),
        capture_output=True,
        text=True,
        check=True,
    )
    info = _extract_result(proc.stdout)
    if not info.get("supacsv_ok"):
        raise typer.BadParameter(
            "`supacsv` is not installed in py/.pyodide-venv. "
            "Build the wheel with `just py build-pyodide` and install it via "
            "`.pyodide-venv/bin/pip install dist-pyodide/supacsv-*.whl`."
        )
    return info


def _harness_hash() -> str:
    h = hashlib.sha256()
    path = Path(__file__).resolve()
    h.update(path.name.encode("utf-8"))
    h.update(b"\0")
    h.update(path.read_bytes())
    return h.hexdigest()


def _pyodide_lib_fingerprint(lib: str, env_info: dict[str, Any]) -> str:
    norm = normalize_lib(lib)
    if norm == "supacsv":
        h = hashlib.sha256()
        site_pkgs = sorted(PYODIDE_VENV.glob("lib/python*/site-packages/supacsv"))
        if site_pkgs:
            pkg_dir = site_pkgs[0]
            for file_path in sorted(p for p in pkg_dir.rglob("*") if p.is_file()):
                if "__pycache__" in file_path.parts:
                    continue
                rel = file_path.relative_to(pkg_dir).as_posix()
                h.update(rel.encode("utf-8"))
                h.update(b"\0")
                h.update(file_path.read_bytes())
                h.update(b"\0")
            return h.hexdigest()
        return str(env_info.get("supacsv_version") or "unknown")
    if norm == "stdlib csv":
        return f"{env_info.get('pyodide_version')}:{env_info.get('python_version')}"
    if norm == "pandas":
        return str(env_info.get("pandas_version") or "unknown")
    raise ValueError(f"Unsupported library for Pyodide: {lib}")


def _pyodide_cache_key(
    mode: str,
    dataset: str,
    lib: str,
    env_info: dict[str, Any],
    *,
    fast: bool,
) -> str:
    norm_lib = normalize_lib(lib)
    payload = {
        "runtime": "pyodide",
        "pyodide_version": env_info.get("pyodide_version"),
        "python_version": env_info.get("python_version"),
        "arch": platform.machine(),
        "platform": sys.platform,
        "kind": "pyodide-fast" if fast else "pyodide",
        "mode": mode,
        "dataset": dataset,
        "dataset_stat": dataset_stat(dataset),
        "lib": norm_lib,
        "lib_fingerprint": _pyodide_lib_fingerprint(norm_lib, env_info),
        "harness_hash": _harness_hash(),
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _run_case(
    mode: str,
    dataset: str,
    lib: str,
    env_info: dict[str, Any],
    *,
    fast: bool,
    fresh: bool,
) -> tuple[dict[str, Any], bool]:
    key = _pyodide_cache_key(mode, dataset, lib, env_info, fast=fast)
    if not fresh:
        cached = load_cached(key)
        if cached is not None:
            return cached, True

    dataset_path = DATASETS_DIR / dataset
    proc = subprocess.run(
        [
            str(PYODIDE_PYTHON),
            "-c",
            _WORKER_SCRIPT,
            mode,
            dataset,
            str(dataset_path),
            lib,
            "1" if fast else "0",
            str(STREAM_ENCODE_BATCH),
        ],
        cwd=str(PY_DIR),
        capture_output=True,
        text=True,
        check=True,
    )
    rec = _extract_result(proc.stdout)
    save_cached(key, rec)
    return rec, False


def _filter_cases(
    available_libs: list[str],
    flt: str | None,
    lib_filter: str | None,
) -> list[tuple[str, str, str]]:
    allowed: set[str] | None = None
    if lib_filter and lib_filter.strip().lower() not in ("*", "all"):
        allowed = {normalize_lib(x) for x in lib_filter.split(",") if x.strip()}
    flt_low = flt.lower() if flt else None

    out: list[tuple[str, str, str]] = []
    for mode in MODES:
        op_label = MODE_LABELS[mode]
        for dataset in CORE_DATASETS:
            if (
                flt_low
                and flt_low not in mode.lower()
                and flt_low not in op_label.lower()
                and flt_low not in dataset.lower()
            ):
                continue
            for lib in available_libs:
                if allowed is not None and normalize_lib(lib) not in allowed:
                    continue
                out.append((mode, dataset, lib))
    return out


def _geomean(values: list[float]) -> float:
    positive = [v for v in values if v > 0]
    if not positive:
        return 0.0
    return math.exp(sum(math.log(v) for v in positive) / len(positive))


def _print_summary(rows: list[dict[str, Any]]) -> None:
    if not rows:
        return
    print("\nGeometric-mean summary (Pyodide WASM SIMD128):")
    by_mode_lib: dict[tuple[str, str], dict[str, float]] = {}
    modes_seen: list[str] = []
    libs_seen: list[str] = []
    for r in rows:
        m = str(r["mode"])
        lib = str(r["library"])
        if m not in modes_seen:
            modes_seen.append(m)
        if lib not in libs_seen:
            libs_seen.append(lib)
        by_mode_lib.setdefault((m, lib), {})[str(r["dataset"])] = float(r["mib_per_s"])

    competitors = [lib for lib in libs_seen if lib != "supacsv"]
    for m in modes_seen:
        label = MODE_LABELS.get(m, m)
        supa_map = by_mode_lib.get((m, "supacsv"), {})
        parts: list[str] = []
        if supa_map:
            supa_gm = _geomean(list(supa_map.values()))
            parts.append(f"supacsv {supa_gm:7.1f} MB/s")
        for comp in competitors:
            comp_map = by_mode_lib.get((m, comp), {})
            if not comp_map:
                continue
            comp_gm = _geomean(list(comp_map.values()))
            shared = [
                supa_map[ds] / comp_map[ds]
                for ds in supa_map
                if ds in comp_map and comp_map[ds] > 0
            ]
            if shared:
                speedup = _geomean(shared)
                parts.append(f"vs {comp}: {speedup:5.2f}× ({comp_gm:6.1f} MB/s)")
            else:
                parts.append(f"{comp} {comp_gm:6.1f} MB/s")
        print(f"  {label:12s} | " + " · ".join(parts))


def _maybe_regen_charts() -> None:
    charts_script = BENCH_SCRIPTS_DIR / "charts.py"
    if not charts_script.is_file():
        return
    help_proc = subprocess.run(
        [sys.executable, str(charts_script), "--help"],
        capture_output=True,
        text=True,
        check=False,
    )
    if "--runtime" in help_proc.stdout:
        subprocess.run(
            [sys.executable, str(charts_script), "--runtime", "pyodide"],
            check=True,
        )


@app.command()
def main(
    flt: Annotated[
        str | None,
        typer.Argument(
            metavar="FILTER",
            help="Substring filter matching mode, operation, or dataset name.",
        ),
    ] = None,
    lib: Annotated[
        str,
        typer.Option(
            "--lib",
            help="Comma-separated libraries to run, or 'all'/'*'.",
        ),
    ] = "supacsv",
    fast: Annotated[
        bool,
        typer.Option(
            "--fast",
            help="Use fewer timed iterations for quicker runs.",
        ),
    ] = False,
    fresh: Annotated[
        bool,
        typer.Option(
            "--fresh",
            "--no-cache",
            help="Bypass cached results and overwrite them.",
        ),
    ] = False,
) -> None:
    env_info = _probe_pyodide_env()
    available_libs = ["supacsv", "stdlib csv"]
    if env_info.get("pandas_version"):
        available_libs.append("pandas")

    is_all_libs = lib.strip().lower() in ("*", "all")
    cases = _filter_cases(available_libs, flt, None if is_all_libs else lib)

    pyodide_ver = env_info.get("pyodide_version") or "unknown"
    py_ver = env_info.get("python_version") or "unknown"
    print(
        f"Running Pyodide benchmarks (WASM SIMD128) on {platform.machine()} · "
        f"Pyodide {pyodide_ver} · Python {py_ver} ({len(cases)} cases)"
    )

    rows: list[dict[str, Any]] = []
    for mode, dataset, lib_name in cases:
        rec, cached = _run_case(
            mode, dataset, lib_name, env_info, fast=fast, fresh=fresh
        )
        rows.append(rec)
        tag = " (cached)" if cached else ""
        print(
            f"  {mode:18s} | {dataset:26s} | {lib_name:11s} | "
            f"{rec['mib_per_s']:8.1f} MB/s | "
            f"RSS Δ {rec['peak_rss_delta_mib']:6.1f} MB{tag}"
        )

    _print_summary(rows)

    if flt is None and is_all_libs:
        OUT_CSV.parent.mkdir(parents=True, exist_ok=True)
        with OUT_CSV.open("w", encoding="utf-8", newline="") as f:
            w = stdlib_csv.DictWriter(f, fieldnames=FIELDNAMES)
            w.writeheader()
            w.writerows(rows)
        print(f"\nWrote {len(rows)} rows to {OUT_CSV}")
        _maybe_regen_charts()
    elif flt is None and OUT_CSV.exists():
        updates = {(r["mode"], r["dataset"], r["library"]): r for r in rows}
        with OUT_CSV.open("r", encoding="utf-8", newline="") as f:
            existing = list(stdlib_csv.DictReader(f))
        seen: set[tuple[str, str, str]] = set()
        merged: list[dict[str, Any]] = []
        for r in existing:
            key = (r["mode"], r["dataset"], r["library"])
            seen.add(key)
            merged.append(updates.get(key, r))
        for key, r in updates.items():
            if key not in seen:
                merged.append(r)
        with OUT_CSV.open("w", encoding="utf-8", newline="") as f:
            w = stdlib_csv.DictWriter(f, fieldnames=FIELDNAMES)
            w.writeheader()
            w.writerows(merged)
        print(f"\nUpdated {len(rows)} rows in {OUT_CSV}")
        _maybe_regen_charts()


if __name__ == "__main__":
    app()
