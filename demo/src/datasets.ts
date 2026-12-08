import { detectDelimiter } from "../../ts/dist/browser.mjs";

export type PresetId = "iot" | "crm" | "wide";
export type SizeMB = 1 | 5 | 12;

export interface PresetMeta {
  id: PresetId;
  label: string;
  tagline: string;
  avgBytesPerRow: number;
}

export interface LoadedDataset {
  key: string;
  name: string;
  label: string;
  tagline: string;
  file: File;
  sizeBytes: number;
  delimiter: string;
  isCustom: boolean;
}

export const PRESETS: ReadonlyArray<PresetMeta> = [
  {
    id: "iot",
    label: "IoT numeric",
    tagline: "16 numeric and scientific sensor columns",
    avgBytesPerRow: 97,
  },
  {
    id: "crm",
    label: "CRM multiline",
    tagline: "CRLF line endings, UTF-8 BOM, multiline quotes, and escaped JSON",
    avgBytesPerRow: 626,
  },
  {
    id: "wide",
    label: "Wide 120-column",
    tagline: "120 mixed telemetry columns per row",
    avgBytesPerRow: 933,
  },
];

export const SIZE_OPTIONS: ReadonlyArray<SizeMB> = [1, 5, 12];

type Random = (limit: number) => number;

function seededRandom(seed: number): Random {
  let state = seed;
  return (limit) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return Math.floor(((state >>> 0) / 0x100000000) * limit);
  };
}

function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function pick<T>(values: readonly T[], random: Random): T {
  return values[random(values.length)]!;
}

function timestamp(index: number): string {
  return new Date(Date.UTC(2025, 0, 1) + index * 1000).toISOString();
}

const sites = ["Boston", "Portland", "Austin", "Madison", "Seattle"];
const companies = ["Boreal Tools", "Pacific Cold Storage", "Foundry Supply", "Cedar Transit"];
const contacts = ["Evan Ortiz", "Amelia Park", "Noor Ali", "Ruben Costa", "Mira Jain"];
const topics = ["delivery address", "renewal terms", "installation schedule", "freight estimate"];
const metrics = ["temperature", "drift", "online", "spare", "sampled_at", "state", "pressure", "load"];

interface GeneratorSpec {
  filename: string;
  seed: number;
  newline: string;
  bom?: boolean;
  header: Array<string>;
  row: (index: number, random: Random) => Array<string | number | boolean>;
}

const GENERATORS: Record<PresetId, GeneratorSpec> = {
  iot: {
    filename: "iot-numeric-dense.csv",
    seed: 0x501d,
    newline: "\n",
    header: [
      "sequence", "sensor", "axis_x", "axis_y", "axis_z", "temperature", "humidity", "pressure",
      "voltage", "current", "counter", "gain", "residual", "channel", "flags", "samples",
    ],
    row(i, random) {
      return [
        i,
        1 + random(800),
        ((random(200000000) - 100000000) / 1e8).toFixed(8),
        ((random(200000000) - 100000000) / 1e8).toFixed(8),
        ((random(200000000) - 100000000) / 1e8).toFixed(8),
        ((random(17000) - 5000) / 100).toFixed(2),
        (random(1000) / 10).toFixed(1),
        (900 + random(2000) / 10).toFixed(1),
        (random(500) / 100).toFixed(2),
        ((random(1000) - 500) / 100).toFixed(2),
        random(10000),
        1 + random(8),
        `${(random(200) - 100) / 10}e-7`,
        random(32),
        random(16),
        1 + random(256),
      ];
    },
  },
  crm: {
    filename: "crm-multiline-crlf.csv",
    seed: 0x42c1,
    newline: "\r\n",
    bom: true,
    header: [
      "contact_id", "company", "contact", "email", "owner", "stage", "updated_at", "address",
      "notes", "activity_json", "follow_up", "segment", "licensed_seats", "contract_reference",
    ],
    row(i, random) {
      const city = pick(sites, random);
      const contact = pick(contacts, random);
      const topic = pick(topics, random);
      const company = pick(companies, random);
      const address = `${100 + random(8900)} Harbor Ave, Suite ${1 + random(400)}\r\nReceiving Desk\r\n${city}, US`;
      const notes = `Spoke with ${contact} about the ${topic}.\r\nCustomer said, "Please confirm the revised paperwork before the next delivery."\r\nThe purchasing team needs a PDF, a signed copy, and a separate invoice for ${city}.`;
      return [
        `C-${i}`,
        quote(company),
        quote(contact),
        `purchasing${i}@example.com`,
        pick(contacts, random),
        pick(["active", "negotiation", "renewal"], random),
        timestamp(i),
        quote(address),
        quote(notes),
        quote(JSON.stringify({
          channel: "phone",
          ticket: `CRM-${i}`,
          labels: ["account review", topic],
          office: city,
        })),
        quote(`Email ${contact}, then confirm the "${topic}" with fulfillment.`),
        pick(["enterprise", "mid-market", "regional"], random),
        1 + random(900),
        `FY25-${city.slice(0, 3).toUpperCase()}-${i}`,
      ];
    },
  },
  wide: {
    filename: "telemetry-wide-120cols.csv",
    seed: 0xc01d,
    newline: "\n",
    header: Array.from({ length: 15 }, (_, idx) =>
      metrics.map((metric) => `rack${String(idx + 1).padStart(2, "0")}_${metric}`)
    ).flat(),
    row(i, random) {
      const row: Array<string | boolean> = [];
      const sampledAt = timestamp(i);
      for (let rack = 0; rack < 15; rack++) {
        row.push(
          ((random(140000) - 30000) / 1000).toFixed(3),
          `${(random(999) / 100).toFixed(2)}e-7`,
          random(16) !== 0,
          random(10) === 0 ? "null" : "",
          sampledAt,
          pick(["OK", "IDLE", "WARN", "SYNC"], random),
          (random(14000) / 10).toFixed(1),
          (random(1000) / 10).toFixed(1)
        );
      }
      return row;
    },
  },
};

