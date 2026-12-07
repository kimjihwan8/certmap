/**
 * 문장 나누기 비교 시험 — 검색 문장을 { 장소, 검색문 } 으로 얼마나 맞게, 얼마나 빨리 나누나. 결정 일지 47번.
 *
 * 사용: pnpm --filter @restaurant-map/server exec tsx src/parse_bench.ts claude
 *       pnpm --filter @restaurant-map/server exec tsx src/parse_bench.ts exaone-q8   (작은 모델: 이름은 결과에 붙일 이름)
 *       pnpm --filter @restaurant-map/server exec tsx src/parse_bench.ts tagger     (태깅 모델, 서비스와 같은 코드)
 *       TAGGER_DTYPE=q8 pnpm --filter @restaurant-map/server exec tsx src/parse_bench.ts tagger@q8   (같은 코드, int8 판. 결정 61번)
 *       pnpm --filter @restaurant-map/server exec tsx src/parse_bench.ts tagger-q8  (tagger- 로 시작하면 파이썬 태깅 모델 서버)
 *       작은 모델은 llama.cpp 서버(llama-server)를 먼저 띄워 둔다. LLAMA_URL 기본값 http://127.0.0.1:8791
 *       Claude 와 같은 프롬프트(SYSTEM)·같은 출력 모양(Understood)을 쓴다 — 모델만 바꿔 비교하려고
 *
 * 시험 문제: data/labels/parse_queries.csv (52문장, 정답 장소·검색문)
 *   다른 시험지는 두 번째 인자로: parse_bench.ts tagger parse_heldout → data/labels/parse_heldout.csv
 *   parse_heldout = 사용자가 직접 쓴 문장 (결정 49번). 위 52문장은 Claude 가 써서, 같은 Claude 가 만든 학습 문장과 말투가 비슷하다
 * 채점 (검색에 실제로 쓰이는 모양으로 비교한다):
 *   장소   공백을 빼고 같으면 맞음
 *   모드   검색문이 비었나가 정답과 같나 (비면 '근처 전부', 아니면 의미 검색 — 결과가 완전히 달라진다)
 *   엄격   검색 낱말(vibe.ts 의 wordsOf: '좋은'·'근처' 빼고 '국밥집'→'국밥')이 정답과 똑같다
 *          글자 포함 검색은 낱말이 '모두' 들어 있어야 해서, '추천해줘'·'국밥을' 하나만 끼어도 0곳이 된다 (결정 46번)
 *   너그러움 정답 낱말이 검색문에 다 들어 있다 (더 붙은 말은 봐준다. 의미 검색만 보면 이쪽이 맞다)
 *
 * 쓰는 것: results/parse_bench.json (방법별 점수·시간·토큰), data/labels/parse_pred.csv (문장별 답, 틀린 곳 확인용)
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { SYSTEM, Understood, understand } from "./ask.js";
import { tag } from "./tagger.js";
import { wordsOf } from "./vibe.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");
try {
  process.loadEnvFile(join(ROOT, ".env"));   // ANTHROPIC_API_KEY
} catch {
  /* 환경변수에 이미 있으면 된다 */
}

