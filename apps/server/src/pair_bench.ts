/**
 * 매칭 변별력 비교: 같은 건물의 '인증 가게–상가 가게' 쌍이 같은 가게인지, 규칙과 LLM 이 얼마나 가려내나. 결정 일지 55번.
 *
 * 사용: cd apps/server && npx tsx src/pair_bench.ts claude-haiku-5-5
 *       (모델 이름을 바꿔 여러 번 돌린다. 규칙 v1 점수는 쌍 모음에 이미 들어 있어 함께 계산한다)
 * 읽는 것: data/labels/pairs_dev.csv (scripts/match_pairs.py — 일치 100 : 헷갈리는 불일치 100)
 * 쓰는 것: results/pair_bench.json (방법별 점수·시간·토큰), data/labels/pairs_dev_pred.csv (쌍마다 답과 이유)
 *
 * 공정하게 보려면 알아 둘 차이:
 *   - 규칙은 같은 건물 후보 전체를 보고 하나를 고른다(서비스와 같은 방식). LLM 은 쌍 하나만 본다
 *   - 정답은 Claude 3명이 단 개발용 정답이다. LLM 도 Claude 라서 'AI 가 AI 를 채점'한 셈이다 (결정 15번 한계)
 *   - 개발용 정답지는 규칙 v1 을 고칠 때 본 문제라 규칙 점수가 실제보다 좋게 나온다 (결정 17번)
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const ROOT = join(import.meta.dirname, "..", "..", "..");
try {
  process.loadEnvFile(join(ROOT, ".env"));   // ANTHROPIC_API_KEY
} catch {
  /* 환경변수에 이미 있으면 된다 */
}

const Judgement = z.object({
  same: z.boolean().describe("같은 가게면 true"),
  reason: z.string().describe("판단 근거 한 문장"),
});

// 정답지 기준서(docs/labeling-guide.md)의 핵심만 옮겼다 — 정답을 단 쪽과 같은 기준으로 판단하게
const SYSTEM = `너는 공공데이터 매칭 검수자다. 공공 인증 목록(모범음식점·착한가격업소 등)에 실린 가게 하나와,
상가정보에 있는 가게 하나가 같은 가게인지 판단한다. 둘은 이미 같은 건물(같은 도로명 주소)에 있다.

- 같은 가게: 이름 표기만 다르다 (띄어쓰기, 괄호, 법인 표기, 지점명을 붙였는지, 오타, 줄임말)
- 다른 가게: 같은 건물의 다른 가게다. 지점이 다르거나(1호점·2호점, 제1·제2터미널), 브랜드가 다르거나,
  상가 쪽이 가게가 아니라 건물·휴게소·백화점 이름이거나, 업종이 전혀 다르다(식당 인증인데 상가는 옷가게)
- 확신이 없으면 같은 가게가 아니라고 답한다 (엉뚱한 가게에 인증을 붙이는 것이 놓치는 것보다 나쁘다)`;

type Pair = Record<string, string>;

function parseCsv(text: string): Pair[] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

const show = (p: Pair) => `인증 목록: ${p.cert_source}
  이름: ${p.cert_name}
  주소: ${p.cert_addr}
  업종: ${p.cert_food || "(없음)"}
상가 가게:
  상호: ${p.store_name}${p.store_branch ? ` / 지점명: ${p.store_branch}` : ""}
  업종: ${p.store_cat}
  층: ${p.store_floor || "(없음)"} / 건물 이름: ${p.store_bldg || "(없음)"}`;

/** 정확도·정밀도·재현율. pred 1 = 같은 가게라고 함 */
function metrics(rows: { label: number; pred: number; kind: string }[]) {
  const tp = rows.filter((r) => r.pred && r.label).length;
  const fp = rows.filter((r) => r.pred && !r.label).length;
  const fn = rows.filter((r) => !r.pred && r.label).length;
  const tn = rows.filter((r) => !r.pred && !r.label).length;
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
  const p = tp / (tp + fp), r = tp / (tp + fn);
  return {
    n: rows.length, tp, fp, fn, tn,
    accuracy: pct(tp + tn, rows.length), precision: pct(tp, tp + fp), recall: pct(tp, tp + fn),
    f1: Math.round(((2 * p * r) / (p + r)) * 1000) / 10,
    // 헷갈리는 불일치 100쌍 중 '같다'고 잘못 한 비율 = 오매칭률
    falseMatchRate: pct(fp, rows.filter((x) => !x.label).length),
  };
}