const datasetCache = new Map<string, LoadedDataset>();

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function generatePresetDataset(
  presetId: PresetId,
  sizeMB: SizeMB
): Promise<LoadedDataset> {
  const key = `${presetId}:${sizeMB}`;
  const cached = datasetCache.get(key);
  if (cached) {
    return cached;
  }

  const meta = PRESETS.find((p) => p.id === presetId)!;
  const spec = GENERATORS[presetId];
  const targetBytes = Math.round(sizeMB * 1024 * 1024);
  const estimatedRows = Math.max(100, Math.round(targetBytes / meta.avgBytesPerRow));

  const random = seededRandom(spec.seed);
  const chunks: Array<string> = [];
  let buf = (spec.bom ? "\uFEFF" : "") + spec.header.join(",") + spec.newline;
  let approxBytes = buf.length;
  let frameStart = performance.now();

  for (let i = 0; i < estimatedRows; i++) {
    const line = spec.row(i, random).join(",") + spec.newline;
    buf += line;
    approxBytes += line.length;

    if ((i + 1) % 256 === 0) {
      chunks.push(buf);
      buf = "";
      if (approxBytes >= targetBytes) {
        break;
      }
      if (performance.now() - frameStart >= 6) {
        await yieldTurn();
        frameStart = performance.now();
      }
    }
  }
  if (buf.length > 0) {
    chunks.push(buf);
  }

  const file = new File(chunks, spec.filename, { type: "text/csv;charset=utf-8" });
  const dataset: LoadedDataset = {
    key,
    name: spec.filename,
    label: meta.label,
    tagline: meta.tagline,
    file,
    sizeBytes: file.size,
    delimiter: ",",
    isCustom: false,
  };
  datasetCache.set(key, dataset);
  return dataset;
}

export async function loadCustomDataset(file: File): Promise<LoadedDataset> {
  const head = await file.slice(0, Math.min(file.size, 65536)).text();
  let delimiter = ",";
  try {
    delimiter = detectDelimiter(head) || ",";
  } catch {
    delimiter = file.name.toLowerCase().endsWith(".tsv") ? "\t" : ",";
  }

  const delimLabel = delimiter === "\t" ? "tab-delimited TSV" : `delimiter "${delimiter}"`;
  return {
    key: `custom:${file.name}:${file.size}:${file.lastModified}`,
    name: file.name,
    label: file.name,
    tagline: `Custom file using ${delimLabel}`,
    file,
    sizeBytes: file.size,
    delimiter,
    isCustom: true,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)}\u00A0MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(0)}\u00A0KB`;
  }
  return `${bytes}\u00A0B`;
}
