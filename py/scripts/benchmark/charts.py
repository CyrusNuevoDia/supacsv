"""Generate static speed-vs-RAM SVG charts from Python benchmark CSVs."""

from __future__ import annotations

import csv
import math
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal
from xml.sax.saxutils import escape

import typer

BENCH_SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_SCRIPTS_DIR.parents[2]
BENCH_DIR = REPO_ROOT / "py" / "benchmarks"
OUT_CSV = BENCH_DIR / "cpython.csv"
PYODIDE_CSV = BENCH_DIR / "pyodide.csv"
ASSETS_DIR = REPO_ROOT / "assets"

app = typer.Typer(
    add_completion=False,
    help="Generate static speed-vs-RAM SVG charts for CPython and Pyodide benchmarks.",
)


@dataclass
class Point:
    lib: str
    mb_s: float
    rss_mb: float
    px: float = 0.0
    py: float = 0.0


@dataclass
class Box:
    x0: float
    y0: float
    x1: float
    y1: float

    def overlaps(self, other: Box) -> bool:
        return not (
            self.x1 < other.x0
            or self.x0 > other.x1
            or self.y1 < other.y0
            or self.y0 > other.y1
        )


def _nice_max(val: float) -> float:
    if val <= 0:
        return 8.0
    exp = 10.0 ** math.floor(math.log10(val))
    frac = val / exp
    # Pick steps that divide cleanly into 4 integer grid intervals
    for step in (1.2, 1.6, 2.0, 2.4, 2.8, 3.2, 4.0, 4.8, 6.0, 8.0, 10.0):
        if frac <= step:
            res = step * exp
            return max(4.0, math.ceil(res / 4.0) * 4.0)
    return 10.0 * exp


def _fmt_tick(v: float) -> str:
    if v >= 1000 and abs(v - round(v)) < 1e-6:
        return f"{int(round(v)):,}"
    if abs(v - round(v)) < 1e-6:
        return str(int(round(v)))
    return f"{v:.1f}"


def _place_labels(
    pts: list[Point],
    plot_x: float,
    plot_y: float,
    plot_w: float,
    plot_h: float,
) -> list[tuple[Point, float, float, str, float]]:
    placed: list[tuple[Point, float, float, str, float]] = []
    used_boxes: list[Box] = []
    # Reserve point markers (with wider clearance for supacsv diamond halo).
    for p in pts:
        r = 10.0 if p.lib.startswith("supacsv") else 6.0
        used_boxes.append(Box(p.px - r, p.py - r, p.px + r, p.py + r))

    # Place supacsv first so it gets prime label real estate
    order = sorted(
        pts,
        key=lambda p: (
            0 if p.lib == "supacsv" else (1 if p.lib == "supacsv.csv" else 2),
            -p.mb_s,
        ),
    )

    candidates = [
        (10, 3.5, "start"),
        (-10, 3.5, "end"),
        (0, -11, "middle"),
        (0, 17, "middle"),
        (12, -10, "start"),
        (-12, -10, "end"),
        (12, 16, "start"),
        (-12, 16, "end"),
        (22, -16, "start"),
        (-22, -16, "end"),
        (22, 22, "start"),
        (-22, 22, "end"),
        (0, -24, "middle"),
        (0, 30, "middle"),
        (36, -24, "start"),
        (36, -8, "start"),
        (36, 8, "start"),
        (36, 24, "start"),
        (56, -24, "start"),
        (56, 24, "start"),
        (18, -32, "start"),
        (36, -38, "start"),
        (56, -38, "start"),
        (56, 38, "start"),
        (76, -20, "start"),
        (76, 0, "start"),
        (76, 20, "start"),
    ]

    for p in order:
        w = len(p.lib) * 6.3 + 4.0
        h = 12.0
        best: tuple[float, float, float, str, Box, float] | None = None
        for dx, dy, anchor in candidates:
            lx = p.px + dx
            ly = p.py + dy
            if anchor == "start":
                bx0, bx1 = lx - 1, lx + w + 1
            elif anchor == "end":
                bx0, bx1 = lx - w - 1, lx + 1
            else:
                bx0, bx1 = lx - w / 2 - 1, lx + w / 2 + 1
            by0, by1 = ly - h + 2, ly + 3
            if (
                bx0 < plot_x + 2
                or bx1 > plot_x + plot_w - 2
                or by0 < plot_y + 2
                or by1 > plot_y + plot_h - 2
            ):
                continue
            box = Box(bx0, by0, bx1, by1)
            if any(box.overlaps(u) for u in used_boxes):
                continue
            dist = math.hypot(dx, dy)
            score = dist
            if best is None or score < best[0]:
                best = (score, lx, ly, anchor, box, dist)
        if best is None:
            # Fallback: clamp inside plot box
            anchor = "end" if p.px > plot_x + plot_w * 0.65 else "start"
            lx = p.px - 10 if anchor == "end" else p.px + 10
            ly = max(plot_y + 12, min(plot_y + plot_h - 6, p.py - 10))
            bx0 = lx - w if anchor == "end" else lx
            box = Box(bx0, ly - h + 2, bx0 + w, ly + 3)
            used_boxes.append(box)
            placed.append((p, lx, ly, anchor, math.hypot(lx - p.px, ly - p.py)))
        else:
            _, lx, ly, anchor, box, dist = best
            used_boxes.append(box)
            placed.append((p, lx, ly, anchor, dist))
    return placed


