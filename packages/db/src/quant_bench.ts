/**
 * 양자화 비교 실험 — bge-m3 를 정밀도(dtype)만 바꿔 크기·메모리·속도·정확도를 잰다. 결정 일지 44번.
 * 모델 비교를 원본(fp32)끼리 다시 할 때도 쓴다 (e5-small·e5-base 도 고를 수 있다, 결정 58번).
 *
 * 사용: pnpm --filter @restaurant-map/db quant-bench fp32 [모델] [--reuse] [--out=파일]
 *       정밀도: fp32, fp16, q8, q4 를 하나씩, 새 프로그램으로. 모델 기본값은 bge-m3
 *       새 프로그램으로 돌리는 이유: 메모리(RSS)를 다른 판의 흔적 없이 깨끗하게 재려고 (sem_pool 과 같다)
 *       --reuse: 저장해 둔 문서 벡터를 쓰고 문서 임베딩을 건너뛴다. 서비스 상황(불러오기·검색어·메모리)만 다시 잴 때
 *       --out:   결과를 results/ 의 다른 파일에 쓴다 (기본 sem_bench.json). 다른 날 다시 잰 값이 예전 기록을 덮지 않게
 *
 * 공정하게: 정밀도@5 를 처음 쟀을 때(결정 37번)와 같은 문서 974곳·같은 질문 20개를 쓴다.
 *   지금 DB 의 가게 글(store_texts)은 7.8만 곳·새 모양이라, 그때 문서를 저장본(vectors_bge-m3.json)의 가게 목록과
 *   그때의 SQL('이름. 메뉴. 소개글')로 다시 만든다. 글자 수가 그때와 같은지 확인해 출력한다.
 *
 * 재는 것:
 *   - 서비스 상황: 모델 불러오기, 검색어 20개 응답 시간, 메모리(RSS) — 배포 서버가 하는 일이 딱 이것이다
 *   - 배치: 문서 974곳 임베딩 속도와 메모리
 *   - 정확도: 질문마다 상위 5곳을 sem_pool.csv 에 'bge-m3@fp32' 같은 이름으로 넣는다 → 판정 → sem_score.py
 *   - fp32 와의 차이: 같은 문서의 벡터가 fp32 판과 얼마나 같은지(코사인), 상위 5곳이 몇 곳 겹치는지
 *
 * 쓰는 것: data/labels/sem_pool.csv (이 판 줄만), data/processed/vectors_bge-m3@<dtype>.json, results/sem_bench.json
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { type Dtype, MODELS, type ModelKey, embedPassages, embedQuery } from "@restaurant-map/embed";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const LABELS = join(ROOT, "data", "labels");
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://map:map@127.0.0.1:5432/restaurant_map";
const TOP = 5;
const BATCH = 16;
// Hugging Face Xenova/<모델> 의 onnx 파일 크기 (MB). 모델 파일이 곧 내려받고 올려 둘 크기다
const FILE_MB: Record<ModelKey, Partial<Record<Dtype, number>>> = {
  "e5-small": { fp32: 470, q8: 118 },
  "e5-base": { fp32: 1110, q8: 279 },
  "bge-m3": { fp32: 2268, fp16: 1134, q8: 570, q4: 1248 },
};

const rssMb = () => Math.round(process.memoryUsage().rss / 1e6);
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);   // 길이 1 벡터끼리는 내적 = 코사인

/** CSV 한 줄 → 칸들 (큰따옴표 안의 쉼표 처리). 이 파일들에는 줄바꿈 든 칸이 없다 */
function parseLine(line: string): string[] {
  const out: string[] = [];
  let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}
const readCsv = async (path: string) =>
  existsSync(path) ? (await readFile(path, "utf8")).trim().split("\n").slice(1).filter(Boolean).map(parseLine) : [];

