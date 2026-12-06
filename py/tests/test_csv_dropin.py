from __future__ import annotations

import csv as stdlib_csv
import io
import sys
from pathlib import Path
from typing import Any

import pytest

from supacsv import csv
from supacsv.csv import _FastReader


def test_module_surface_and_shared_types() -> None:
    assert csv.Error is stdlib_csv.Error
    assert csv.Dialect is stdlib_csv.Dialect
    assert csv.excel is stdlib_csv.excel
    assert csv.excel_tab is stdlib_csv.excel_tab
    assert csv.unix_dialect is stdlib_csv.unix_dialect
    assert csv.Sniffer is stdlib_csv.Sniffer
    assert csv.QUOTE_MINIMAL == stdlib_csv.QUOTE_MINIMAL
    assert csv.QUOTE_ALL == stdlib_csv.QUOTE_ALL
    assert csv.QUOTE_NONNUMERIC == stdlib_csv.QUOTE_NONNUMERIC
    assert csv.QUOTE_NONE == stdlib_csv.QUOTE_NONE
    if sys.version_info >= (3, 12):
        assert csv.QUOTE_STRINGS == getattr(stdlib_csv, "QUOTE_STRINGS")
        assert csv.QUOTE_NOTNULL == getattr(stdlib_csv, "QUOTE_NOTNULL")


@pytest.mark.parametrize(
    "payload",
    [
        "",
        "\n",
        "\r\n",
        "a,b\n",
        "a,b\n1,2\n",
        "a,b\n\nc,d\n",
        "a,b\r\n\r\nc,d\r\n",
        "a,b\r\rc,d\r",
        '""\n',
        'a,"b\nc",d\n1,"2\r\n3",4\n',
        'a,"b""c",d\n',
        'a"b,c\n',
        "\ufeffa,b\n1,2\n",
        "a,b,\n1,2,\n",
        "a,b,c\n1\n1,2,3,4\n",
        "café,日本語,🚀\n1,2,3\n",
    ],
)
def test_reader_fast_path_exact_stdlib_parity(payload: str) -> None:
    std_r = stdlib_csv.reader(io.StringIO(payload, newline=""))
    sup_r = csv.reader(io.StringIO(payload, newline=""))
    assert isinstance(sup_r, _FastReader)

    std_rows = list(std_r)
    sup_rows = list(sup_r)
    assert sup_rows == std_rows
    assert sup_r.line_num == std_r.line_num
    assert sup_r.dialect.delimiter == std_r.dialect.delimiter


def test_reader_line_num_advances_as_records_are_yielded() -> None:
    # Split a quoted CRLF at the underlying stream reader's 256 KiB boundary.
    prefix = "x" * (262_144 - 5)
    text = 'a\n"' + prefix + 'x\r\ny",z\r\n\n"q\rr\ns",t\n"open\n'
    expected = stdlib_csv.reader(io.StringIO(text, newline=""))
    actual = csv.reader(io.StringIO(text, newline=""))
    assert isinstance(actual, _FastReader)
    assert actual.line_num == 0
    previous = csv.field_size_limit(2 * len(prefix))
    try:
        for expected_row in expected:
            assert next(actual) == expected_row
            assert actual.line_num == expected.line_num
        with pytest.raises(StopIteration):
            next(actual)
        assert actual.line_num == expected.line_num
    finally:
        csv.field_size_limit(previous)


def test_reader_metadata_available_during_read_callback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observed: list[tuple[int, str]] = []

    class Source(io.StringIO):
        owner: _FastReader

        def read(self, size: int | None = -1) -> str:
            observed.append((self.owner.line_num, self.owner.dialect.delimiter))
            return super().read(size)

    source = Source("one,two\n")
    monkeypatch.setattr(source, "readline", source.read)
    reader = csv.reader(source)
    assert isinstance(reader, _FastReader)
    source.owner = reader
    assert iter(reader) is reader
    assert list(reader) == [["one", "two"]]
    assert observed == [(0, ","), (1, ",")]