async function main() {
  const model = process.argv[2];
  if (!model) throw new Error("모델 이름을 줘야 한다 (예: claude-haiku-5-5)");
  const pairs = parseCsv(await readFile(join(ROOT, "data", "labels", "pairs_dev.csv"), "utf8"));
  const client = new Anthropic();

  const out: { pair: Pair; pred: number; reason: string; ms: number }[] = [];
  let input = 0, output = 0, refused = 0;
  const started = Date.now();
  for (let i = 0; i < pairs.length; i += 8) {   // 8개씩 동시에
    await Promise.all(pairs.slice(i, i + 8).map(async (p) => {
      const t = Date.now();
      const r = await client.messages.parse({
        model, max_tokens: 2000, system: SYSTEM,
        output_config: { effort: "low", format: zodOutputFormat(Judgement) },
        messages: [{ role: "user", content: show(p) }],
      });
      input += r.usage.input_tokens;
      output += r.usage.output_tokens;
      if (!r.parsed_output) refused++;
      // 거절·깨짐은 '같지 않다'로 센다 (확신이 없으면 붙이지 않는다는 기준과 같게)
      out.push({ pair: p, pred: r.parsed_output?.same ? 1 : 0, reason: r.parsed_output?.reason ?? `(${r.stop_reason})`, ms: Date.now() - t });
    }));
    process.stdout.write(`\r  ${Math.min(i + 8, pairs.length)} / ${pairs.length}`);
  }
  console.log();
  out.sort((a, b) => a.pair.pair_id.localeCompare(b.pair.pair_id));

  const asRows = (pred: (o: (typeof out)[number]) => number) =>
    out.map((o) => ({ label: Number(o.pair.label), pred: pred(o), kind: o.pair.kind }));
  const ms = out.map((o) => o.ms).sort((a, b) => a - b);
  const benchPath = join(ROOT, "results", "pair_bench.json");
  const bench = existsSync(benchPath) ? JSON.parse(await readFile(benchPath, "utf8")) : {};
  bench["rule_v1"] = { ...metrics(asRows((o) => Number(o.pair.rule_v1))), note: "같은 건물 후보 전체를 보고 고른 결과" };
  bench[model] = {
    ...metrics(asRows((o) => o.pred)),
    msMedian: ms[Math.floor(ms.length / 2)], totalSec: Math.round((Date.now() - started) / 1000),
    tokens: { input, output }, refused, measuredAt: new Date().toISOString().slice(0, 10),
  };
  await writeFile(benchPath, JSON.stringify(bench, null, 2) + "\n");

  // 쌍마다 답: 다른 모델 열은 그대로 두고 이 모델 열만 바꾼다
  const predPath = join(ROOT, "data", "labels", "pairs_dev_pred.csv");
  const prev = existsSync(predPath) ? parseCsv(await readFile(predPath, "utf8")) : [];
  const byId = new Map(prev.map((r) => [r.pair_id, r]));
  const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const merged = out.map((o) => ({
    ...(byId.get(o.pair.pair_id) ?? { pair_id: o.pair.pair_id, kind: o.pair.kind, label: o.pair.label,
      cert_name: o.pair.cert_name, store_name: o.pair.store_name, store_branch: o.pair.store_branch, rule_v1: o.pair.rule_v1 }),
    [model]: String(o.pred), [`${model}_reason`]: o.reason,
  }));
  const cols = [...new Set(merged.flatMap((r) => Object.keys(r)))];
  await writeFile(predPath, [cols.join(","), ...merged.map((r) => cols.map((c) => cell(String((r as Pair)[c] ?? ""))).join(","))].join("\n") + "\n");

  console.log(JSON.stringify({ rule_v1: bench.rule_v1, [model]: bench[model] }, null, 2));
  for (const o of out.filter((o) => o.pred !== Number(o.pair.label))) {
    console.log(`  ✗ ${o.pair.pair_id} [${o.pair.kind}] ${o.pair.cert_name} ↔ ${o.pair.store_name}${o.pair.store_branch ? ` (${o.pair.store_branch})` : ""}` +
      ` → ${o.pred ? "같다" : "다르다"}: ${o.reason}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