def _render_panel(
    title: str,
    subtitle: str,
    pts: list[Point],
    x0: float,
    y0: float,
    plot_w: float,
    plot_h: float,
) -> list[str]:
    out: list[str] = []
    plot_x = x0 + 58
    plot_y = y0 + 36

    out.append(
        f'<text x="{plot_x:.1f}" y="{y0 + 14:.1f}" font-size="13" font-weight="650" '
        f'fill="#0F172A">{escape(title)}</text>'
    )
    out.append(
        f'<text x="{plot_x:.1f}" y="{y0 + 28:.1f}" font-size="10.5" '
        f'fill="#64748B">{escape(subtitle)}</text>'
    )

    max_x = _nice_max(max((p.mb_s for p in pts), default=100.0) * 1.12)
    max_y = _nice_max(max((p.rss_mb for p in pts), default=10.0) * 1.15)
    if max_y < 4.0:
        max_y = 4.0

    # Grid lines & ticks (X: 0..max_x, Y: 0 at top .. max_y at bottom)
    for i in range(5):
        frac = i / 4.0
        gx = plot_x + frac * plot_w
        if i > 0:
            out.append(
                f'<line x1="{gx:.1f}" y1="{plot_y:.1f}" x2="{gx:.1f}" '
                f'y2="{plot_y + plot_h:.1f}" stroke="#E2E8F0" stroke-width="0.75" '
                f'stroke-dasharray="2,3" />'
            )
        out.append(
            f'<text x="{gx:.1f}" y="{plot_y + plot_h + 14:.1f}" '
            f'text-anchor="middle" font-size="10" '
            f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
            f'fill="#64748B">{_fmt_tick(max_x * frac)}</text>'
        )

    for i in range(5):
        frac = i / 4.0
        gy = plot_y + frac * plot_h
        if i < 4:
            out.append(
                f'<line x1="{plot_x:.1f}" y1="{gy:.1f}" x2="{plot_x + plot_w:.1f}" '
                f'y2="{gy:.1f}" stroke="#E2E8F0" stroke-width="0.75" '
                f'stroke-dasharray="2,3" />'
            )
        out.append(
            f'<text x="{plot_x - 7:.1f}" y="{gy + 3.5:.1f}" text-anchor="end" '
            f'font-size="10" '
            f'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
            f'fill="#64748B">{_fmt_tick(max_y * frac)}</text>'
        )

    # Axes
    out.append(
        f'<line x1="{plot_x:.1f}" y1="{plot_y:.1f}" x2="{plot_x:.1f}" '
        f'y2="{plot_y + plot_h:.1f}" stroke="#CBD5E1" stroke-width="1" />'
    )
    out.append(
        f'<line x1="{plot_x:.1f}" y1="{plot_y + plot_h:.1f}" '
        f'x2="{plot_x + plot_w:.1f}" y2="{plot_y + plot_h:.1f}" '
        f'stroke="#CBD5E1" stroke-width="1" />'
    )
    out.append(
        f'<text x="{plot_x + plot_w / 2:.1f}" y="{plot_y + plot_h + 31:.1f}" '
        f'text-anchor="middle" font-size="10" fill="#64748B">'
        f"Speed (MB/s · faster →)</text>"
    )
    out.append(
        f'<text x="{plot_x - 44:.1f}" y="{plot_y + plot_h / 2:.1f}" '
        f'text-anchor="middle" transform="rotate(-90 {plot_x - 44:.1f} '
        f'{plot_y + plot_h / 2:.1f})" font-size="10" fill="#64748B">'
        f"Peak RSS Δ (MB) · leaner →</text>"
    )

    for p in pts:
        p.px = plot_x + (p.mb_s / max_x) * plot_w
        p.py = plot_y + (p.rss_mb / max_y) * plot_h

    placed = _place_labels(pts, plot_x, plot_y, plot_w, plot_h)

    # Leader lines first
    for p, lx, ly, _, dist in placed:
        if dist > 15:
            stroke = "#93C5FD" if p.lib.startswith("supacsv") else "#CBD5E1"
            out.append(
                f'<line x1="{p.px:.1f}" y1="{p.py:.1f}" x2="{lx:.1f}" '
                f'y2="{ly - 3:.1f}" stroke="{stroke}" stroke-width="0.9" />'
            )

    # Non-supacsv dots
    for p in pts:
        if not p.lib.startswith("supacsv"):
            out.append(
                f'<circle cx="{p.px:.1f}" cy="{p.py:.1f}" r="3.8" '
                f'fill="#9CA3AF" stroke="#FFFFFF" stroke-width="1" />'
            )

    # supacsv.csv sky-blue diamond & supacsv royal-blue diamond on top
    for p in pts:
        if p.lib == "supacsv.csv":
            out.append(
                f'<circle cx="{p.px:.1f}" cy="{p.py:.1f}" r="8.0" '
                f'fill="#0EA5E9" opacity="0.14" />'
            )
            out.append(
                f'<polygon points="{p.px:.1f},{p.py - 5.2:.1f} '
                f"{p.px + 5.2:.1f},{p.py:.1f} {p.px:.1f},{p.py + 5.2:.1f} "
                f'{p.px - 5.2:.1f},{p.py:.1f}" fill="#0284C7" stroke="#FFFFFF" '
                f'stroke-width="1.2" />'
            )
    for p in pts:
        if p.lib == "supacsv":
            out.append(
                f'<circle cx="{p.px:.1f}" cy="{p.py:.1f}" r="9.5" '
                f'fill="#2563EB" opacity="0.14" />'
            )
            out.append(
                f'<polygon points="{p.px:.1f},{p.py - 5.8:.1f} '
                f"{p.px + 5.8:.1f},{p.py:.1f} {p.px:.1f},{p.py + 5.8:.1f} "
                f'{p.px - 5.8:.1f},{p.py:.1f}" fill="#2563EB" stroke="#FFFFFF" '
                f'stroke-width="1.2" />'
            )

    # Labels
    for p, lx, ly, anchor, _ in placed:
        if p.lib == "supacsv":
            color, weight, size = "#1D4ED8", "650", "10.5"
        elif p.lib == "supacsv.csv":
            color, weight, size = "#0369A1", "600", "10.0"
        else:
            color, weight, size = "#6B7280", "450", "9.8"
        out.append(
            f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="{anchor}" '
            f'font-size="{size}" font-weight="{weight}" fill="{color}">'
            f"{escape(p.lib)}</text>"
        )

    return out


