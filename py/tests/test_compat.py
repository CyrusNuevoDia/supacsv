from __future__ import annotations

import ast
import re
from pathlib import Path

from supacsv.types import AsyncRowStream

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


def test_async_row_stream_subclass_inherits_iterator_identity() -> None:
    class Rows(AsyncRowStream[int]):
        async def __anext__(self) -> int:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            pass

    rows = Rows()
    assert aiter(rows) is rows
