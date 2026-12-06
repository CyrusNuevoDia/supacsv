from __future__ import annotations

import ast
import csv as stdlib_csv
import re
from pathlib import Path

import supacsv
from supacsv import csv as scsv

PY_ROOT = Path(__file__).resolve().parents[1]


def test_zero_runtime_dependencies() -> None:
    pyproject_text = (PY_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert 'requires-python = ">=3.10"' in pyproject_text
    assert re.search(r"(?m)^dependencies\s*=\s*\[\s*\]$", pyproject_text)


def test_pep561_markers_present() -> None:
    src_pkg = PY_ROOT / "src" / "supacsv"
    assert (src_pkg / "py.typed").is_file()
    assert (src_pkg / "_core.pyi").is_file()


def test_python_310_ast_syntax_and_stdlib_compatibility() -> None:
    forbidden_311_imports = {"tomllib", "wsgiref.types"}
    forbidden_typing_attrs = {"Self", "Never", "LiteralString", "TypeAliasType"}

    for folder in (PY_ROOT / "src", PY_ROOT / "tests"):
        for py_file in folder.rglob("*.py"):
            source = py_file.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(py_file), feature_version=(3, 10))
            assert isinstance(tree, ast.Module)
            if not source.strip():
                continue
            assert "from __future__ import annotations" in source, (
                f"{py_file} missing `from __future__ import annotations`"
            )
            if folder == PY_ROOT / "src":
                for node in ast.walk(tree):
                    if isinstance(node, ast.Import):
                        for alias in node.names:
                            assert alias.name not in forbidden_311_imports
                    elif isinstance(node, ast.ImportFrom):
                        assert node.module not in forbidden_311_imports
                        if node.module == "typing":
                            for alias in node.names:
                                assert alias.name not in forbidden_typing_attrs


def test_csv_submodule_exports_match_stdlib_csv() -> None:
    for name in stdlib_csv.__all__:
        assert hasattr(scsv, name), f"supacsv.csv missing export {name}"


def test_top_level_exports_high_level_api_only() -> None:
    expected_top_level = (
        "__version__",
        "csv",
        "detect_delimiter",
        "detect_newline",
        "dump",
        "dumps",
        "load",
        "loads",
        "stream",
    )
    for name in expected_top_level:
        assert hasattr(supacsv, name), f"supacsv missing top-level export {name}"

    for stdlib_only in (
        "reader",
        "writer",
        "DictReader",
        "DictWriter",
        "Dialect",
        "Sniffer",
        "Error",
        "excel",
        "excel_tab",
        "unix_dialect",
        "QUOTE_MINIMAL",
        "field_size_limit",
    ):
        assert not hasattr(supacsv, stdlib_only), (
            f"supacsv should not re-export stdlib csv symbol {stdlib_only} at top level"
        )