def _render_svg(
    title: str,
    subtitle: str,
    panels: list[tuple[str, str, list[Point]]],
    cols: int,
    out_path: Path,
) -> None:
    rows = math.ceil(len(panels) / cols)
    width = 960
    plot_w = 374.0
    plot_h = 164.0
    col_step = 462.0
    row_step = 248.0
    top_pad = 64.0
    height = int(top_pad + rows * row_step + 16)

    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
        f'width="{width}" height="{height}" '
        f"font-family=\"-apple-system, BlinkMacSystemFont, 'Segoe UI', "
        f'Roboto, Helvetica, Arial, sans-serif">',
        f'<rect x="0.5" y="0.5" width="{width - 1}" height="{height - 1}" '
        f'rx="10" fill="#FFFFFF" stroke="#E2E8F0" />',
        f'<text x="20" y="26" font-size="16" font-weight="700" fill="#0F172A">'
        f"{escape(title)}</text>",
        f'<text x="20" y="43" font-size="11" fill="#64748B">{escape(subtitle)}</text>',
        f'<text x="{width - 20}" y="43" text-anchor="end" font-size="10.5" '
        f'fill="#64748B">↗ Top-right = faster &amp; leaner</text>',
        f'<line x1="20" y1="52" x2="{width - 20}" y2="52" stroke="#E2E8F0" '
        f'stroke-width="1" />',
    ]

    for idx, (ptitle, psub, pts) in enumerate(panels):
        r = idx // cols
        c = idx % cols
        lines.extend(
            _render_panel(
                ptitle,
                psub,
                pts,
                x0=16.0 + c * col_step,
                y0=top_pad + r * row_step,
                plot_w=plot_w,
                plot_h=plot_h,
            )
        )

    lines.append("</svg>")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Wrote {out_path}")


