import path from "node:path";
import { defineCommand, runMain } from "citty";
import { parse as parseCSV } from "../../src/sync";

interface Point {
  key: string;
  label: string;
  speed: number;
  rss: number;
  kind: "csvjs" | "other";
  stalled?: boolean;
}

interface PanelSpec {
  title: string;
  subtitle: string;
  points: Array<Point>;
  yLabel?: string;
  rafThreshold?: number;
}

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const BENCH_DIR = path.resolve(import.meta.dir, "..", "..", "benchmarks");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");

function escXml(s: string): string {
  return s
    .replaceAll('&', "&amp;")
    .replaceAll('<', "&lt;")
    .replaceAll('>', "&gt;")
    .replaceAll('"', "&quot;");
}

function niceTicks(maxVal: number, targetCount: number): Array<number> {
  const safeMax = maxVal <= 0 ? 1 : maxVal;
  const stepRaw = safeMax / targetCount;
  const mag = Math.pow(10, Math.floor(Math.log10(stepRaw)));
  const norm = stepRaw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const ticks: Array<number> = [];
  for (let v = 0; v <= safeMax * 1.06 + step * 0.01; v += step) {
    ticks.push(Number(v.toFixed(4)));
  }
  if (ticks.length < 2) {ticks.push(Number(step.toFixed(4)));}
  return ticks;
}

function formatTick(v: number): string {
  if (v === 0) {return "0";}
  if (v >= 1000) {return `${Math.round(v)}`;}
  if (Number.isInteger(v)) {return `${v}`;}
  return v.toFixed(v < 1 ? 2 : 1).replace(/\.?0+$/, "");
}

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function boxesOverlap(a: Box, b: Box): boolean {
  return !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
}

