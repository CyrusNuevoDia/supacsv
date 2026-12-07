import { mkdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { parse } from "../ts/src/index";

interface DatasetSpec {
  name: string;
  urls: string[];
  description: string;
  generateTSV?: boolean;
  scaledMultipliers?: Array<{ name: string; multiplier: number }>;
}

const DATASETS: DatasetSpec[] = [
  {
    name: "iris.csv",
    urls: ["https://raw.githubusercontent.com/mwaskom/seaborn-data/master/iris.csv"],
    description: "Small (~3.9 KB, 150 rows, 5 cols)",
    generateTSV: true,
  },
  {
    name: "titanic.csv",
    urls: ["https://raw.githubusercontent.com/datasciencedojo/datasets/master/titanic.csv"],
    description: "Small messy (~59 KB, 891 rows, 12 cols, quoted names & empties)",
    generateTSV: true,
  },
  {
    name: "diamonds.csv",
    urls: ["https://raw.githubusercontent.com/mwaskom/seaborn-data/master/diamonds.csv"],
    description: "Medium (~2.7 MB, 53.9k rows, 10 cols)",
    generateTSV: true,
  },
  {
    name: "airports.csv",
    urls: [
      "https://davidmegginson.github.io/ourairports-data/airports.csv",
      "https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv",
    ],
    description: "Large messy (~12.5 MB, ~86k rows, 18 cols, Unicode/URLs/quotes)",
  },
  {
    name: "customers-100000.csv",
    urls: [
      "https://raw.githubusercontent.com/gakudo-ai/open-datasets/refs/heads/main/customers-100000.csv",
    ],
    description: "Big uDSV benchmark (~16.9 MB, 100k rows, 12 cols)",
    generateTSV: true,
    scaledMultipliers: [
      { name: "customers-1000000.csv", multiplier: 10 },
      { name: "customers-10000000.csv", multiplier: 100 },
    ],
  },
];

const DATASETS_DIR = import.meta.dir;

function encodeMinimalTSVCell(cell: string): string {
  if (
    cell.includes("\t") ||
    cell.includes('"') ||
    cell.includes("\n") ||
    cell.includes("\r")
  ) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

async function writeTSVCounterpart(csvPath: string): Promise<void> {
  const tsvName = path.basename(csvPath, ".csv") + ".tsv";
  const tsvPath = path.join(path.dirname(csvPath), tsvName);
  const tsvFile = Bun.file(tsvPath);
  if ((await tsvFile.exists()) && tsvFile.size > 0) {
    console.log(`cached  ${tsvName.padEnd(22)} ${(tsvFile.size / 1024).toFixed(1).padStart(9)} KB  (TSV)`);
    return;
  }

  const csvText = await Bun.file(csvPath).text();
  const rows = parse(csvText, { delimiter: ",", header: false, cast: false }) as string[][];
  const lines = new Array<string>(rows.length);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    let line = encodeMinimalTSVCell(row[0] ?? "");
    for (let c = 1; c < row.length; c++) {
      line += "\t" + encodeMinimalTSVCell(row[c] ?? "");
    }
    lines[r] = line;
  }
  const tsvText = lines.join("\n") + "\n";
  const bytes = await Bun.write(tsvPath, tsvText);
  console.log(`created ${tsvName.padEnd(22)} ${(bytes / 1024).toFixed(1).padStart(9)} KB  (${rows.length} lines, TSV)`);
}

async function writeScaledCSV(sourcePath: string, outName: string, multiplier: number): Promise<void> {
  const outPath = path.join(path.dirname(sourcePath), outName);
  const srcBytes = await Bun.file(sourcePath).bytes();
  const nlPos = srcBytes.indexOf(10);
  if (nlPos === -1) throw new Error(`Missing newline in ${sourcePath}`);

  const header = srcBytes.subarray(0, nlPos + 1);
  let body: Uint8Array = srcBytes.subarray(nlPos + 1);
  const needsTrailingNL = body[body.length - 1] !== 10;
  if (needsTrailingNL) {
    const nl = header[nlPos - 1] === 13 ? new Uint8Array([13, 10]) : new Uint8Array([10]);
    const joined = new Uint8Array(body.length + nl.length);
    joined.set(body);
    joined.set(nl, body.length);
    body = joined;
  }

  const expectedBytes = header.length + body.length * multiplier;
  const outFile = Bun.file(outPath);
  if ((await outFile.exists()) && outFile.size === expectedBytes) {
    console.log(`cached  ${outName.padEnd(22)} ${(expectedBytes / 1048576).toFixed(1).padStart(9)} MB  (${multiplier}x)`);
    return;
  }

  const writer = outFile.writer();
  writer.write(header);
  for (let i = 0; i < multiplier; i++) {
    writer.write(body);
  }
  await writer.end();
  console.log(`created ${outName.padEnd(22)} ${(expectedBytes / 1048576).toFixed(1).padStart(9)} MB  (${multiplier}x scaled CSV)`);
}

async function fetchDataset(spec: DatasetSpec): Promise<void> {
  const outPath = path.join(DATASETS_DIR, spec.name);
  const outFile = Bun.file(outPath);
  if ((await outFile.exists()) && outFile.size > 0) {
    console.log(`cached  ${spec.name.padEnd(22)} ${(outFile.size / 1024).toFixed(1).padStart(9)} KB  (${spec.description})`);
  } else {
    let lastErr: unknown;
    let fetched = false;
    for (const url of spec.urls) {
      try {
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const text = await res.text();
        if (text.length === 0 || text.trimStart().startsWith("<!DOCTYPE") || text.trimStart().startsWith("<html")) {
          throw new Error("Response looks like HTML instead of CSV");
        }
        const bytes = await Bun.write(outPath, text);
        const lines = text.split(/\r?\n/).filter((l) => l.length > 0).length;
        console.log(
          `fetched ${spec.name.padEnd(22)} ${(bytes / 1024).toFixed(1).padStart(9)} KB  ~${lines} lines  (${spec.description})`
        );
        fetched = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!fetched) {
      throw new Error(`Failed to fetch ${spec.name}: ${String(lastErr)}`);
    }
  }

  if (spec.generateTSV) {
    await writeTSVCounterpart(outPath);
  }
  if (spec.scaledMultipliers) {
    for (const scaled of spec.scaledMultipliers) {
      await writeScaledCSV(outPath, scaled.name, scaled.multiplier);
    }
  }
}

// ── Deterministic challenging datasets ───────────────────────────────────────

type Random = (limit: number) => number;

interface ChallengingDataset {
  name: string;
  rows: number;
  header: string[];
  row: (index: number, random: Random) => (string | number | boolean)[];
  seed: number;
  sha256: string;
  delimiter?: string;
  newline?: string;
  bom?: boolean;
}

// Each fixture owns its seed, so regenerating one never changes another.
function seededRandom(seed: number): Random {
  let state = seed;
  return (limit) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return Math.floor(((state >>> 0) / 0x100000000) * limit);
  };
}

// Rows supply CSV lexemes to preserve distinctions such as "false" versus false.
function quote(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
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

const crm: ChallengingDataset = {
  name: "crm-multiline-crlf", seed: 0x42c1, rows: 25_000, bom: true, newline: "\r\n", sha256: "604a1496b0d6524a3e8d55ff7f3d1ac9cde7a6bb1428742b60a21168b0abe889",
  header: ["contact_id", "company", "contact", "email", "owner", "stage", "updated_at", "address",
    "notes", "activity_json", "follow_up", "segment", "licensed_seats", "contract_reference"],
  row(i, random) {
    const city = pick(sites, random);
    const contact = pick(contacts, random);
    const topic = pick(topics, random);
    const company = pick(companies, random);
    const address = `${100 + random(8900)} Harbor Ave, Suite ${1 + random(400)}\r\nReceiving Desk\r\n${city}, US`;
    const notes = `Spoke with ${contact} about the ${topic}.\r\nCustomer said, "Please confirm the revised paperwork before the next delivery."\r\nThe purchasing team needs a PDF, a signed copy, and a separate invoice for ${city}.`;
    return [`C-${i}`, quote(company), quote(contact), `purchasing${i}@customer.example`,
      pick(contacts, random), pick(["active", "negotiation", "renewal"], random), timestamp(i),
      quote(address), quote(notes), quote(JSON.stringify({ channel: "phone", ticket: `CRM-${i}`,
        labels: ["account review", topic], office: city })),
      quote(`Email ${contact}, then confirm the "${topic}" with fulfillment.`),
      pick(["enterprise", "mid-market", "regional"], random), 1 + random(900),
      `FY25-${city.slice(0, 3).toUpperCase()}-${i}`];
  },
};

const metrics = ["temperature", "drift", "online", "spare", "sampled_at", "state", "pressure", "load"];
const telemetry: ChallengingDataset = {
  name: "telemetry-wide-120cols", seed: 0xc01d, rows: 20_000, sha256: "212db5d6867af62cf7850056346537515a36d21c3c0f7829dfc181f486b098bc",
  header: Array.from({ length: 15 }, (_, i) =>
    metrics.map((metric) => `rack${String(i + 1).padStart(2, "0")}_${metric}`)).flat(),
  row(i, random) {
    const row: (string | boolean)[] = [];
    const sampledAt = timestamp(i);
    for (let rack = 0; rack < 15; rack++) {
      row.push(((random(140000) - 30000) / 1000).toFixed(3), `${(random(999) / 100).toFixed(2)}e-7`,
        random(16) !== 0, random(10) === 0 ? "null" : "", sampledAt,
        pick(["OK", "IDLE", "WARN", "SYNC"], random), (random(14000) / 10).toFixed(1),
        (random(1000) / 10).toFixed(1));
    }
    return row;
  },
};

const products = [
  ["ja-JP", "軽量の旅行用バッグ", "丈夫な生地、手になじむ持ち手。通勤や旅行に便利です。", "東京", "藍色"],
  ["zh-CN", "无线降噪耳机", "佩戴舒适，声音清晰；适合通勤、旅行和日常使用。", "杭州", "青绿"],
  ["ar-EG", "حقيبة سفر خفيفة", "مصممة للسفر اليومي، مع جيب داخلي وتفاصيل متينة.", "القاهرة", "أزرق"],
  ["ru-RU", "Термокружка", "Двойные стенки сохраняют тепло, крышка плотно закрывается.", "Казань", "синий"],
  ["fr-FR", "Cafetière émaillée", "Poignée en hêtre, finition soignée et filtre réutilisable.", "Lyon", "crème"],
  ["ko-KR", "휴대용 조명", "가볍고 밝은 조명, 야외와 실내에서 사용할 수 있습니다.", "부산", "연두색"],
] as const;
const icons = ["👩🏽‍🔧", "👨‍👩‍👧‍👦", "🧑🏼‍🚀", "👩‍💻"];
const i18n: ChallengingDataset = {
  name: "i18n-catalog-utf8", seed: 0xacce, rows: 50_000, sha256: "218b18f63fe513ca2644e46ebce21d616cb6b14d25980f79cbe6c303777ce3ba",
  header: ["sku", "locale", "product", "description", "warehouse", "color", "badge", "seller", "quantity", "search_terms"],
  row(i, random) {
    const [locale, product, description, city, color] = pick(products, random);
    return [`SKU-${i}`, locale, product, quote(`${description} "${product}", ${description}`),
      city, color, pick(icons, random), `${city} · Atelier`, random(500),
      quote(`${product}, ${color}, ${city}`)];
  },
};

const ledger: ChallengingDataset = {
  name: "ledger-financial-strict", seed: 0xf1ed, rows: 100_000, sha256: "64755ff29251dec95caa32c0ef930b9b9bd09284582e8dd093cb97a011185538",
  header: ["transaction_id", "branch_code", "posted_at", "account", "currency", "amount", "fx_delta",
    "settled", "approval", "batch", "reference", "memo"],
  row(i, random) {
    // All four widths exceed 2^53 even at 16 digits. Build as text to preserve every digit.
    const id = "91" + String(i).padStart(14 + i % 4, "0");
    const units = String(1000 + random(900000)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return [id, quote(String(random(1000)).padStart(5, "0")), timestamp(i),
      `GL-${1000 + random(9000)}`, "USD", quote(`$${units}.${String(random(100)).padStart(2, "0")}`),
      `-${(random(9000) / 100).toFixed(2)}e-7`, random(4) !== 0,
      pick(['"true"', '"false"', '"null"', true, false], random),
      i < 50_000 ? 1000 + i : `close-${i}`, `ACH-${i}-${random(1000)}`,
      pick(["Interbank settlement", "Clearing adjustment", "Month-end transfer"], random)];
  },
};

const logs: ChallengingDataset = {
  name: "logs-semicolon-ragged", seed: 0x10a5, rows: 80_000, delimiter: ";", sha256: "0d70bc8236846f1b68fa03395e0a56134db7c138c94dfbf59eef56c7a92feeb1",
  header: ["time", "level", "service", "trace_id", "tenant", "host", "region", "zone", "retry", "message", "details"],
  row(i, random) {
    const service = pick(["billing", "gateway", "ingest", "scheduler"], random);
    const failure = i % 53 === 0;
    const row = [timestamp(i), failure ? "ERROR" : "INFO", service, `tr-${i.toString(16)}-${random(1000000)}`,
      "", "", "", "", ""];
    if (!failure && i % 101 === 0) return row.slice(0, 4 + random(4));
    row.push(failure ? "upstream timeout" : pick(["request completed", "batch acknowledged", "checkpoint persisted"], random));
    if (failure) {
      const frames = Array.from({ length: 46 + random(87) }, (_, n) =>
        `    at ${service}.consume (src/dispatch/consumer.ts:${55 + n}:16)`);
      row.push(quote(JSON.stringify({ retryable: true, message: "timeout; retry scheduled", trace: i }) +
        "\nTimeoutError: upstream deadline exceeded\n" + frames.join("\n")));
    } else {
      row.push("");
    }
    return row;
  },
};

const iot: ChallengingDataset = {
  name: "iot-numeric-dense", seed: 0x501d, rows: 200_000, sha256: "53869df8ce4b73c27d0ed772579697b9bd7a66b639c9e1ba9fb4cf24e74a9f8d",
  header: ["sequence", "sensor", "axis_x", "axis_y", "axis_z", "temperature", "humidity", "pressure",
    "voltage", "current", "counter", "gain", "residual", "channel", "flags", "samples"],
  row(i, random) {
    return [i, 1 + random(800), ((random(200000000) - 100000000) / 1e8).toFixed(8),
      ((random(200000000) - 100000000) / 1e8).toFixed(8), ((random(200000000) - 100000000) / 1e8).toFixed(8),
      ((random(17000) - 5000) / 100).toFixed(2), (random(1000) / 10).toFixed(1),
      (900 + random(2000) / 10).toFixed(1), (random(500) / 100).toFixed(2),
      ((random(1000) - 500) / 100).toFixed(2), random(100000), 1 + random(8),
      `${(random(200) - 100) / 10}e-7`, random(32), random(16), 1 + random(256)];
  },
};

async function fileHash(filePath: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(filePath).stream()) {
    hasher.update(chunk);
  }
  return hasher.digest("hex");
}

async function generateChallenging(spec: ChallengingDataset): Promise<void> {
  const filePath = path.join(DATASETS_DIR, spec.name + ".csv");
  let status = "cached";
  if (!(await Bun.file(filePath).exists()) || (await fileHash(filePath)) !== spec.sha256) {
    const temp = filePath + `.${process.pid}.tmp`;
    const writer = Bun.file(temp).writer();
    let closed = false;
    try {
      const random = seededRandom(spec.seed);
      const delimiter = spec.delimiter ?? ",";
      const newline = spec.newline ?? "\n";
      let chunk = (spec.bom ? "\uFEFF" : "") + spec.header.join(delimiter) + newline;
      for (let i = 0; i < spec.rows; i++) {
        chunk += spec.row(i, random).join(delimiter) + newline;
        if ((i + 1) % 512 === 0) {
          writer.write(chunk);
          chunk = "";
        }
      }
      if (chunk) writer.write(chunk);
      await writer.end();
      closed = true;
      const digest = await fileHash(temp);
      if (digest !== spec.sha256) throw new Error(`Unexpected SHA-256 for ${spec.name}: ${digest}`);
      await rename(temp, filePath);
      status = "created";
    } finally {
      if (!closed) await writer.end();
      if (await Bun.file(temp).exists()) await unlink(temp);
    }
  }
  console.log(`${status}  ${spec.name}.csv  ${spec.rows} rows  ${Bun.file(filePath).size} bytes`);
}

export async function ensureChallengingDatasets(): Promise<void> {
  await mkdir(DATASETS_DIR, { recursive: true });
  for (const spec of [crm, telemetry, i18n, ledger, logs, iot]) await generateChallenging(spec);
}

if (import.meta.main) {
  await mkdir(DATASETS_DIR, { recursive: true });
  for (const spec of DATASETS) {
    await fetchDataset(spec);
  }
  await ensureChallengingDatasets();
}
