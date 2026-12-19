import {
  formatDatasetLabel,
  formatLatency,
  formatSizeMB,
  formatThroughput,
  getSnippetForOperation,
  getTargetBenchmarks,
  isSupacsvEntry,
  sortDatasetNames,
  type StaticTargetId,
} from "./benchmarks";
import { DATASET_PREVIEWS } from "./dataset-previews";
import {
  PRESETS,
  SIZE_OPTIONS,
  formatBytes,
  generatePresetDataset,
  loadCustomDataset,
  type LoadedDataset,
  type PresetId,
  type SizeMB,
} from "./datasets";
import {
  BENCHMARK_RUNS,
  getActiveParsers,
  runParserBenchmark,
  type ParseRunMetrics,
  type ParserId,
  type ParserSpec,
} from "./runners";
import { BouncingStage } from "./stage";

type TabId = "chrome" | StaticTargetId;

const TABS: ReadonlyArray<{
  id: TabId;
  label: string;
  headline: string;
  installCmd: string;
  installPrompt: string;
  live?: boolean;
}> = [
  {
    id: "chrome",
    label: "Chrome",
    headline:
      "supacsv is the fastest CSV parser and encoder for Chrome—2.9× to 16.8× faster than the rest—up to 846\u00A0MB/s for parsing and 1,168\u00A0MB/s for encoding.",
    installCmd: "npm install supacsv",
    installPrompt: "$",
    live: true,
  },
  {
    id: "node",
    label: "Node",
    headline:
      "supacsv is the fastest CSV parser and encoder for Node—2.7× to 16.8× faster than the rest—up to 2,703\u00A0MB/s for parsing and 1,009\u00A0MB/s for encoding.",
    installCmd: "npm install supacsv",
    installPrompt: "$",
  },
  {
    id: "bun",
    label: "Bun",
    headline:
      "supacsv is the fastest CSV parser and encoder for Bun—2.5× to 19.5× faster than the rest—up to 3,884\u00A0MB/s for parsing and 1,355\u00A0MB/s for encoding.",
    installCmd: "bun add supacsv",
    installPrompt: "$",
  },
  {
    id: "workerd",
    label: "Workerd",
    headline:
      "supacsv is the fastest CSV parser and encoder for Cloudflare Workers—2.6× to 8.5× faster than the rest—up to 313\u00A0MB/s for parsing and 955\u00A0MB/s for encoding.",
    installCmd: "npm install supacsv",
    installPrompt: "$",
  },
  {
    id: "python",
    label: "Python",
    headline:
      "supacsv is the fastest CSV parser and encoder for Python—3.6× to 10.3× faster than the rest—up to 1,958\u00A0MB/s for parsing and 12,464\u00A0MB/s for encoding.",
    installCmd: "uv add supacsv",
    installPrompt: "$",
  },
  {
    id: "pyodide",
    label: "Pyodide",
    headline:
      "supacsv is the fastest CSV parser and encoder for Pyodide—3.4× to 8.5× faster than the rest—up to 318\u00A0MB/s for parsing and 735\u00A0MB/s for encoding.",
    installCmd: 'await micropip.install("supacsv")',
    installPrompt: ">>>",
  },
];

const VALID_TABS = new Set<TabId>(TABS.map((t) => t.id));
const SEQUENCE_GAP_MS = 480;

interface AppState {
  activeTab: TabId;
  presetId: PresetId;
  sizeMB: SizeMB;
  cast: boolean;
  dataset: LoadedDataset | null;
  generating: boolean;
  sequenceRunning: boolean;
  runningParserId: ParserId | null;
  runningIteration: { current: number; total: number } | null;
  loadError: string | null;
  results: Partial<Record<ParserId, ParseRunMetrics>>;
  errors: Partial<Record<ParserId, string>>;
  chromeRawExpanded: boolean;
  chromeRawLines: Array<string>;
  staticOpByTab: Partial<Record<StaticTargetId, string>>;
  staticDatasetByTab: Partial<Record<StaticTargetId, string>>;
}

const state: AppState = {
  activeTab: "chrome",
  presetId: "iot",
  sizeMB: 5,
  cast: true,
  dataset: null,
  generating: false,
  sequenceRunning: false,
  runningParserId: null,
  runningIteration: null,
  loadError: null,
  results: {},
  errors: {},
  chromeRawExpanded: false,
  chromeRawLines: [],
  staticOpByTab: {},
  staticDatasetByTab: {},
};