async function main() {
  const args = process.argv.slice(2);
  const [dtype, key = "bge-m3"] = args.filter((a) => !a.startsWith("--")) as [Dtype, ModelKey?];
  const reuse = args.includes("--reuse");
  const out = args.find((a) => a.startsWith("--out="))?.slice(6) ?? "sem_bench.json";
  if (!(key in FILE_MB)) throw new Error(`모델을 골라야 한다: ${Object.keys(FILE_MB).join(" | ")}`);
  if (!(dtype in FILE_MB[key])) throw new Error(`정밀도를 골라야 한다: ${Object.keys(FILE_MB[key]).join(" | ")}`);
  const system = `${key}@${dtype}`;

  // 그때 문서 974곳: 저장본의 가게 목록 + 그때의 SQL (transform.sql 3-3 의 옛 모양)
  const old = JSON.parse(await readFile(join(ROOT, "data", "processed", "vectors_bge-m3.json"), "utf8"));
  const wanted = (old.signature as string).split("|").map((s) => s.split(":"));
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  const { rows } = await db.query<{ store_id: string; text: string }>(
    `SELECT s.store_id,
            s.name || '. ' || string_agg(concat_ws('. ', nullif(concat_ws(', ', t.first_menu, t.menus), ''), t.overview), ' ') AS text
     FROM tour_details t JOIN stores s USING (store_id)
     WHERE t.overview IS NOT NULL AND s.store_id = ANY($1)
     GROUP BY s.store_id, s.name ORDER BY s.store_id`,
    [wanted.map(([id]) => id)],
  );
  await db.end();
  const byId = new Map(rows.map((r) => [r.store_id, r.text]));
  const docs = wanted.filter(([id]) => byId.has(id)).map(([id]) => ({ id, text: byId.get(id)! }));
  const same = wanted.filter(([id, len]) => byId.get(id)?.length === Number(len)).length;
  console.log(`문서 ${docs.length}/${wanted.length}곳 (그때와 글자 수가 같은 곳 ${same}곳)`);

  const queries = (await readCsv(join(LABELS, "sem_queries.csv"))).map(([id, , query]) => ({ id, query }));

  // 서비스 상황 먼저: 불러오기 + 검색어 20개
  const baseRss = rssMb();
  const t0 = Date.now();
  await embedQuery("준비", key, dtype);
  const loadMs = Date.now() - t0;
  const queryVecs: number[][] = [];
  const queryMs: number[] = [];
  for (const q of queries) {
    const t = performance.now();
    queryVecs.push(await embedQuery(q.query, key, dtype));
    queryMs.push(performance.now() - t);
  }
  const serveRss = rssMb();

  // 배치: 문서 974곳. --reuse 면 저장본을 쓴다 (같은 모델·같은 판·같은 문서면 벡터도 같다)
  const vecPath = join(ROOT, "data", "processed", `vectors_${system}.json`);
  let vectors: number[][] = [];
  let docsPerSec: number | null = null;
  let peak: number | null = null;
  const saved = reuse && existsSync(vecPath) ? JSON.parse(await readFile(vecPath, "utf8")) : null;
  if (saved && (saved.ids as string[]).join() === docs.map((d) => d.id).join()) {
    vectors = saved.vectors;
    console.log("  저장해 둔 문서 벡터를 쓴다");
  } else {
    const t1 = Date.now();
    peak = rssMb();
    for (let i = 0; i < docs.length; i += BATCH) {
      vectors.push(...await embedPassages(docs.slice(i, i + BATCH).map((d) => d.text), key, dtype));
      peak = Math.max(peak, rssMb());
      process.stdout.write(`\r  문서 임베딩 ${Math.min(i + BATCH, docs.length)} / ${docs.length}`);
    }
    docsPerSec = docs.length / ((Date.now() - t1) / 1000);
    console.log();
    await writeFile(vecPath, JSON.stringify({ ids: docs.map((d) => d.id), vectors, queryVecs }));
  }

  // 질문마다 상위 5곳 → sem_pool.csv (이 판 줄만 바꾼다)
  const top: Record<string, string[]> = {};
  const poolRows: string[][] = [];
  queries.forEach((q, qi) => {
    top[q.id] = docs.map((d, i) => ({ id: d.id, s: dot(queryVecs[qi], vectors[i]) })).sort((a, b) => b.s - a.s).slice(0, TOP).map((d) => d.id);
    top[q.id].forEach((id, r) => poolRows.push([q.id, system, String(r + 1), id]));
  });
  const poolPath = join(LABELS, "sem_pool.csv");
  const others = (await readCsv(poolPath)).filter((r) => r[1] !== system);
  await writeFile(poolPath, [["query_id", "system", "rank", "store_id"], ...others, ...poolRows].map((r) => r.join(",")).join("\n") + "\n");

  // fp32 와의 차이 (fp32 를 먼저 돌려 두었을 때만)
  let vsFp32: { docCosine: number; top5Overlap: number } | null = null;
  const refPath = join(ROOT, "data", "processed", `vectors_${key}@fp32.json`);
  if (dtype !== "fp32" && existsSync(refPath)) {
    const ref = JSON.parse(await readFile(refPath, "utf8"));
    const refIdx = new Map((ref.ids as string[]).map((id, i) => [id, i]));
    const cos = docs.map((d, i) => dot(vectors[i], ref.vectors[refIdx.get(d.id)!]));
    let overlap = 0;
    queries.forEach((q, qi) => {
      const refTop = docs.map((d) => ({ id: d.id, s: dot(ref.queryVecs[qi], ref.vectors[refIdx.get(d.id)!]) }))
        .sort((a, b) => b.s - a.s).slice(0, TOP).map((d) => d.id);
      overlap += top[q.id].filter((id) => refTop.includes(id)).length;
    });
    vsFp32 = { docCosine: Number((cos.reduce((a, b) => a + b, 0) / cos.length).toFixed(4)), top5Overlap: Number((overlap / (queries.length * TOP)).toFixed(3)) };
  }

  const benchPath = join(ROOT, "results", out);
  const bench = existsSync(benchPath) ? JSON.parse(await readFile(benchPath, "utf8")) : {};
  const sorted = [...queryMs].sort((a, b) => a - b);
  bench[system] = {
    model: MODELS[key].id, dtype, dim: MODELS[key].dim, fileMb: FILE_MB[key][dtype], loadMs,
    docsPerSec: docsPerSec && Number(docsPerSec.toFixed(1)),
    queryMsMedian: Number(sorted[Math.floor(sorted.length / 2)].toFixed(1)),
    rssStartMb: baseRss, rssServeMb: serveRss, rssBatchMb: peak,
    vsFp32, measuredAt: new Date().toISOString().slice(0, 10),
  };
  await writeFile(benchPath, JSON.stringify(bench, null, 2) + "\n");
  console.log(system, JSON.stringify(bench[system]));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