function renderPanel(
  panel: PanelSpec,
  ox: number,
  oy: number,
  pw: number,
  ph: number
): string {
  const pad = { l: 48, r: 16, t: 38, b: 36 };
  const plotX = ox + pad.l;
  const plotY = oy + pad.t;
  const plotW = pw - pad.l - pad.r;
  const plotH = ph - pad.t - pad.b;

  const maxSpeed = Math.max(...panel.points.map((p) => p.speed), 1);
  const maxRss = Math.max(
    ...panel.points.map((p) => p.rss),
    panel.rafThreshold ? panel.rafThreshold * 1.35 : 0.1
  );

  const xTicks = niceTicks(maxSpeed * 1.12, 4);
  const yTicks = niceTicks(maxRss * 1.16, 4);
  const domX = Math.max(maxSpeed * 1.1, xTicks.at(-1)!);
  const domY = Math.max(maxRss * 1.12, yTicks.at(-1)!);

  const sx = (v: number) => plotX + (v / domX) * plotW;
  // Inverted linear Y-axis: 0 at top, higher memory/rAF downward so top-right = faster & better
  const sy = (v: number) => plotY + (v / domY) * plotH;

  const out: Array<string> = [];

  // Panel title & subtitle
  out.push(
    `<text x="${plotX}" y="${oy + 16}" font-size="13" font-weight="650" fill="#0F172A">${escXml(panel.title)}</text>`
  , `<text x="${plotX}" y="${oy + 30}" font-size="10.5" fill="#64748B">${escXml(panel.subtitle)}</text>`);

  // Optional 60fps frame-drop stall zone (rAF > 16.7 ms)
  if (panel.rafThreshold !== undefined && panel.rafThreshold < domY) {
    const ty = sy(panel.rafThreshold);
    const zoneH = Math.max(0, plotY + plotH - ty);
    out.push(
      `<rect x="${plotX}" y="${ty.toFixed(1)}" width="${plotW}" height="${zoneH.toFixed(1)}" fill="#FEF2F2" opacity="0.72" />`
    );
  }

  // Subtle gridlines & ticks
  for (const tx of xTicks) {
    const px = sx(tx);
    if (px > plotX + plotW + 1) {continue;}
    if (tx > 0) {
      out.push(
        `<line x1="${px.toFixed(1)}" y1="${plotY}" x2="${px.toFixed(1)}" y2="${plotY + plotH}" stroke="#E2E8F0" stroke-width="0.75" stroke-dasharray="2,3" />`
      );
    }
    out.push(
      `<text x="${px.toFixed(1)}" y="${plotY + plotH + 14}" text-anchor="middle" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#64748B">${formatTick(tx)}</text>`
    );
  }
  for (const ty of yTicks) {
    const py = sy(ty);
    if (py > plotY + plotH + 1) {continue;}
    if (py < plotY + plotH - 1) {
      out.push(
        `<line x1="${plotX}" y1="${py.toFixed(1)}" x2="${plotX + plotW}" y2="${py.toFixed(1)}" stroke="#E2E8F0" stroke-width="0.75" stroke-dasharray="2,3" />`
      );
    }
    out.push(
      `<text x="${plotX - 7}" y="${(py + 3.5).toFixed(1)}" text-anchor="end" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#64748B">${formatTick(ty)}</text>`
    );
  }

  // Clean L-axes
  out.push(
    `<line x1="${plotX}" y1="${plotY}" x2="${plotX}" y2="${plotY + plotH}" stroke="#CBD5E1" stroke-width="1" />`
  , `<line x1="${plotX}" y1="${plotY + plotH}" x2="${plotX + plotW}" y2="${plotY + plotH}" stroke="#CBD5E1" stroke-width="1" />`);

  // Optional 60fps reference line
  let thresholdLabelBox: Box | null = null;
  if (panel.rafThreshold !== undefined && panel.rafThreshold < domY) {
    const ty = sy(panel.rafThreshold);
    out.push(
      `<line x1="${plotX}" y1="${ty.toFixed(1)}" x2="${plotX + plotW}" y2="${ty.toFixed(1)}" stroke="#EF4444" stroke-width="1" stroke-dasharray="4,3" opacity="0.75" />`
    );
    const labelText = "> 16.7 ms drops frames";
    const lx = plotX + plotW - 4;
    const ly = plotY + plotH - 6;
    out.push(
      `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="end" font-size="8.8" fill="#DC2626" opacity="0.82">${escXml(labelText)}</text>`
    );
    thresholdLabelBox = {
      x1: lx - labelText.length * 5.2 - 4,
      y1: ly - 10,
      x2: lx + 2,
      y2: ly + 2,
    };
  }

  // Axis labels
  out.push(
    `<text x="${(plotX + plotW / 2).toFixed(1)}" y="${oy + ph - 5}" text-anchor="middle" font-size="10" fill="#64748B">Speed (MB/s · faster →)</text>`
  , `<text x="${ox + 13}" y="${(plotY + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 ${ox + 13} ${(plotY + plotH / 2).toFixed(1)})" font-size="10" fill="#64748B">${escXml(panel.yLabel ?? "Peak RSS Δ (MB) · leaner →")}</text>`);

  // Map coordinates
  const mapped = panel.points.map((p) => ({
    ...p,
    px: sx(p.speed),
    py: sy(p.rss),
  }));

  // Obstacle boxes for ALL plotted markers (including blue halos) so no text brushes a halo
  const obstacles: Array<Box> = mapped.map((p) => {
    const r = p.kind === "other" ? 6 : 10.5;
    return { x1: p.px - r, y1: p.py - r, x2: p.px + r, y2: p.py + r };
  });
  if (thresholdLabelBox) {obstacles.push(thresholdLabelBox);}

  // Label CSV.js first, then gray competitors highest speed -> lowest
  const placementOrder = [...mapped].sort((a, b) => {
    const pa = a.kind === "other" ? 0 : 1;
    const pb = b.kind === "other" ? 0 : 1;
    if (pa !== pb) {return pb - pa;}
    return b.speed - a.speed;
  });

  const placements = new Map<
    string,
    { lx: number; ly: number; anchor: "start" | "end" | "middle"; box: Box; dist: number }
  >();

  // Candidate offset ring (near direct offsets first, then radial offsets for crowded clusters)
  const offsets: Array<{ dx: number; dy: number; anchor: "start" | "end" | "middle" }> = [
    { dx: 12, dy: 3.5, anchor: "start" },
    { dx: 12, dy: -7, anchor: "start" },
    { dx: -12, dy: 3.5, anchor: "end" },
    { dx: -12, dy: -7, anchor: "end" },
    { dx: 0, dy: -14, anchor: "middle" },
    { dx: 0, dy: 15, anchor: "middle" },
    { dx: 8, dy: 14, anchor: "start" },
    { dx: -8, dy: 14, anchor: "end" },
    // Extended offsets for tight left-axis clusters (with leader lines)
    { dx: 18, dy: -10, anchor: "start" },
    { dx: 18, dy: 4, anchor: "start" },
    { dx: 18, dy: 16, anchor: "start" },
    { dx: 26, dy: -18, anchor: "start" },
    { dx: 26, dy: -4, anchor: "start" },
    { dx: 26, dy: 10, anchor: "start" },
    { dx: 26, dy: 22, anchor: "start" },
    { dx: 38, dy: -26, anchor: "start" },
    { dx: 38, dy: -12, anchor: "start" },
    { dx: 38, dy: 2, anchor: "start" },
    { dx: 38, dy: 16, anchor: "start" },
    { dx: 38, dy: 30, anchor: "start" },
    { dx: 54, dy: -32, anchor: "start" },
    { dx: 54, dy: -18, anchor: "start" },
    { dx: 54, dy: -4, anchor: "start" },
    { dx: 54, dy: 12, anchor: "start" },
    { dx: 54, dy: 26, anchor: "start" },
    { dx: 72, dy: -24, anchor: "start" },
    { dx: 72, dy: -8, anchor: "start" },
    { dx: 72, dy: 8, anchor: "start" },
    { dx: 72, dy: 24, anchor: "start" },
    { dx: -18, dy: -14, anchor: "end" },
    { dx: -18, dy: 16, anchor: "end" },
    { dx: -28, dy: -22, anchor: "end" },
    { dx: -28, dy: 22, anchor: "end" },
    { dx: 0, dy: -22, anchor: "middle" },
    { dx: 0, dy: 26, anchor: "middle" },
  ];

  for (const p of placementOrder) {
    const isOurs = p.kind !== "other";
    const charW = isOurs ? 6.4 : 5.9;
    const textW = p.label.length * charW + 4;
    const textH = 12;

    let best: { lx: number; ly: number; anchor: "start" | "end" | "middle"; box: Box; dist: number; cost: number } | null = null;

    for (const c of offsets) {
      const lx = p.px + c.dx;
      const ly = p.py + c.dy;
      let bx1 = lx;
      if (c.anchor === "end") {bx1 = lx - textW;}
      else if (c.anchor === "middle") {bx1 = lx - textW / 2;}
      const box: Box = {
        x1: bx1 - 2,
        y1: ly - textH + 1,
        x2: bx1 + textW + 2,
        y2: ly + 3,
      };

      // Strictly inside plot frame
      if (
        box.x1 < plotX + 2 ||
        box.x2 > plotX + plotW - 1 ||
        box.y1 < plotY + 1 ||
        box.y2 > plotY + plotH - 1
      ) {
        continue;
      }

      const hits = obstacles.some((o) => boxesOverlap(box, o));
      if (hits) {continue;}

      const dist = Math.hypot(c.dx, c.dy);
      // Slight preference for placing labels directly right of left-edge dots
      const cost = dist + (c.anchor === "start" && p.px < plotX + plotW * 0.45 ? 0 : 1.5);
      if (!best || cost < best.cost) {
        best = { lx, ly, anchor: c.anchor, box, dist, cost };
      }
    }

    // Fallback scan across vertical strips if all ring candidates collided
    if (!best) {
      for (let dx = 14; dx <= 120; dx += 14) {
        for (let dy = -60; dy <= 60; dy += 13) {
          const lx = p.px + dx;
          const ly = p.py + dy;
          const box: Box = {
            x1: lx - 2,
            y1: ly - textH + 1,
            x2: lx + textW + 2,
            y2: ly + 3,
          };
          if (
            box.x1 < plotX + 2 ||
            box.x2 > plotX + plotW - 1 ||
            box.y1 < plotY + 1 ||
            box.y2 > plotY + plotH - 1
          ) {
            continue;
          }
          if (!obstacles.some((o) => boxesOverlap(box, o))) {
            const dist = Math.hypot(dx, dy);
            best = { lx, ly, anchor: "start", box, dist, cost: dist };
            break;
          }
        }
        if (best) {break;}
      }
    }

    if (!best) {
      const lx = Math.min(plotX + plotW - textW - 2, Math.max(plotX + 4, p.px + 8));
      const ly = Math.min(plotY + plotH - 4, Math.max(plotY + 12, p.py - 6));
      const box: Box = { x1: lx - 2, y1: ly - textH + 1, x2: lx + textW + 2, y2: ly + 3 };
      best = { lx, ly, anchor: "start", box, dist: Math.hypot(lx - p.px, ly - p.py), cost: 999 };
    }

    obstacles.push(best.box);
    placements.set(p.key, best);
  }

  // Draw leader lines first (behind markers & text)
  for (const p of mapped) {
    const pl = placements.get(p.key);
    if (!pl) {continue;}
    if (pl.dist > 14) {
      const targetX =
        pl.anchor === "start"
          ? pl.lx - 3
          : pl.anchor === "end"
            ? pl.lx + 3
            : pl.lx;
      const targetY = pl.ly - 3.5;
      const stroke = p.kind === "other" ? "#CBD5E1" : "#93C5FD";
      out.push(
        `<line x1="${p.px.toFixed(1)}" y1="${p.py.toFixed(1)}" x2="${targetX.toFixed(1)}" y2="${targetY.toFixed(1)}" stroke="${stroke}" stroke-width="0.9" />`
      );
    }
  }

  // Draw competitor markers first so blue supacsv always sits cleanly on top
  for (const p of mapped) {
    if (p.kind !== "other") {continue;}
    const dotFill = p.stalled ? "#EF4444" : "#9CA3AF";
    out.push(
      `<circle cx="${p.px.toFixed(1)}" cy="${p.py.toFixed(1)}" r="3.8" fill="${dotFill}" stroke="#FFFFFF" stroke-width="1" />`
    );
  }

  // Draw single blue diamond for supacsv
  for (const p of mapped) {
    if (p.kind !== "csvjs") {continue;}
    const x = p.px;
    const y = p.py;
    out.push(
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="9.5" fill="#2563EB" opacity="0.14" />`
    , `<polygon points="${x.toFixed(1)},${(y - 5.8).toFixed(1)} ${(x + 5.8).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + 5.8).toFixed(1)} ${(x - 5.8).toFixed(1)},${y.toFixed(1)}" fill="#2563EB" stroke="#FFFFFF" stroke-width="1.2" />`);
  }

  // Draw text labels last (always crisp and readable)
  for (const p of mapped) {
    const pl = placements.get(p.key);
    if (!pl) {continue;}
    const isOurs = p.kind === "csvjs";
    const fill = isOurs ? "#1D4ED8" : p.stalled ? "#B91C1C" : "#6B7280";
    const weight = isOurs ? "650" : "450";
    const size = isOurs ? "10.5" : "9.8";
    out.push(
      `<text x="${pl.lx.toFixed(1)}" y="${pl.ly.toFixed(1)}" text-anchor="${pl.anchor}" font-size="${size}" font-weight="${weight}" fill="${fill}">${escXml(p.label)}</text>`
    );
  }

  return out.join("\n");
}

export function renderGridSvg(
  title: string,
  subtitle: string,
  panels: Array<PanelSpec>,
  cols: number,
  directionCue = "↗ Top-right = faster & leaner"
): string {
  const rows = Math.ceil(panels.length / cols);
  const marginX = 20;
  const headerH = 56;
  const gapX = 24;
  const gapY = 22;
  const panelW = 448;
  const panelH = 238;
  const W = marginX * 2 + cols * panelW + (cols - 1) * gapX;
  const H = headerH + rows * panelH + (rows - 1) * gapY + 16;

  const body: Array<string> = [];

  // Header
  body.push(
    `<text x="${marginX}" y="26" font-size="16" font-weight="700" fill="#0F172A">${escXml(title)}</text>`
  , `<text x="${marginX}" y="43" font-size="11" fill="#64748B">${escXml(subtitle)}</text>`);

  // Right-aligned direction cue (no legend needed; every point is labeled directly in-panel)
  const legRight = W - marginX;
  body.push(
    `<text x="${legRight}" y="43" text-anchor="end" font-size="10.5" fill="#64748B">${escXml(directionCue)}</text>`
  , `<line x1="${marginX}" y1="${headerH - 4}" x2="${W - marginX}" y2="${headerH - 4}" stroke="#E2E8F0" stroke-width="1" />`);

  for (let i = 0; i < panels.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = marginX + col * (panelW + gapX);
    const oy = headerH + 6 + row * (panelH + gapY);
    body.push(renderPanel(panels[i]!, ox, oy, panelW, panelH));
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">`,
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="#FFFFFF" stroke="#E2E8F0" />`,
    ...body,
    `</svg>`,
    "",
  ].join("\n");
}

function formatChromeLabel(name: string): string {
  if (name.startsWith("supacsv")) {return "supacsv/client";}
  if (name === "PapaParse (main)") {return "PapaParse";}
  if (name === "PapaParse (worker)") {return "PapaParse (web workers)";}
  return name;
}

async function loadBenchmarkCsv(fileName: string): Promise<Array<Record<string, unknown>>> {
  const csvPath = path.join(BENCH_DIR, fileName);
  return parseCSV<Record<string, unknown>>(await Bun.file(csvPath).text(), { header: true, cast: true });
}

async function generateFromRuntimeCsv(rt: "bun" | "node", rtTitle: string): Promise<void> {
  const rows = await loadBenchmarkCsv(`${rt}.csv`);
  const pickPoints = (op: string, dataset: string, header: boolean, cast?: boolean): Array<Point> => {
    const matched = rows.filter((r) => {
      const speedVal = r.mib_per_sec ?? r.mb_per_sec;
      const rssVal = r.peak_rss_delta_mib ?? r.peak_rss_delta_mb;
      return (
        r.operation === op &&
        r.dataset === dataset &&
        r.header === header &&
        (cast === undefined || r.cast === cast) &&
        speedVal !== "" &&
        speedVal !== undefined &&
        rssVal !== "" &&
        rssVal !== undefined
      );
    });
    const seen = new Set<string>();
    const pts: Array<Point> = [];
    for (const r of matched) {
      const label = String(r.parser);
      if (seen.has(label)) {continue;}
      seen.add(label);
      const isOurs = label === "supacsv" || label === "supacsv/parallel";
      const speedVal = r.mib_per_sec ?? r.mb_per_sec;
      const rssVal = r.peak_rss_delta_mib ?? r.peak_rss_delta_mb;
      pts.push({
        key: label,
        label: isOurs ? "supacsv" : label,
        speed: Number(speedVal),
        rss: Number(rssVal),
        kind: isOurs ? "csvjs" : "other",
      });
    }
    return pts;
  };

  const parsePanels: Array<PanelSpec> = [
    {
      title: "airports.csv (real messy)",
      subtitle: "12.2 MB · 86,483 rows · objects (cast: true)",
      points: pickPoints("parse", "airports.csv", true, true),
    },
    {
      title: "i18n-catalog-utf8.csv (UTF-8 + quotes)",
      subtitle: '15.9 MB · 50,000 rows · 73% non-ASCII + 100k ""',
      points: pickPoints("parse", "i18n-catalog-utf8.csv", true, false),
    },
    {
      title: "crm-multiline-crlf.csv (BOM + CRLF)",
      subtitle: '14.9 MB · 25,000 rows · 50k multiline + 550k ""',
      points: pickPoints("parse", "crm-multiline-crlf.csv", true, false),
    },
    {
      title: "telemetry-wide-120cols.csv (120 cols)",
      subtitle: "17.8 MB · 20,000 rows · objects (cast: true)",
      points: pickPoints("parse", "telemetry-wide-120cols.csv", true, true),
    },
    {
      title: "iot-numeric-dense.csv (columnar)",
      subtitle: "18.5 MB · 200,000 rows · parallel columnar (cast: true)",
      points: pickPoints("columnar", "iot-numeric-dense.csv", true, true),
    },
    {
      title: "customers-10M.csv (streamed, scaled)",
      subtitle: "1.65 GB · 10M rows (100× scaled) · d3-dsv & neat-csv OOM",
      points:
        pickPoints("stream.parse", "customers-10000000.csv", true, false).length > 0
          ? pickPoints("stream.parse", "customers-10000000.csv", true, false)
          : pickPoints("stream", "customers-10000000.csv", true, false),
    },
  ];

  const parseSvg = renderGridSvg(
    `CSV parsing: speed vs. peak RSS Δ (${rtTitle})`,
    "Apple M3 Max (arm64) · Throughput from mitata p50 / streamed p50 · Peak RSS Δ from isolated subprocesses",
    parsePanels,
    2
  );
  const parseOut = path.join(ASSETS_DIR, `speed-vs-ram-${rt}.svg`);
  await Bun.write(parseOut, parseSvg);
  console.log(`wrote ${parseOut}`);

  const pickEncodePoints = (dataset: string): Array<Point> => {
    const bytesPts = pickPoints("bytes", dataset, true);
    if (bytesPts.length > 0) {return bytesPts;}
    const streamBytesPts = pickPoints("stream.bytes", dataset, true);
    if (streamBytesPts.length > 0) {return streamBytesPts;}
    return pickPoints("encode", dataset, true);
  };

  const encodePanels: Array<PanelSpec> = [
    {
      title: "titanic.csv (small, quoted)",
      subtitle: "59 KB · 891 rows · bytes (UTF-8)",
      points: pickEncodePoints("titanic.csv"),
    },
    {
      title: "airports.csv (real messy)",
      subtitle: "12.2 MB · 86,483 rows · bytes (UTF-8)",
      points: pickEncodePoints("airports.csv"),
    },
    {
      title: "i18n-catalog-utf8.csv (UTF-8 + quotes)",
      subtitle: "15.9 MB · 50,000 rows · bytes (UTF-8)",
      points: pickEncodePoints("i18n-catalog-utf8.csv"),
    },
    {
      title: "crm-multiline-crlf.csv (BOM + CRLF)",
      subtitle: "14.9 MB · 25,000 rows · bytes (UTF-8)",
      points: pickEncodePoints("crm-multiline-crlf.csv"),
    },
    {
      title: "telemetry-wide-120cols.csv (120 cols)",
      subtitle: "17.8 MB · 20,000 rows · bytes (UTF-8)",
      points: pickEncodePoints("telemetry-wide-120cols.csv"),
    },
    {
      title: "iot-numeric-dense.csv (numeric dense)",
      subtitle: "18.5 MB · 200,000 rows · bytes (UTF-8)",
      points: pickEncodePoints("iot-numeric-dense.csv"),
    },
  ];

  const encodeSvg = renderGridSvg(
    `CSV encoding (bytes): speed vs. peak RSS Δ (${rtTitle})`,
    "Apple M3 Max (arm64) · Throughput from mitata p50 · Peak RSS Δ from isolated subprocesses",
    encodePanels,
    2
  );
  const encodeOut = path.join(ASSETS_DIR, `encode-speed-vs-ram-${rt}.svg`);
  await Bun.write(encodeOut, encodeSvg);
  console.log(`wrote ${encodeOut}`);
}

async function generateFromChromeCsv(): Promise<void> {
  const chromeCsvPath = path.join(BENCH_DIR, "chrome.csv");
  if (!(await Bun.file(chromeCsvPath).exists())) {return;}
  const rows = await loadBenchmarkCsv("chrome.csv");
  const runtimeName = String(rows[0]?.runtime ?? "Chrome 158");

  const parseMeta: Array<{ file: string; cast: boolean; title: string; subtitle: string }> = [
    { file: "titanic.csv", cast: false, title: "titanic.csv (small, quoted)", subtitle: "59 KB · 891 rows · inline (< 3 MB)" },
    { file: "airports.csv", cast: true, title: "airports.csv (real messy)", subtitle: "12.2 MB · 86,483 rows · Web Worker (cast: true)" },
    { file: "i18n-catalog-utf8.csv", cast: false, title: "i18n-catalog-utf8.csv (UTF-8 + quotes)", subtitle: "15.9 MB · 50,000 rows · Web Worker (>= 3 MB)" },
    { file: "crm-multiline-crlf.csv", cast: false, title: "crm-multiline-crlf.csv (BOM + CRLF)", subtitle: "14.9 MB · 25,000 rows · Web Worker (>= 3 MB)" },
    { file: "telemetry-wide-120cols.csv", cast: true, title: "telemetry-wide-120cols.csv (120 cols)", subtitle: "17.8 MB · 20,000 rows · Web Worker (cast: true)" },
    { file: "iot-numeric-dense.csv", cast: true, title: "iot-numeric-dense.csv (numeric dense)", subtitle: "18.5 MB · 200,000 rows · Web Worker (cast: true)" },
  ];

  const parsePanels: Array<PanelSpec> = parseMeta.map((m) => {
    const matched = rows.filter(
      (r) => r.operation === "parse" && r.dataset === m.file && r.header === true && r.cast === m.cast
    );
    const points: Array<Point> = matched.map((r) => {
      const parser = String(r.parser);
      const isOurs = parser.startsWith("supacsv");
      const raf = Number(r.max_raf_ms);
      const speedVal = r.mib_per_sec ?? r.mb_per_sec;
      return {
        key: parser,
        label: formatChromeLabel(parser),
        speed: Number(speedVal),
        rss: raf,
        kind: isOurs ? "csvjs" : "other",
        stalled: !isOurs && raf > 17.0,
      };
    });
    return {
      title: m.title,
      subtitle: m.subtitle,
      points,
      yLabel: "Max rAF (ms) · smoother →",
      rafThreshold: 16.7,
    };
  });

  const parseSvg = renderGridSvg(
    `Browser parsing: speed vs. UI frame stall (${runtimeName})`,
    "Apple M3 Max (arm64) · full parse materialization · Red points drop 60fps frames (> 16.7 ms max rAF)",
    parsePanels,
    2,
    "↗ Top-right = faster & 60fps smooth"
  );
  const parseOut = path.join(ASSETS_DIR, "speed-vs-ram-chrome.svg");
  await Bun.write(parseOut, parseSvg);
  console.log(`wrote ${parseOut}`);

  const encodeMeta: Array<{ file: string; title: string; subtitle: string }> = [
    { file: "titanic.csv", title: "titanic.csv (small, quoted)", subtitle: "59 KB · 891 rows · inline" },
    { file: "airports.csv", title: "airports.csv (real messy)", subtitle: "12.2 MB · 86,483 rows · Web Worker pool" },
    { file: "i18n-catalog-utf8.csv", title: "i18n-catalog-utf8.csv (UTF-8 + quotes)", subtitle: "15.9 MB · 50,000 rows · Web Worker pool" },
    { file: "crm-multiline-crlf.csv", title: "crm-multiline-crlf.csv (BOM + CRLF)", subtitle: "14.9 MB · 25,000 rows · Web Worker pool" },
    { file: "telemetry-wide-120cols.csv", title: "telemetry-wide-120cols.csv (120 cols)", subtitle: "17.8 MB · 20,000 rows · Web Worker pool" },
    { file: "iot-numeric-dense.csv", title: "iot-numeric-dense.csv (numeric dense)", subtitle: "18.5 MB · 200,000 rows · Web Worker pool" },
  ];

  const encodePanels: Array<PanelSpec> = encodeMeta.map((m) => {
    const pickChromeEncode = () => {
      const byBytes = rows.filter(
        (r) => r.operation === "bytes" && r.dataset === m.file && r.header === true
      );
      if (byBytes.length > 0) {return byBytes;}
      const byStreamBytes = rows.filter(
        (r) => r.operation === "stream.bytes" && r.dataset === m.file && r.header === true
      );
      if (byStreamBytes.length > 0) {return byStreamBytes;}
      return rows.filter(
        (r) => r.operation === "encode" && r.dataset === m.file && r.header === true
      );
    };
    const matched = pickChromeEncode();
    const points: Array<Point> = matched.map((r) => {
      const parser = String(r.parser);
      const isOurs = parser.startsWith("supacsv");
      const raf = Number(r.max_raf_ms);
      const speedVal = r.mib_per_sec ?? r.mb_per_sec;
      return {
        key: parser,
        label: formatChromeLabel(parser),
        speed: Number(speedVal),
        rss: raf,
        kind: isOurs ? "csvjs" : "other",
        stalled: !isOurs && raf > 17.0,
      };
    });
    return {
      title: m.title,
      subtitle: m.subtitle,
      points,
      yLabel: "Max rAF (ms) · smoother →",
      rafThreshold: 16.7,
    };
  });

  const encodeSvg = renderGridSvg(
    `Browser encoding (bytes): speed vs. UI frame stall (${runtimeName})`,
    "Apple M3 Max (arm64) · encode objects to UTF-8 Uint8Array · Red points drop 60fps frames (> 16.7 ms max rAF)",
    encodePanels,
    2,
    "↗ Top-right = faster & 60fps smooth"
  );
  const encodeOut = path.join(ASSETS_DIR, "encode-speed-vs-ram-chrome.svg");
  await Bun.write(encodeOut, encodeSvg);
  console.log(`wrote ${encodeOut}`);
}

async function generateFromWorkerdCsv(): Promise<void> {
  const workerdCsvPath = path.join(BENCH_DIR, "workerd.csv");
  if (!(await Bun.file(workerdCsvPath).exists())) {return;}
  const rows = await loadBenchmarkCsv("workerd.csv");
  const runtimeName = String(rows[0]?.runtime ?? "workerd");

  const pickPoints = (op: string, dataset: string, header: boolean, cast?: boolean): Array<Point> => {
    const matched = rows.filter((r) => {
      const speedVal = r.mib_per_sec ?? r.mb_per_sec;
      const rssVal = r.peak_rss_delta_mib ?? r.peak_rss_delta_mb;
      return (
        r.operation === op &&
        r.dataset === dataset &&
        r.header === header &&
        (cast === undefined || r.cast === cast) &&
        speedVal !== "" &&
        speedVal !== undefined &&
        rssVal !== "" &&
        rssVal !== undefined
      );
    });
    const seen = new Set<string>();
    const pts: Array<Point> = [];
    for (const r of matched) {
      const label = String(r.parser);
      if (seen.has(label)) {continue;}
      seen.add(label);
      const isOurs = label === "supacsv";
      const speedVal = r.mib_per_sec ?? r.mb_per_sec;
      const rssVal = r.peak_rss_delta_mib ?? r.peak_rss_delta_mb;
      pts.push({
        key: label,
        label,
        speed: Number(speedVal),
        rss: Number(rssVal),
        kind: isOurs ? "csvjs" : "other",
      });
    }
    return pts;
  };

  const parsePanels: Array<PanelSpec> = [
    {
      title: "titanic.csv (small, quoted)",
      subtitle: "59 KB · 891 rows · objects (cast: false)",
      points: pickPoints("parse", "titanic.csv", true, false),
    },
    {
      title: "airports.csv (real messy)",
      subtitle: "12.2 MB · 86,483 rows · objects (cast: true)",
      points: pickPoints("parse", "airports.csv", true, true),
    },
    {
      title: "i18n-catalog-utf8.csv (UTF-8 + quotes)",
      subtitle: '15.9 MB · 50,000 rows · 73% non-ASCII + 100k ""',
      points: pickPoints("parse", "i18n-catalog-utf8.csv", true, false),
    },
    {
      title: "crm-multiline-crlf.csv (BOM + CRLF)",
      subtitle: '14.9 MB · 25,000 rows · 50k multiline + 550k ""',
      points: pickPoints("parse", "crm-multiline-crlf.csv", true, false),
    },
    {
      title: "telemetry-wide-120cols.csv (120 cols)",
      subtitle: "17.8 MB · 20,000 rows · objects (cast: true)",
      points: pickPoints("parse", "telemetry-wide-120cols.csv", true, true),
    },
    {
      title: "iot-numeric-dense.csv (numeric dense)",
      subtitle: "18.5 MB · 200,000 rows · objects (cast: true)",
      points: pickPoints("parse", "iot-numeric-dense.csv", true, true),
    },
  ];

  const parseSvg = renderGridSvg(
    `CSV parsing: speed vs. peak RSS Δ (Cloudflare ${runtimeName})`,
    "Apple M3 Max (arm64) · Static WASM SIMD128 in V8 isolate · Peak RSS Δ from isolated workerd processes",
    parsePanels,
    2
  );
  const parseOut = path.join(ASSETS_DIR, "speed-vs-ram-workerd.svg");
  await Bun.write(parseOut, parseSvg);
  console.log(`wrote ${parseOut}`);

  const pickWorkerdEncode = (dataset: string): Array<Point> => {
    const bytesPts = pickPoints("bytes", dataset, true);
    if (bytesPts.length > 0) {return bytesPts;}
    const streamBytesPts = pickPoints("stream.bytes", dataset, true);
    if (streamBytesPts.length > 0) {return streamBytesPts;}
    return pickPoints("encode", dataset, true);
  };

  const encodePanels: Array<PanelSpec> = [
    {
      title: "titanic.csv (small, quoted)",
      subtitle: "59 KB · 891 rows · bytes (UTF-8)",
      points: pickWorkerdEncode("titanic.csv"),
    },
    {
      title: "airports.csv (real messy)",
      subtitle: "12.2 MB · 86,483 rows · bytes (UTF-8)",
      points: pickWorkerdEncode("airports.csv"),
    },
    {
      title: "i18n-catalog-utf8.csv (UTF-8 + quotes)",
      subtitle: "15.9 MB · 50,000 rows · bytes (UTF-8)",
      points: pickWorkerdEncode("i18n-catalog-utf8.csv"),
    },
    {
      title: "crm-multiline-crlf.csv (BOM + CRLF)",
      subtitle: "14.9 MB · 25,000 rows · bytes (UTF-8)",
      points: pickWorkerdEncode("crm-multiline-crlf.csv"),
    },
    {
      title: "telemetry-wide-120cols.csv (120 cols)",
      subtitle: "17.8 MB · 20,000 rows · bytes (UTF-8)",
      points: pickWorkerdEncode("telemetry-wide-120cols.csv"),
    },
    {
      title: "iot-numeric-dense.csv (numeric dense)",
      subtitle: "18.5 MB · 200,000 rows · bytes (UTF-8)",
      points: pickWorkerdEncode("iot-numeric-dense.csv"),
    },
  ];

  const encodeSvg = renderGridSvg(
    `CSV encoding (bytes): speed vs. peak RSS Δ (Cloudflare ${runtimeName})`,
    "Apple M3 Max (arm64) · Static WASM in V8 isolate · Peak RSS Δ from isolated workerd processes",
    encodePanels,
    2
  );
  const encodeOut = path.join(ASSETS_DIR, "encode-speed-vs-ram-workerd.svg");
  await Bun.write(encodeOut, encodeSvg);
  console.log(`wrote ${encodeOut}`);
}

const main = defineCommand({
  meta: {
    name: "charts",
    description: "Generate static SVG speed-vs-RAM / frame-stall charts from ts/benchmarks/*.csv",
  },
  args: {
    runtime: {
      type: "positional",
      description: "Optional runtime filter (bun | node | chrome | workerd); omit to generate all",
      required: false,
    },
  },
  async run({ args }) {
    const only = args.runtime;
    if (only && only !== "bun" && only !== "node" && only !== "chrome" && only !== "workerd") {
      throw new Error(`Invalid runtime "${only}". Expected one of: bun, node, chrome, workerd`);
    }
    if (!only || only === "bun") {await generateFromRuntimeCsv("bun", `Bun ${Bun.version}`);}
    if (!only || only === "node") {await generateFromRuntimeCsv("node", "Node v26.14.0");}
    if (!only || only === "chrome") {await generateFromChromeCsv();}
    if (!only || only === "workerd") {await generateFromWorkerdCsv();}
  },
});

if (import.meta.main) {
  await runMain(main);
}