let stage: BouncingStage | null = null;
let datasetLoadToken = 0;
let activeRun: AbortController | null = null;
let dragDepth = 0;
let installCopyToken = 0;
let installCopyTimer: ReturnType<typeof setTimeout> | undefined;
let snippetCopyTimer: ReturnType<typeof setTimeout> | undefined;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return node as T;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveTabFromHash(): TabId {
  const hash = window.location.hash.replace(/^#/, "").toLowerCase() as TabId;
  return VALID_TABS.has(hash) ? hash : "chrome";
}

function mountTabs(): void {
  const nav = el<HTMLElement>("env-tabs");
  const indicator = el<HTMLElement>("env-tab-indicator");
  for (const tab of TABS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "env-tab";
    btn.role = "tab";
    btn.dataset.tab = tab.id;
    btn.setAttribute("aria-selected", "false");
    btn.innerHTML = `${tab.live ? '<span class="live-dot" aria-hidden="true"></span>' : ""}${tab.label}`;
    nav.appendChild(btn);
  }
  nav.prepend(indicator);
}

function syncTabSelection(instant: boolean): void {
  const nav = el<HTMLElement>("env-tabs");
  const indicator = el<HTMLElement>("env-tab-indicator");
  let activeBtn: HTMLButtonElement | null = null;

  for (const btn of nav.querySelectorAll<HTMLButtonElement>(".env-tab")) {
    const isActive = btn.dataset.tab === state.activeTab;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
    btn.tabIndex = isActive ? 0 : -1;
    if (isActive) {
      activeBtn = btn;
    }
  }

  if (activeBtn) {
    if (instant) {
      indicator.style.transitionDuration = "0ms";
    } else {
      indicator.style.transitionDuration = "";
    }
    indicator.style.width = `${activeBtn.offsetWidth}px`;
    indicator.style.height = `${activeBtn.offsetHeight}px`;
    indicator.style.transform = `translate(${activeBtn.offsetLeft}px, ${activeBtn.offsetTop}px)`;
    indicator.style.opacity = "1";
    activeBtn.scrollIntoView({ inline: "nearest", block: "nearest", behavior: instant ? "auto" : "smooth" });
    if (instant) {
      void indicator.offsetWidth;
      indicator.style.transitionDuration = "";
    }
  }

  const meta = TABS.find((t) => t.id === state.activeTab)!;
  el<HTMLElement>("hero-headline").textContent = meta.headline;
  el<HTMLElement>("install-prompt").textContent = meta.installPrompt;
  el<HTMLElement>("install-cmd").textContent = meta.installCmd;
  el<HTMLElement>("btn-how-it-works").hidden = state.activeTab !== "chrome";
}

function setActiveTab(tab: TabId, options: { updateHash?: boolean; instant?: boolean } = {}): void {
  const { updateHash = true, instant = false } = options;
  el<HTMLDialogElement>("how-modal").close();
  if (tab !== state.activeTab) {
    installCopyToken++;
    clearTimeout(installCopyTimer);
    el("btn-install-copy").classList.remove("is-copied");
  }
  if (tab !== "chrome") {
    activeRun?.abort();
    dragDepth = 0;
    el("drop-overlay").hidden = true;
  }
  state.activeTab = tab;
  if (updateHash && window.location.hash !== `#${tab}`) {
    history.replaceState(null, "", `#${tab}`);
  }
  syncTabSelection(instant);

  const chromePanel = el<HTMLElement>("panel-chrome");
  const benchPanel = el<HTMLElement>("panel-benchmarks");

  if (tab === "chrome") {
    chromePanel.hidden = false;
    benchPanel.hidden = true;
    stage?.start();
  } else {
    chromePanel.hidden = true;
    benchPanel.hidden = false;
    stage?.pause();
    renderStaticTab(tab);
  }
}

// ── Chrome live demo ─────────────────────────────────────────────────────────

function renderNumberedLines(lines: ReadonlyArray<string>): string {
  return `<div class="raw-lines">${lines
    .map(
      (line, idx) =>
        `<div class="raw-line"><span class="raw-ln" aria-hidden="true">${idx + 1}</span><span class="raw-code">${escapeHtml(line)}</span></div>`
    )
    .join("")}</div>`;
}

function downloadFile(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderChromeRawPreview(): void {
  const box = el<HTMLElement>("chrome-raw-preview");
  if (!state.chromeRawExpanded || state.chromeRawLines.length === 0 || !state.dataset) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.innerHTML = `<div class="raw-preview-head">
    <span class="snippet-label">Dataset preview: <code>${escapeHtml(state.dataset.name)}</code></span>
  </div>${renderNumberedLines(state.chromeRawLines)}`;
}

function renderChromeControls(): void {
  const goBtn = el<HTMLButtonElement>("btn-go");
  const modalRunBtn = el<HTMLButtonElement>("btn-how-run");
  const busy = state.generating;

  if (state.sequenceRunning) {
    goBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="2"/></svg><span>Stop</span>`;
    goBtn.classList.add("is-stop");
    goBtn.disabled = false;
    modalRunBtn.disabled = true;
  } else {
    goBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.75a.75.75 0 0 1 1.14-.64l8.25 5.25a.75.75 0 0 1 0 1.28l-8.25 5.25A.75.75 0 0 1 4.5 13.25V2.75Z"/></svg><span>Go</span>`;
    goBtn.classList.remove("is-stop");
    goBtn.disabled = busy || !state.dataset || state.runningParserId !== null;
    modalRunBtn.disabled = goBtn.disabled;
  }

  const presetGroup = el<HTMLElement>("preset-group");
  const isCustom = state.dataset?.isCustom ?? false;
  const disabledAttr = state.sequenceRunning || state.runningParserId !== null ? " disabled" : "";

  presetGroup.innerHTML =
    PRESETS.map((preset) => {
      const active = !isCustom && state.presetId === preset.id;
      return `<button type="button" class="pill-btn${active ? " is-active" : ""}" data-preset="${preset.id}" title="${escapeHtml(preset.tagline)}"${disabledAttr}>${preset.label}</button>`;
    }).join("") +
    `<button type="button" class="pill-btn pill-upload${isCustom ? " is-active" : ""}" id="btn-upload-trigger"${disabledAttr}>${
      isCustom && state.dataset ? escapeHtml(state.dataset.label) : "Drop a CSV"
    }</button>`;

  const sizeGroup = el<HTMLElement>("size-group");
  if (isCustom && state.dataset) {
    sizeGroup.innerHTML = `<span class="custom-file-badge">${formatBytes(state.dataset.sizeBytes)}</span><button type="button" class="clear-custom-btn" id="btn-clear-custom" aria-label="Return to preset datasets"${disabledAttr}>×</button>`;
  } else {
    sizeGroup.innerHTML = SIZE_OPTIONS.map((mb) => {
      const active = state.sizeMB === mb;
      return `<button type="button" class="seg-btn${active ? " is-active" : ""}" data-size="${mb}"${disabledAttr}>${mb}&nbsp;MB</button>`;
    }).join("");
  }

  const castInput = el<HTMLInputElement>("toggle-cast");
  castInput.checked = state.cast;
  castInput.disabled = state.sequenceRunning || state.runningParserId !== null;

  const metaLine = el<HTMLElement>("dataset-meta");
  const actionsEl = el<HTMLElement>("dataset-actions");
  if (state.generating || state.loadError) {
    metaLine.textContent = state.loadError ?? "Generating dataset";
    actionsEl.innerHTML = "";
  } else if (state.dataset) {
    metaLine.textContent = `${state.dataset.tagline}. Size: ${formatBytes(state.dataset.sizeBytes)}.`;

    const { name, isCustom } = state.dataset;
    const previewMeta = !isCustom && Object.hasOwn(DATASET_PREVIEWS, name) ? DATASET_PREVIEWS[name] : undefined;
    const githubLink = previewMeta
      ? `<a class="meta-link" href="${previewMeta.githubUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(previewMeta.githubLabel)}<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5h6v6"/><path d="M12.5 3.5 5 11"/></svg></a>`
      : "";
    actionsEl.innerHTML = `<button type="button" class="meta-link-btn" id="btn-toggle-raw" aria-expanded="${state.chromeRawExpanded}">${
      state.chromeRawExpanded ? "Hide preview" : "Preview CSV"
    }</button><button type="button" class="meta-link-btn" id="btn-download-chrome">Download CSV</button>${githubLink}`;
  }
  renderChromeRawPreview();
}

function renderRunSummary(): void {
  const banner = el<HTMLElement>("run-summary");
  const parsers = getActiveParsers(state.cast);
  const supa = state.results.supacsv;
  if (!supa || state.sequenceRunning || state.runningParserId !== null) {
    banner.hidden = true;
    return;
  }

  const others = parsers
    .filter((p) => !p.isSupacsv)
    .map((p) => state.results[p.id])
    .filter((r): r is ParseRunMetrics => Boolean(r));

  if (others.length < 2) {
    banner.hidden = true;
    return;
  }

  const ratios = others.map((o) => o.wallMs / supa.wallMs).sort((a, b) => a - b);
  const minR = ratios[0]!;
  const maxR = ratios[ratios.length - 1]!;
  const frameNote =
    supa.droppedFrames === 0
      ? "with 0 dropped frames"
      : `with a peak frame time of ${Math.round(supa.maxFrameDeltaMs)}\u00A0ms`;

  let speedText = ".";
  if (minR > 1.05) {
    speedText = `—${minR.toFixed(1)}× to ${maxR.toFixed(1)}× faster than the other parsers.`;
  } else if (maxR > 1.05) {
    speedText = `—${maxR.toFixed(1)}× faster than the slowest parser.`;
  }

  const runsCount = supa.samples.length;
  const avgNote = runsCount > 1 ? ` (avg of ${runsCount} runs)` : "";
  banner.textContent = `supacsv parsed ${supa.rowCount.toLocaleString()} rows in ${formatLatency(supa.wallMs)}${avgNote} ${frameNote}${speedText}`;
  banner.hidden = false;
}

function formatFrameBadge(metrics: ParseRunMetrics): string {
  const ms = metrics.maxFrameDeltaMs;
  if (ms <= 24) {
    return `<span class="frame-pill is-smooth">${ms.toFixed(1)}&nbsp;ms smooth</span>`;
  }
  if (ms <= 60) {
    return `<span class="frame-pill is-warn">${Math.round(ms)}&nbsp;ms hitch</span>`;
  }
  return `<span class="frame-pill is-freeze">${Math.round(ms)}&nbsp;ms freeze</span>`;
}

function renderChromeLanes(): void {
  const container = el<HTMLElement>("chrome-lanes");
  const parsers = getActiveParsers(state.cast);
  const sizeBytes = state.dataset?.sizeBytes ?? state.sizeMB * 1024 * 1024;
  const supaMetrics = state.results.supacsv;

  let maxWallMs = 0;
  for (const p of parsers) {
    const r = state.results[p.id];
    if (r && r.wallMs > maxWallMs) {
      maxWallMs = r.wallMs;
    }
  }

  const anyRunning = !state.dataset || state.sequenceRunning || state.runningParserId !== null || state.generating;

  container.innerHTML = parsers
    .map((spec) => {
      const metrics = state.results[spec.id];
      const err = state.errors[spec.id];
      const isRunning = state.runningParserId === spec.id;
      const barScale =
        metrics && maxWallMs > 0 ? Math.max(0.022, Math.min(1, metrics.wallMs / maxWallMs)) : 0;

      let ratioHtml = '<span class="metric-muted">—</span>';
      if (metrics && supaMetrics) {
        if (spec.isSupacsv) {
          ratioHtml = '<span class="ratio-pill is-winner">Baseline</span>';
        } else {
          const factor = metrics.wallMs / supaMetrics.wallMs;
          if (factor >= 1.05) {
            ratioHtml = `<span class="ratio-pill">${factor.toFixed(1)}× slower</span>`;
          } else if (factor <= 0.95) {
            ratioHtml = `<span class="ratio-pill">${(1 / factor).toFixed(1)}× faster</span>`;
          } else {
            ratioHtml = '<span class="ratio-pill">1.0×</span>';
          }
        }
      }

      const barFillClass = spec.isSupacsv
        ? "bar-fill is-supacsv"
        : metrics && metrics.maxFrameDeltaMs > 60
          ? "bar-fill is-frozen"
          : "bar-fill";

      let metricsRow: string;
      if (err) {
        metricsRow = `<div class="lane-error">${escapeHtml(err)}</div>`;
      } else if (isRunning) {
        const current = state.runningIteration?.current ?? 1;
        const total = state.runningIteration?.total ?? BENCHMARK_RUNS;
        const dots = Array.from({ length: total }, (_, idx) => {
          const step = idx + 1;
          const cls = step < current ? "run-dot is-done" : step === current ? "run-dot is-active" : "run-dot";
          return `<span class="${cls}"></span>`;
        }).join("");
        metricsRow = `<div class="lane-running"><span>Run ${current} of ${total}</span><span class="run-dots" aria-hidden="true">${dots}</span></div>`;
      } else if (metrics) {
        const sampleText = metrics.samples.map((s) => formatLatency(s.wallMs)).join(" · ");
        metricsRow = `
          <div class="lane-bar-track" aria-hidden="true">
            <div class="${barFillClass}" style="transform: scaleX(${barScale.toFixed(4)})"></div>
          </div>
          <div class="lane-metrics">
            <span class="metric-primary" title="Avg of ${metrics.samples.length} runs: ${sampleText}">${formatLatency(metrics.wallMs)}<span class="metric-avg-tag"> avg</span></span>
            <span class="metric-secondary">${formatThroughput(metrics.throughputMBs)}</span>
            <span class="metric-frame">${formatFrameBadge(metrics)}</span>
            <span class="metric-samples" title="Individual run times">${sampleText}</span>
            <span class="metric-ratio">${ratioHtml}</span>
          </div>`;
      } else {
        metricsRow = `
          <div class="lane-bar-track is-empty" aria-hidden="true"></div>
          <div class="lane-metrics is-idle">
            <span class="metric-muted">Ready</span>
          </div>`;
      }

      return `<div class="lane${spec.isSupacsv ? " is-supacsv" : ""}${isRunning ? " is-running" : ""}" data-parser="${spec.id}">
        <div class="lane-head">
          <div class="lane-identity">
            <span class="lane-name">${escapeHtml(spec.name)}</span>
            <span class="lane-engine">${escapeHtml(spec.engineLabel(sizeBytes))}</span>
          </div>
          <button type="button" class="lane-run-btn" data-run-parser="${spec.id}"${anyRunning ? " disabled" : ""}>Run</button>
        </div>
        ${metricsRow}
      </div>`;
    })
    .join("");

  renderRunSummary();
}

function selectPreset(presetId: PresetId, sizeMB: SizeMB): Promise<void> {
  state.presetId = presetId;
  state.sizeMB = sizeMB;
  return selectDataset(() => generatePresetDataset(presetId, sizeMB));
}

async function selectCustomFile(file: File): Promise<void> {
  if (!activeRun) {
    await selectDataset(() => loadCustomDataset(file));
  }
}

async function selectDataset(load: () => Promise<LoadedDataset>): Promise<void> {
  const token = ++datasetLoadToken;
  activeRun?.abort();
  state.generating = true;
  state.loadError = null;
  state.dataset = null;
  state.chromeRawLines = [];
  state.results = {};
  state.errors = {};
  stage?.clearTimeline();
  renderChromeControls();
  renderChromeLanes();

  try {
    const dataset = await load();
    if (token !== datasetLoadToken) {
      return;
    }
    const headText = await dataset.file.slice(0, 16384).text();
    if (token !== datasetLoadToken) {
      return;
    }
    state.chromeRawLines = headText.replace(/^\uFEFF/, "").split(/\r?\n/).slice(0, 5);
    state.dataset = dataset;
  } catch {
    if (token === datasetLoadToken) {
      state.loadError = "Couldn’t load the dataset. Try again or choose another file.";
    }
  } finally {
    if (token === datasetLoadToken) {
      state.generating = false;
      renderChromeControls();
      renderChromeLanes();
    }
  }
}

async function runSequence(single?: ParserSpec): Promise<void> {
  const { dataset, cast } = state;
  if (activeRun || state.activeTab !== "chrome" || state.generating || !dataset || !stage) {
    return;
  }

  const token = datasetLoadToken;
  const controller = new AbortController();
  const shouldAbort = () =>
    controller.signal.aborted || token !== datasetLoadToken || dataset !== state.dataset || cast !== state.cast;
  const parsers = single ? [single] : getActiveParsers(cast);
  activeRun = controller;
  state.sequenceRunning = !single;
  try {
    if (!single) {
      state.results = {};
      state.errors = {};
      stage.clearTimeline();
    }
    for (const spec of parsers) {
      if (shouldAbort()) {
        break;
      }
      state.runningParserId = spec.id;
      state.runningIteration = { current: 1, total: BENCHMARK_RUNS };
      delete state.errors[spec.id];
      delete state.results[spec.id];
      renderChromeControls();
      renderChromeLanes();

      try {
        const metrics = await runParserBenchmark(spec, dataset, cast, stage, {
          signal: controller.signal,
          shouldAbort,
          onProgress: (current, total) => {
            state.runningIteration = { current, total };
            renderChromeLanes();
          },
        });
        if (metrics && !shouldAbort()) {
          state.results[spec.id] = metrics;
        }
      } catch (err) {
        if (!shouldAbort()) {
          state.errors[spec.id] = err instanceof Error ? err.message : String(err);
        }
      }

      if (shouldAbort() || spec === parsers.at(-1)) {
        break;
      }
      state.runningParserId = null;
      state.runningIteration = null;
      renderChromeLanes();
      await sleep(SEQUENCE_GAP_MS);
    }
  } finally {
    activeRun = null;
    state.sequenceRunning = false;
    state.runningParserId = null;
    state.runningIteration = null;
    renderChromeControls();
    renderChromeLanes();
  }
}

// ── Published benchmark tabs (Node, Bun, Workerd, Python, Pyodide) ───────────

function renderStaticTab(tabId: StaticTargetId): void {
  const root = el<HTMLElement>("panel-benchmarks");
  const target = getTargetBenchmarks(tabId);
  if (!target || target.operations.length === 0) {
    root.innerHTML = '<div class="bench-loading">No benchmark rows are available for this runtime.</div>';
    return;
  }

  const selectedOpId =
    state.staticOpByTab[tabId] && target.operations.some((o) => o.id === state.staticOpByTab[tabId])
      ? state.staticOpByTab[tabId]!
      : target.operations[0]!.id;
  state.staticOpByTab[tabId] = selectedOpId;

  const op = target.operations.find((o) => o.id === selectedOpId)!;
  const datasetNames = sortDatasetNames(Object.keys(op.datasets));
  const selectedDataset =
    state.staticDatasetByTab[tabId] && op.datasets[state.staticDatasetByTab[tabId]!]
      ? state.staticDatasetByTab[tabId]!
      : datasetNames[0]!;
  state.staticDatasetByTab[tabId] = selectedDataset;

  const bucket = op.datasets[selectedDataset]!;
  const entries = bucket.entries;
  const maxMBs = Math.max(...entries.map((e) => e.mbPerSec), 1);
  const supa = entries.find((e) => isSupacsvEntry(e.library));

  const opPills = target.operations
    .map(
      (item) =>
        `<button type="button" class="pill-btn${item.id === selectedOpId ? " is-active" : ""}" data-static-op="${item.id}">${escapeHtml(item.label)}</button>`
    )
    .join("");

  const datasetPills = datasetNames
    .map(
      (name) =>
        `<button type="button" class="seg-btn${name === selectedDataset ? " is-active" : ""}" data-static-dataset="${escapeHtml(name)}">${escapeHtml(formatDatasetLabel(name))}</button>`
    )
    .join("");

  const rowsHtml = entries
    .map((entry) => {
      const isSupa = isSupacsvEntry(entry.library);
      const barScale = Math.max(0.025, Math.min(1, entry.mbPerSec / maxMBs));
      let ratioHtml = '<span class="ratio-pill is-winner">Fastest</span>';
      if (!isSupa && supa) {
        const factor = supa.mbPerSec / entry.mbPerSec;
        ratioHtml =
          factor >= 1.05
            ? `<span class="ratio-pill">${factor.toFixed(1)}× slower</span>`
            : factor <= 0.95
              ? `<span class="ratio-pill">${(1 / factor).toFixed(1)}× faster</span>`
              : '<span class="ratio-pill">1.0×</span>';
      }
      const rssText = entry.rssMB !== null ? `${entry.rssMB.toFixed(1)}\u00A0MB` : "—";

      return `<div class="bench-row${isSupa ? " is-supacsv" : ""}">
        <div class="bench-row-top">
          <span class="lane-name">${escapeHtml(entry.library)}</span>
          <div class="bench-metrics">
            <span class="metric-primary">${formatThroughput(entry.mbPerSec)}</span>
            <span class="metric-secondary">${formatLatency(entry.medianMs)}</span>
            <span class="metric-rss" title="Peak RSS delta"><span class="mobile-only-label">Peak RSS delta: </span>${rssText}</span>
            <span class="metric-ratio">${ratioHtml}</span>
          </div>
        </div>
        <div class="lane-bar-track" aria-hidden="true">
          <div class="bar-fill${isSupa ? " is-supacsv" : ""}" style="transform: scaleX(${barScale.toFixed(4)})"></div>
        </div>
      </div>`;
    })
    .join("");

  const snippet = getSnippetForOperation(tabId, selectedOpId, selectedDataset);
  const previewMeta = DATASET_PREVIEWS[selectedDataset];
  const extSvg =
    '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5h6v6"/><path d="M12.5 3.5 5 11"/></svg>';

  let datasetPreviewHtml = "";
  if (previewMeta) {
    const downloadAction = previewMeta.downloadUrl
      ? `<a class="snippet-action-link" href="${previewMeta.downloadUrl}" target="_blank" rel="noopener noreferrer" download>${previewMeta.downloadLabel ?? "Download CSV"}</a>`
      : previewMeta.presetId
        ? `<button type="button" class="snippet-copy-btn" data-download-preset="${previewMeta.presetId}">Download 1&nbsp;MB CSV</button>`
        : `<button type="button" class="snippet-copy-btn" data-download-sample="${escapeHtml(selectedDataset)}">Download 5-line sample</button>`;

    datasetPreviewHtml = `
      <div class="card raw-preview-card">
        <div class="snippet-head">
          <span class="snippet-label">Dataset preview: <code>${escapeHtml(selectedDataset)}</code></span>
          <div class="preview-head-actions">
            ${downloadAction}
            <a class="snippet-action-link" href="${previewMeta.githubUrl}" target="_blank" rel="noopener noreferrer">
              <span>${escapeHtml(previewMeta.githubLabel)}</span>
              ${extSvg}
            </a>
          </div>
        </div>
        ${renderNumberedLines(previewMeta.lines)}
      </div>`;
  }

  root.innerHTML = `
    <div class="bench-filters">
      <div class="filter-row">
        <span class="filter-label">Operation</span>
        <div class="pill-group">${opPills}</div>
      </div>
      <div class="filter-row">
        <span class="filter-label">Dataset (${formatSizeMB(bucket.sizeBytes)})</span>
        <div class="seg-group seg-wrap">${datasetPills}</div>
      </div>
    </div>

    <div class="card bench-list-card">
      <div class="bench-list-head">
        <span>Library</span>
        <div class="bench-metrics-head">
          <span>Throughput</span>
          <span>Median</span>
          <span>Peak RSS delta</span>
          <span>Relative</span>
        </div>
      </div>
      <div class="bench-rows">${rowsHtml}</div>
      <div class="bench-footnote">
        <span>${escapeHtml(target.runtime)} · ${escapeHtml(target.engine)}</span>
        <a class="meta-link" href="${target.csvUrl}" target="_blank" rel="noopener noreferrer">
          <span>View raw benchmark CSV</span>
          ${extSvg}
        </a>
      </div>
    </div>

    ${datasetPreviewHtml}

    <div class="card snippet-card">
      <div class="snippet-head">
        <span class="snippet-label">Example code</span>
        <button type="button" class="snippet-copy-btn" data-copy-snippet="${escapeHtml(snippet)}" aria-label="Copy example code">
          <span class="copy-icon-stack" aria-hidden="true">
            <svg class="icon-copy" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5H3.75A1.25 1.25 0 0 0 2.5 3.75v5.5A1.25 1.25 0 0 0 3.75 10.5H5.5"/></svg>
            <svg class="icon-check" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.25 8.5 6.5 11.75 12.75 4.75"/></svg>
          </span>
          <span class="snippet-copy-text">Copy</span>
        </button>
      </div>
      <pre class="snippet-pre"><code>${escapeHtml(snippet)}</code></pre>
    </div>
  `;
}

// ── Event wiring & bootstrap ─────────────────────────────────────────────────

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function wireEvents(): void {
  const tabsEl = el<HTMLElement>("env-tabs");
  tabsEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-tab]");
    if (!btn) {
      return;
    }
    setActiveTab(btn.dataset.tab as TabId);
  });

  // Keyboard tab navigation switches instantaneously with zero transition lag.
  tabsEl.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    e.preventDefault();
    const currentIndex = TABS.findIndex((t) => t.id === state.activeTab);
    let nextIndex = currentIndex;
    if (e.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % TABS.length;
    } else if (e.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = TABS.length - 1;
    }
    const nextTab = TABS[nextIndex]!.id;
    setActiveTab(nextTab, { instant: true });
    tabsEl.querySelector<HTMLButtonElement>(`[data-tab="${nextTab}"]`)?.focus();
  });

  window.addEventListener("resize", () => syncTabSelection(true));

  window.addEventListener("hashchange", () => {
    setActiveTab(resolveTabFromHash(), { updateHash: false });
  });

  el<HTMLButtonElement>("btn-install-copy").addEventListener("click", async () => {
    const btn = el<HTMLButtonElement>("btn-install-copy");
    const cmd = el<HTMLElement>("install-cmd").textContent ?? "npm install supacsv";
    const token = ++installCopyToken;
    if ((await copyText(cmd)) && token === installCopyToken) {
      btn.classList.add("is-copied");
      clearTimeout(installCopyTimer);
      installCopyTimer = setTimeout(() => btn.classList.remove("is-copied"), 1800);
    }
  });

  el<HTMLButtonElement>("btn-go").addEventListener("click", () => {
    if (state.sequenceRunning) {
      activeRun?.abort();
    } else {
      void runSequence();
    }
  });

  const howModal = el<HTMLDialogElement>("how-modal");
  el<HTMLButtonElement>("btn-how-it-works").addEventListener("click", () => {
    if (!howModal.open) {
      howModal.showModal();
    }
  });
  el<HTMLButtonElement>("btn-how-close").addEventListener("click", () => howModal.close());
  el<HTMLButtonElement>("btn-how-dismiss").addEventListener("click", () => howModal.close());
  el<HTMLButtonElement>("btn-how-run").addEventListener("click", () => {
    howModal.close();
    if (state.activeTab === "chrome") {
      void runSequence();
    }
  });
  howModal.addEventListener("click", (e) => {
    if (e.target === howModal) {
      howModal.close();
    }
  });

  el<HTMLElement>("preset-group").addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("#btn-upload-trigger")) {
      el<HTMLInputElement>("file-input").click();
      return;
    }
    const btn = target.closest<HTMLButtonElement>("[data-preset]");
    if (btn && !btn.disabled) {
      void selectPreset(btn.dataset.preset as PresetId, state.sizeMB);
    }
  });

  el<HTMLElement>("size-group").addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("#btn-clear-custom")) {
      void selectPreset(state.presetId, state.sizeMB);
      return;
    }
    const btn = target.closest<HTMLButtonElement>("[data-size]");
    if (btn && !btn.disabled) {
      void selectPreset(state.presetId, Number(btn.dataset.size) as SizeMB);
    }
  });

  el<HTMLInputElement>("toggle-cast").addEventListener("change", (e) => {
    state.cast = (e.target as HTMLInputElement).checked;
    state.results = {};
    state.errors = {};
    stage?.clearTimeline();
    renderChromeControls();
    renderChromeLanes();
  });

  el<HTMLInputElement>("file-input").addEventListener("change", (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) {
      void selectCustomFile(file);
    }
    (e.target as HTMLInputElement).value = "";
  });

  el<HTMLElement>("chrome-lanes").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-run-parser]");
    if (!btn || btn.disabled) {
      return;
    }
    const spec = getActiveParsers(state.cast).find((p) => p.id === btn.dataset.runParser);
    if (spec) {
      void runSequence(spec);
    }
  });

  el<HTMLElement>("dataset-actions").addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("#btn-toggle-raw")) {
      state.chromeRawExpanded = !state.chromeRawExpanded;
      renderChromeControls();
      return;
    }
    if (target.closest("#btn-download-chrome") && state.dataset) {
      downloadFile(state.dataset.file);
    }
  });

  el<HTMLElement>("panel-benchmarks").addEventListener("click", async (e) => {
    if (state.activeTab === "chrome") {
      return;
    }
    const target = e.target as HTMLElement;
    const dlPreset = target.closest<HTMLButtonElement>("[data-download-preset]");
    if (dlPreset) {
      const ds = await generatePresetDataset(dlPreset.dataset.downloadPreset as PresetId, 1);
      downloadFile(ds.file);
      return;
    }
    const dlSample = target.closest<HTMLButtonElement>("[data-download-sample]");
    if (dlSample) {
      const name = dlSample.dataset.downloadSample ?? "sample.csv";
      const meta = DATASET_PREVIEWS[name];
      if (meta) {
        const mime = name.endsWith(".tsv") ? "text/tab-separated-values" : "text/csv";
        downloadFile(new File([meta.lines.join("\n") + "\n"], name, { type: mime }));
      }
      return;
    }
    const copyBtn = target.closest<HTMLButtonElement>("[data-copy-snippet]");
    if (copyBtn) {
      const code = copyBtn.dataset.copySnippet ?? "";
      if (await copyText(code)) {
        copyBtn.classList.add("is-copied");
        const label = copyBtn.querySelector<HTMLElement>(".snippet-copy-text");
        if (label) {
          label.textContent = "Copied";
        }
        clearTimeout(snippetCopyTimer);
        snippetCopyTimer = setTimeout(() => {
          copyBtn.classList.remove("is-copied");
          if (label) {
            label.textContent = "Copy";
          }
        }, 1800);
      }
      return;
    }

    const opBtn = target.closest<HTMLButtonElement>("[data-static-op]");
    if (opBtn) {
      state.staticOpByTab[state.activeTab] = opBtn.dataset.staticOp!;
      renderStaticTab(state.activeTab);
      return;
    }
    const dsBtn = target.closest<HTMLButtonElement>("[data-static-dataset]");
    if (dsBtn) {
      state.staticDatasetByTab[state.activeTab] = dsBtn.dataset.staticDataset!;
      renderStaticTab(state.activeTab);
    }
  });

  const dropOverlay = el<HTMLElement>("drop-overlay");

  window.addEventListener("dragenter", (e) => {
    if (state.activeTab !== "chrome") {
      return;
    }
    e.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
  });

  window.addEventListener("dragover", (e) => {
    if (state.activeTab !== "chrome") {
      return;
    }
    e.preventDefault();
  });

  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropOverlay.hidden = true;
    }
  });

  window.addEventListener("drop", (e) => {
    if (state.activeTab !== "chrome") {
      return;
    }
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      void selectCustomFile(file);
    }
  });
}

function initStage(): void {
  const canvas = el<HTMLCanvasElement>("stage-canvas");
  const statusEl = el<HTMLElement>("hud-status");
  const dotEl = el<HTMLElement>("hud-dot");
  const fpsEl = el<HTMLElement>("hud-fps");
  const frameEl = el<HTMLElement>("hud-frame");

  stage = new BouncingStage(canvas, (hud) => {
    statusEl.textContent = hud.status;
    fpsEl.textContent = `${hud.fps}\u00A0fps`;
    frameEl.textContent = `${hud.lastFrameMs.toFixed(1)}\u00A0ms`;
    dotEl.className = `hud-dot ${hud.stalled ? "is-freeze" : hud.running ? "is-active" : "is-smooth"}`;
  });
}

async function boot(): Promise<void> {
  mountTabs();
  initStage();
  wireEvents();

  const initialTab = resolveTabFromHash();
  setActiveTab(initialTab, { updateHash: false, instant: true });
  await selectPreset("iot", 5);
}

void boot();