def test_reader_fast_path_delimiters_and_file(tmp_path: Path) -> None:
    tsv_path = tmp_path / "sample.tsv"
    tsv_path.write_text("col1\tcol2\nalpha\tbeta\n\ngamma\tdelta\n", encoding="utf-8")

    with tsv_path.open("r", encoding="utf-8", newline="") as f_std:
        expected = list(stdlib_csv.reader(f_std, dialect="excel-tab"))
    with tsv_path.open("r", encoding="utf-8", newline="") as f_sup:
        r = csv.reader(f_sup, dialect="excel-tab")
        assert isinstance(r, _FastReader)
        actual = list(r)
    assert actual == expected

    semi = "a;b;c\n1;2;3\n"
    r_semi = csv.reader(io.StringIO(semi), delimiter=";")
    assert isinstance(r_semi, _FastReader)
    assert list(r_semi) == list(stdlib_csv.reader(io.StringIO(semi), delimiter=";"))


def test_reader_fast_path_large_multichunk(tmp_path: Path) -> None:
    # > 300 KB so StreamReader crosses multiple 256 KB chunk boundaries.
    lines = ["id,name,note"]
    for i in range(6000):
        if i % 100 == 0:
            lines.append("")
        lines.append(f'{i},"user_{i}","line1\nline2 ""{i}"""')
    text = "\n".join(lines) + "\n"
    path = tmp_path / "large.csv"
    path.write_text(text, encoding="utf-8")

    with path.open("r", encoding="utf-8", newline="") as f_std:
        std_r = stdlib_csv.reader(f_std)
        expected = list(std_r)
        expected_lines = std_r.line_num

    with path.open("r", encoding="utf-8", newline="") as f_sup:
        sup_r = csv.reader(f_sup)
        assert isinstance(sup_r, _FastReader)
        actual = list(sup_r)
        actual_lines = sup_r.line_num

    assert actual == expected
    assert actual_lines == expected_lines


def test_reader_fallbacks_non_file_and_exotic_dialects() -> None:
    # Plain list of lines (no trailing newlines)
    lines = ["a,b", "1,2", "3,4"]
    assert list(csv.reader(lines)) == list(stdlib_csv.reader(lines))

    # skipinitialspace
    s1 = "a, b, c\n1, 2, 3\n"
    assert list(csv.reader(io.StringIO(s1), skipinitialspace=True)) == list(
        stdlib_csv.reader(io.StringIO(s1), skipinitialspace=True)
    )

    # escapechar
    s2 = r"a,b\,c,d" + "\n"
    assert list(csv.reader(io.StringIO(s2), escapechar="\\")) == list(
        stdlib_csv.reader(io.StringIO(s2), escapechar="\\")
    )

    # QUOTE_NONNUMERIC
    s3 = '"a",1,2.5\n'
    assert list(csv.reader(io.StringIO(s3), quoting=csv.QUOTE_NONNUMERIC)) == list(
        stdlib_csv.reader(io.StringIO(s3), quoting=stdlib_csv.QUOTE_NONNUMERIC)
    )

    # Custom quotechar
    s4 = "'a,b',c\n"
    assert list(csv.reader(io.StringIO(s4), quotechar="'")) == list(
        stdlib_csv.reader(io.StringIO(s4), quotechar="'")
    )

    # strict=True raises csv.Error
    bad = '"unclosed\n'
    with pytest.raises(csv.Error):
        list(csv.reader(io.StringIO(bad), strict=True))

    # field_size_limit respected
    prev = csv.field_size_limit(4)
    try:
        with pytest.raises(csv.Error):
            list(csv.reader(io.StringIO("abcdef,1\n")))
    finally:
        csv.field_size_limit(prev)