PARSE_PANEL_SPECS: list[tuple[str, str, str]] = [
    (
        "titanic.csv",
        "titanic.csv (small, quoted)",
        "59 KB · 891 rows · dicts (header=True)",
    ),
    (
        "airports.csv",
        "airports.csv (real messy)",
        "12.2 MB · 86,437 rows · dicts (header=True)",
    ),
    (
        "i18n-catalog-utf8.csv",
        "i18n-catalog-utf8.csv (UTF-8 + quotes)",
        '15.9 MB · 50k rows · 73% non-ASCII + 100k ""',
    ),
    (
        "crm-multiline-crlf.csv",
        "crm-multiline-crlf.csv (BOM + CRLF)",
        "14.9 MB · 25k rows · BOM + CRLF + multiline",
    ),
    (
        "telemetry-wide-120cols.csv",
        "telemetry-wide-120cols.csv (120 cols)",
        "17.8 MB · 20k rows × 120 cols · dicts (header=True)",
    ),
    (
        "iot-numeric-dense.csv",
        "iot-numeric-dense.csv (numeric dense)",
        "18.5 MB · 200k rows · dicts (cast=True)",
    ),
]

ENCODE_PANEL_SPECS: list[tuple[str, str, str]] = [
    (
        "titanic.csv",
        "titanic.csv (small, quoted)",
        "59 KB · 891 rows · dict rows",
    ),
    (
        "airports.csv",
        "airports.csv (real messy)",
        "12.2 MB · 86,437 rows · dict rows",
    ),
    (
        "i18n-catalog-utf8.csv",
        "i18n-catalog-utf8.csv (UTF-8 + quotes)",
        "15.9 MB · 50k rows · UTF-8 dict rows",
    ),
    (
        "crm-multiline-crlf.csv",
        "crm-multiline-crlf.csv (BOM + CRLF)",
        "14.9 MB · 25k rows · BOM + CRLF + multiline",
    ),
    (
        "telemetry-wide-120cols.csv",
        "telemetry-wide-120cols.csv (120 cols)",
        "17.8 MB · 20k rows × 120 cols · dict rows",
    ),
    (
        "iot-numeric-dense.csv",
        "iot-numeric-dense.csv (numeric dense)",
        "18.5 MB · 200k rows · real int/float dicts",
    ),
]


