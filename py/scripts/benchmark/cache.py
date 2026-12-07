"""Content-addressed disk cache for CPython benchmark results."""

from __future__ import annotations

import functools
import hashlib
import importlib.metadata
import json
import os
import platform
import sys
import tempfile
from pathlib import Path
from typing import Any

from cases import BENCH_SCRIPTS_DIR, DATASETS_DIR, REPO_ROOT, normalize_lib

CACHE_DIR = REPO_ROOT / "py" / "benchmarks" / ".cache"
SUPACSV_SRC_DIR = REPO_ROOT / "py" / "src" / "supacsv"
HARNESS_FILES = ("cases.py", "speed.py", "ram.py")


@functools.lru_cache(maxsize=None)
def harness_hash() -> str:
    """SHA-256 of the benchmark harness scripts (cases.py, speed.py, ram.py)."""
    h = hashlib.sha256()
    for name in HARNESS_FILES:
        path = BENCH_SCRIPTS_DIR / name
        h.update(name.encode("utf-8"))
        h.update(b"\0")
        h.update(path.read_bytes())
        h.update(b"\0")
    return h.hexdigest()


@functools.lru_cache(maxsize=None)
def lib_fingerprint(lib: str) -> str:
    """Deterministic fingerprint for a benchmarked library."""
    norm = normalize_lib(lib)
    if norm == "supacsv":
        import supacsv._core as core  # type: ignore[import-not-found]

        h = hashlib.sha256()
        core_file = getattr(core, "__file__", None)
        if core_file is not None:
            core_path = Path(core_file)
            h.update(b"core\0")
            h.update(core_path.read_bytes())
            h.update(b"\0")
        for py_file in sorted(SUPACSV_SRC_DIR.rglob("*.py")):
            rel = py_file.relative_to(SUPACSV_SRC_DIR).as_posix()
            h.update(rel.encode("utf-8"))
            h.update(b"\0")
            h.update(py_file.read_bytes())
            h.update(b"\0")
        return h.hexdigest()

    if norm == "stdlib csv":
        return sys.version

    if norm in ("polars", "pyarrow", "pandas"):
        return importlib.metadata.version(norm)

    raise ValueError(f"Unknown lib for fingerprint: {lib}")


def dataset_stat(dataset: str) -> str:
    """Return ``<size>:<mtime_ns>`` for a dataset file."""
    st = (DATASETS_DIR / dataset).stat()
    return f"{st.st_size}:{st.st_mtime_ns}"


def cache_key(kind: str, mode: str, dataset: str, lib: str) -> str:
    """Compute a deterministic SHA-256 cache key for a single benchmark case."""
    norm_lib = normalize_lib(lib)
    payload = {
        "python_version": platform.python_version(),
        "arch": platform.machine(),
        "platform": sys.platform,
        "kind": kind,
        "mode": mode,
        "dataset": dataset,
        "dataset_stat": dataset_stat(dataset),
        "lib": norm_lib,
        "lib_fingerprint": lib_fingerprint(norm_lib),
        "harness_hash": harness_hash(),
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def load_cached(key: str) -> dict[str, Any] | None:
    """Load a cached JSON payload by key, or return None on miss/corruption."""
    path = CACHE_DIR / f"{key}.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def save_cached(key: str, payload: dict[str, Any]) -> Path:
    """Atomically write a JSON payload to the disk cache."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    target = CACHE_DIR / f"{key}.json"
    encoded = json.dumps(payload, indent=2, sort_keys=True) + "\n"
    fd, tmp_name = tempfile.mkstemp(dir=CACHE_DIR, prefix=f".{key}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(encoded)
        os.replace(tmp_name, target)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return target
