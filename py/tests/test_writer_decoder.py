from __future__ import annotations

import csv as stdlib_csv
import gc
import io
from collections.abc import Callable
from typing import Any

import pytest

from supacsv import csv

# Some CPython releases keep the internal decoder out of the GC graph. A
# caller can reconfigure it through this public route only when it is visible.
pytestmark = pytest.mark.skipif(
    not any(
        type(item) is io.IncrementalNewlineDecoder
        for item in gc.get_referents(io.StringIO(newline=""))
    ),
    reason="this StringIO implementation does not expose its newline decoder to GC",
)


def _decoder(stream: io.StringIO) -> Any:
    return next(
        item
        for item in gc.get_referents(stream)
        if type(item) is io.IncrementalNewlineDecoder
    )


@pytest.mark.parametrize("dicts", [False, True])
@pytest.mark.parametrize("configure_first", [False, True])
def test_stringio_decoder_callbacks_see_each_record(
    dicts: bool, configure_first: bool
) -> None:
    def run(factory: Callable[..., Any]) -> tuple[list[int], str, int]:
        # Start the mid-call case without a decoder and install one from a cell.
        stream = io.StringIO(newline="" if configure_first else "\n")
        names = ["a", "b"]
        writer = factory(stream, names) if dicts else factory(stream)
        plain: Any = {"a": "first", "b": "second"} if dicts else ["first", "second"]
        rows = [plain] * 8250
        sizes: list[int] = []

        class Codec:
            def decode(self, text: str, final: bool) -> str:
                assert final
                sizes.append(len(text))
                if len(sizes) == 2:
                    if dicts:
                        writer.fieldnames = ["b", "a"]
                    else:
                        rows[-1] = ["changed"]
                return text

        def install() -> None:
            # errors=None is also GC-visible and cannot stand in for codec=None.
            _decoder(stream).__init__(Codec(), False, None)

        if configure_first:
            install()
        else:

            class Reconfigure:
                def __str__(self) -> str:
                    io.StringIO.__init__(stream, newline="")
                    install()
                    return "installed"

            rows[8200] = (
                {"a": Reconfigure(), "b": "value"} if dicts else [Reconfigure()]
            )
        writer.writerows(rows)
        return sizes, stream.getvalue(), stream.tell()

    oracle = run(stdlib_csv.DictWriter if dicts else stdlib_csv.writer)
    assert len(oracle[0]) == (8250 if configure_first else 50)
    assert run(csv.DictWriter if dicts else csv.writer) == oracle


@pytest.mark.parametrize("newline", [None, ""])
def test_writer_preserves_decoder_pending_cr(newline: str | None) -> None:
    def run(factory: Callable[..., Any]) -> tuple[str, int, object]:
        stream = io.StringIO(newline=newline)
        decoder = _decoder(stream)
        assert decoder.decode("\r", False) == ""
        writer = factory(stream)
        writer.writerows([["first"], ["next"]] * 5000)
        return stream.getvalue(), stream.tell(), stream.newlines

    assert run(csv.writer) == run(stdlib_csv.writer)