def _load_points(
    csv_path: Path,
) -> tuple[dict[tuple[str, str], list[Point]], str | None]:
    by_key: dict[tuple[str, str], list[Point]] = {}
    runtime_label: str | None = None
    with csv_path.open("r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            if runtime_label is None and row.get("runtime"):
                runtime_label = row["runtime"].strip()
            key = (row["mode"], row["dataset"])
            speed_val = (
                row.get("mib_per_s")
                or row.get("mb_per_s")
                or row.get("mib_per_sec")
                or row.get("mb_per_sec")
            )
            rss_val = (
                row.get("peak_rss_delta_mib")
                or row.get("peak_rss_delta_mb")
                or row.get("peak_heap_delta_mib")
                or row.get("peak_heap_delta_mb")
            )
            if not speed_val or not rss_val:
                continue
            by_key.setdefault(key, []).append(
                Point(
                    lib=row["library"],
                    mb_s=float(speed_val),
                    rss_mb=float(rss_val),
                )
            )
    return by_key, runtime_label


def _render_runtime_charts(
    rt: Literal["cpython", "pyodide"],
    csv_path: Path,
    out_dir: Path,
) -> None:
    by_key, csv_runtime = _load_points(csv_path)
    py_ver = f"{sys.version_info.major}.{sys.version_info.minor}"
    if rt == "cpython":
        rt_title = csv_runtime or f"CPython {py_ver}"
        subtitle = (
            "Apple M3 Max (arm64) · pyperf median · "
            "Peak RSS Δ from isolated subprocesses"
        )
    else:
        rt_title = csv_runtime or "Pyodide WASM"
        subtitle = (
            "Apple M3 Max (arm64) · Pyodide WebAssembly · Peak RSS Δ from isolated runs"
        )

    parse_panels = [
        (title, psub, by_key.get(("dict_reader", dataset), []))
        for dataset, title, psub in PARSE_PANEL_SPECS
    ]
    _render_svg(
        f"CSV reading: speed vs. peak RSS Δ ({rt_title})",
        subtitle,
        parse_panels,
        cols=2,
        out_path=out_dir / f"speed-vs-ram-{rt}.svg",
    )

    encode_panels = [
        (title, psub, by_key.get(("write_dicts", dataset), []))
        for dataset, title, psub in ENCODE_PANEL_SPECS
    ]
    _render_svg(
        f"CSV writing: speed vs. peak RSS Δ ({rt_title})",
        subtitle,
        encode_panels,
        cols=2,
        out_path=out_dir / f"encode-speed-vs-ram-{rt}.svg",
    )


@app.command()
def main(
    runtime: Annotated[
        Literal["cpython", "pyodide", "all"],
        typer.Option(
            "--runtime",
            help="Target runtime chart(s) to generate: cpython, pyodide, or all.",
        ),
    ] = "all",
    csv_path: Annotated[
        Path | None,
        typer.Option(
            "--csv",
            help=(
                "Override input benchmark CSV file "
                "(applies when --runtime is cpython or pyodide)."
            ),
        ),
    ] = None,
    out_dir: Annotated[
        Path,
        typer.Option(
            "--out-dir",
            help="Output directory for generated SVG charts.",
        ),
    ] = ASSETS_DIR,
) -> None:
    targets: list[Literal["cpython", "pyodide"]] = (
        ["cpython", "pyodide"] if runtime == "all" else [runtime]
    )
    for rt in targets:
        default_csv = OUT_CSV if rt == "cpython" else PYODIDE_CSV
        src = csv_path if (csv_path is not None and runtime != "all") else default_csv
        if not src.exists():
            if runtime == "all":
                continue
            raise typer.BadParameter(f"Benchmark CSV not found: {src}")
        _render_runtime_charts(rt, src, out_dir)


if __name__ == "__main__":
    app()