type Parser = (text: string) => Promise<{ understood: Understood; usage?: { input: number; output: number }; broken?: boolean }>;
// 작은 모델: llama.cpp 서버로 보낸다. json_schema 를 주면 그 모양 밖의 글자는 아예 못 만든다
// (Claude 의 구조화 출력과 같은 역할. 작은 모델은 JSON 을 자주 깨뜨려서 이게 없으면 비교가 안 된다)
const LLAMA_URL = process.env.LLAMA_URL ?? "http://127.0.0.1:8791";
const schema = z.toJSONSchema(Understood);
const llama: Parser = async (text) => {
  const post = async (path: string, body: unknown) =>
    (await fetch(`${LLAMA_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  // 1) 모델의 대화 틀만 씌운 프롬프트를 받고 2) 그대로 생성한다.
  // /v1/chat/completions 를 안 쓰는 이유: Kanana 는 서버가 답을 대화 형식으로 풀어 읽다가 실패했다 ("peg-native format" 오류).
  // 지시문은 사용자 메시지 앞에 붙인다: EXAONE GGUF 의 대화 틀은 system 메시지를 버려서, 처음 잰 점수(0%)는
  // 지시문 없이 답한 것이었다. 모델마다 틀이 달라서 모든 작은 모델에 같은 방식을 쓴다
  const { prompt } = await post("/apply-template", {
    messages: [{ role: "user", content: `${SYSTEM}\n\n문장: ${text}` }],
    chat_template_kwargs: { enable_thinking: false },   // 생각하는 모드가 있는 모델(Qwen 등)도 바로 답하게
  });
  const body = await post("/completion", { prompt, json_schema: schema, temperature: 0, n_predict: 200 });
  // 같은 말을 되풀이하다 n_predict 에 잘리면 JSON 이 끝나지 않는다 → '깨짐'으로 세고 문장 그대로 (ask.ts 와 같이)
  let parsed: ReturnType<typeof Understood.safeParse> | null = null;
  try {
    parsed = Understood.safeParse(JSON.parse(body.content ?? "null"));
  } catch {
    /* 잘린 JSON */
  }
  return {
    understood: parsed?.success ? parsed.data : { place: "", query: text },
    broken: !parsed?.success,
    usage: { input: body.tokens_evaluated ?? 0, output: body.tokens_predicted ?? 0 },
  };
};
// 태깅 모델: 글을 쓰지 않고 문장에서 글자를 골라내기만 한다. 결정 47-3·48번
// tagger = 서비스와 같은 코드(tagger.ts, Node 안에서 ONNX). tagger-fp32 처럼 뒤에 붙이면 파이썬 서버(scripts/tag_model.py serve)
const TAGGER_URL = process.env.TAGGER_URL ?? "http://127.0.0.1:8792";
const tagger: Parser = async (text) => {
  const res = await fetch(`${TAGGER_URL}/parse`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  return { understood: Understood.parse(await res.json()) };
};
const parserFor = (system: string): Parser =>
  system === "claude" ? understand
  : system === "tagger" || system.startsWith("tagger@") ? async (text) => ({ understood: await tag(text) })
  : system.startsWith("tagger-") ? tagger
  : llama;

const norm = (s: string) => s.replace(/\s+/g, "");
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((w) => b.includes(w));
type Row = { id: string; category: string; text: string; place: string; query: string; predPlace: string; predQuery: string;
  ms: number; placeOk: boolean; modeOk: boolean; strict: boolean; lenient: boolean };
const csvCell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

async function main() {
  const system = process.argv[2];
  if (!system) throw new Error("방법 이름을 줘야 한다: claude 또는 작은 모델 이름 (예: exaone-q8)");
  const parse = parserFor(system);
  // 시험지 이름. 결과 파일도 시험지마다 따로 (parse_queries → parse_bench.json, parse_heldout → parse_heldout_bench.json)
  const set = process.argv[3] ?? "parse_queries";
  const out = set === "parse_queries" ? "parse" : set;

  const items = (await readFile(join(ROOT, "data", "labels", `${set}.csv`), "utf8"))
    .trim().split("\n").slice(1).map((line) => {
      const [id, category, text, place, query] = line.split(",");
      return { id, category, text, place, query };
    });

  const rows: Row[] = [];
  let input = 0, output = 0, broken = 0;
  for (const it of items) {
    const t = performance.now();
    const { understood: u, usage, broken: b } = await parse(it.text);
    if (b) broken++;
    const ms = performance.now() - t;
    input += usage?.input ?? 0;
    output += usage?.output ?? 0;
    const gold = wordsOf(it.query);
    const placeOk = norm(u.place) === norm(it.place);
    const modeOk = (u.query.trim() === "") === (it.query === "");
    const strict = modeOk && sameSet(wordsOf(u.query), gold);
    const lenient = modeOk && gold.every((w) => u.query.includes(w));
    rows.push({ ...it, predPlace: u.place, predQuery: u.query, ms, placeOk, modeOk, strict, lenient });
    process.stdout.write(`\r  ${rows.length} / ${items.length}`);
  }
  console.log();

  // 점수: 전체 + 종류별. '모두 맞음' = 장소도 맞고 검색문도 맞음
  const pct = (xs: Row[], f: (r: Row) => boolean) => Math.round((xs.filter(f).length / xs.length) * 1000) / 10;
  const score = (xs: Row[]) => ({
    n: xs.length,
    place: pct(xs, (r) => r.placeOk),
    mode: pct(xs, (r) => r.modeOk),
    allStrict: pct(xs, (r) => r.placeOk && r.strict),
    allLenient: pct(xs, (r) => r.placeOk && r.lenient),
  });
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  const result = {
    ...score(rows),
    byCategory: Object.fromEntries([...new Set(rows.map((r) => r.category))].map((c) => [c, score(rows.filter((r) => r.category === c))])),
    msMedian: Math.round(ms[Math.floor(ms.length / 2)]),
    msP90: Math.round(ms[Math.floor(ms.length * 0.9)]),
    tokens: { input, output },
    broken,   // 모양이 깨진 답 수 (문장 그대로 검색문으로 썼다)
    measuredAt: new Date().toISOString().slice(0, 10),
  };

  const benchPath = join(ROOT, "results", `${out}_bench.json`);
  const bench = existsSync(benchPath) ? JSON.parse(await readFile(benchPath, "utf8")) : {};
  bench[system] = result;
  await writeFile(benchPath, JSON.stringify(bench, null, 2) + "\n");

  // 문장별 답: 다른 방법 줄은 그대로 두고 이 방법 줄만 바꾼다
  const predPath = join(ROOT, "data", "labels", `${out}_pred.csv`);
  const head = "system,id,text,place,query,pred_place,pred_query,ms,place_ok,mode_ok,strict,lenient";
  const others = existsSync(predPath)
    ? (await readFile(predPath, "utf8")).trim().split("\n").slice(1).filter((l) => !l.startsWith(`${system},`))
    : [];
  const mine = rows.map((r) => [system, r.id, r.text, r.place, r.query, r.predPlace, r.predQuery, Math.round(r.ms),
    r.placeOk, r.modeOk, r.strict, r.lenient].map((v) => csvCell(String(v))).join(","));
  await writeFile(predPath, [head, ...others, ...mine].join("\n") + "\n");

  console.log(system, JSON.stringify(result, null, 2));
  for (const r of rows.filter((r) => !(r.placeOk && r.strict))) {
    console.log(`  ✗ ${r.id} ${r.text} → 장소 "${r.predPlace}" 검색문 "${r.predQuery}"  (정답 "${r.place}" / "${r.query}")`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