def test_dict_reader_parity() -> None:
    payload = 'a,b,c\n\n1,2\n3,4,5,6,7\n8,"9\n10",11\n'

    std_dr = stdlib_csv.DictReader(
        io.StringIO(payload), restkey="extra", restval="MISSING"
    )
    sup_dr = csv.DictReader(io.StringIO(payload), restkey="extra", restval="MISSING")
    assert isinstance(sup_dr.reader, _FastReader)

    assert sup_dr.fieldnames == std_dr.fieldnames == ["a", "b", "c"]
    assert sup_dr.line_num == std_dr.line_num == 1

    std_rows = list(std_dr)
    sup_rows = list(sup_dr)
    assert sup_rows == std_rows
    assert sup_dr.line_num == std_dr.line_num

    # Explicit fieldnames
    no_hdr = "1,2\n3,4\n"
    assert list(csv.DictReader(io.StringIO(no_hdr), fieldnames=["x", "y"])) == list(
        stdlib_csv.DictReader(io.StringIO(no_hdr), fieldnames=["x", "y"])
    )


def test_dict_reader_looks_up_fieldnames_after_reading_the_row(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Source(io.StringIO):
        owner: Any

        def update(self) -> None:
            self.owner.fieldnames = ["live"]
            self.owner.restkey = "extra"

        def read(self, size: int | None = -1) -> str:
            self.update()
            return super().read(size)

        def read_next_line(self, size: int = -1) -> str:
            self.update()
            return super().readline(size)

    for factory in (stdlib_csv.DictReader, csv.DictReader):
        source = Source("one,two\n")
        monkeypatch.setattr(source, "readline", source.read_next_line)
        source.owner = factory(source, fieldnames=["old"], restkey="stale")
        assert next(source.owner) == {"live": "one", "extra": ["two"]}


def test_dict_reader_hash_callbacks_and_trailing_blank_lines() -> None:
    class Key:
        owner: Any

        def __hash__(self) -> int:
            assert self.owner.line_num == 2
            self.owner.fieldnames = ["new"]
            self.owner.restkey = "extra"
            return 41

    for factory in (stdlib_csv.DictReader, csv.DictReader):
        key = Key()
        reader = factory(io.StringIO("\na,b,c\n\n\n"), fieldnames=[key, "other"])
        key.owner = reader
        assert list(next(reader).values()) == ["a", "b", ["b", "c"]]
        with pytest.raises(StopIteration):
            next(reader)
        assert reader.line_num == 3


def test_dict_reader_respects_fieldnames_property_on_a_subclass() -> None:
    class Renamed(csv.DictReader):
        def __getattribute__(self, name: str) -> Any:
            value = super().__getattribute__(name)
            return ["renamed"] if name == "fieldnames" else value

    assert list(Renamed(io.StringIO("header\nvalue\n"))) == [{"renamed": "value"}]


def test_writer_and_dict_writer_parity() -> None:
    rows: list[list[Any]] = [
        [],
        [""],
        ["a", "b", "c"],
        [True, False, None, 42, 3.14],
        ["a,b", 'a"b', "a\nb"],
    ]
    buf_std = io.StringIO()
    buf_sup = io.StringIO()
    w_std = stdlib_csv.writer(buf_std)
    w_sup = csv.writer(buf_sup)
    for r in rows:
        assert w_sup.writerow(r) == w_std.writerow(r)
    assert buf_sup.getvalue() == buf_std.getvalue()

    # DictWriter
    dict_rows: list[dict[str, Any]] = [
        {"a": 1, "b": "hello, world"},
        {"a": True},
    ]
    d_std = io.StringIO()
    d_sup = io.StringIO()
    dw_std = stdlib_csv.DictWriter(d_std, fieldnames=["a", "b"], restval="N/A")
    dw_sup = csv.DictWriter(d_sup, fieldnames=["a", "b"], restval="N/A")
    dw_std.writeheader()
    dw_sup.writeheader()
    dw_std.writerows(dict_rows)
    dw_sup.writerows(dict_rows)
    assert d_sup.getvalue() == d_std.getvalue()

    with pytest.raises(ValueError):
        dw_sup.writerow({"a": 1, "b": 2, "unexpected": 3})


def test_dialect_registry_and_sniffer() -> None:
    name = "supacsv_test_pipe_dialect"
    csv.register_dialect(name, delimiter="|")
    try:
        assert name in csv.list_dialects()
        assert csv.get_dialect(name).delimiter == "|"
        assert list(csv.reader(io.StringIO("a|b\n1|2\n"), dialect=name)) == [
            ["a", "b"],
            ["1", "2"],
        ]
    finally:
        csv.unregister_dialect(name)

    sample = "name;age;city\nAlice;30;NYC\nBob;25;SF\n"
    dialect = csv.Sniffer().sniff(sample)
    assert dialect.delimiter == ";"
    assert csv.Sniffer().has_header(sample) is True


def test_reader_nul_error_and_resume_follow_physical_input_lines() -> None:
    text = 'first,row\n"opened\nN\x00x\nend",y\nafter,z\n'

    def consume(reader: Any) -> list[tuple[object, int]]:
        seen: list[tuple[object, int]] = []
        while True:
            try:
                result = next(reader)
            except stdlib_csv.Error as exc:
                result = str(exc)
            except StopIteration:
                return seen
            seen.append((result, reader.line_num))

    for newline in ("", "\n") if sys.version_info < (3, 11) else ("",):
        file_text = text if not newline else text.replace("\n", "\r")
        expected = stdlib_csv.reader(io.StringIO(file_text, newline=newline))
        actual = csv.reader(io.StringIO(file_text, newline=newline))
        assert consume(actual) == consume(expected)


def test_dict_reader_uses_current_field_objects_and_shares_raw_cursor() -> None:
    for factory in (stdlib_csv.DictReader, csv.DictReader):
        reader = factory(io.StringIO("a,b,c,d,e,long_name\n" + "1,2,3,4,5,6\n" * 5))
        first = next(reader)
        fields = reader.fieldnames
        assert isinstance(fields, list)
        replacement = "".join(["long", "_name"])
        assert fields[-1] == replacement and fields[-1] is not replacement
        fields[-1] = replacement
        assert next(reader.reader) == ["1", "2", "3", "4", "5", "6"]
        second = next(reader)
        assert list(second)[-1] is replacement
        fields[0] = replacement
        assert next(reader) == {
            replacement: "6",
            "b": "2",
            "c": "3",
            "d": "4",
            "e": "5",
        }
        assert first == {
            "a": "1",
            "b": "2",
            "c": "3",
            "d": "4",
            "e": "5",
            "long_name": "6",
        }


def test_large_reader_blocks_preserve_lines_during_reads_and_at_eof() -> None:
    row = 'k,"' + "x" * 211 + '""quoted""\r\nnext"\r\n\r\n'
    crossed = 'start,ok\n\n\nx,"' + "x" * 22000 + "\n" + "y" * 14000 + '"\n'
    payload = crossed + row * 3400 + 'last,"open\r\nend\r\n'
    delivered = 0
    reads = 0

    class Source(io.StringIO):
        def read(self, size: int | None = -1) -> str:
            nonlocal reads
            reads += 1
            assert getattr(actual, "line_num") == delivered
            return super().read(size)

    actual = csv.reader(Source(payload, newline=""))
    reference = stdlib_csv.reader(io.StringIO(payload, newline=""))
    for expected in reference:
        assert next(actual) == expected
        delivered = getattr(actual, "line_num")
        assert delivered == reference.line_num
    assert list(actual) == []
    if sys.version_info >= (3, 11):
        assert reads > 1


def test_reader_replays_partial_quoted_block_after_blank_records() -> None:
    # The final LF in the first read is inside an open quote. Blanks leading
    # into that record must be yielded exactly once, including their line nums.
    block = 'a,"' + "x" * 380 + '"\r\n'
    prefix = block * 380 + "\n\r\n"
    payload = prefix + 'z,"open\r\n' + "v" * 130_000 + '""end",tail\r\n'
    cut = len(prefix) + len('z,"open\r\n')

    class Source(io.StringIO):
        def read(self, size: int | None = -1) -> str:
            return super().read(cut if self.tell() == 0 else size)

    expected = stdlib_csv.reader(io.StringIO(payload, newline=""))
    actual = csv.reader(Source(payload, newline=""))
    for row in expected:
        assert next(actual) == row
        assert getattr(actual, "line_num") == expected.line_num
    assert list(actual) == []
