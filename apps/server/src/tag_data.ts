/**
 * 태깅 모델 학습용 문장 만들기 — Claude 가 검색 문장과 정답(장소·검색문)을 지어낸다. 결정 일지 47-3번.
 *
 * 사용: cd apps/server && npx tsx src/tag_data.ts      → data/labels/tag_train.csv    (v1, 592문장, Sonnet 만)
 *       cd apps/server && npx tsx src/tag_data.ts v2   → data/labels/tag_train_v2.csv (v1 + 새 문장. 결정 51번)
 *   v2: 모델 셋(Sonnet·Haiku·Opus)이 돌아가며 써서 말투가 한쪽으로 쏠리지 않게 하고, 종류를 7가지 더한다.
 *       새 종류는 새 19문장(parse_heldout)에서 틀린 꼴을 보고 정했다 → 그 시험지는 이제 '미리 본 시험'에 가깝다.
 *       그래서 그 19문장의 장소·가게 이름도 쓰지 못하게 해서 문장이 그대로 새지는 않게 한다
 *
 * 시험 문제(parse_queries.csv)를 보여주지 않고, 시험에 나온 장소 이름도 쓰지 말라고 한다.
 * 다 만든 뒤에도 시험 문장과 같거나 시험 장소가 든 문장은 버린다 — 시험을 미리 보고 공부한 모델이 되지 않게.
 * 정답 규칙은 ask.ts 의 SYSTEM 과 같다 (같은 기준으로 채점하려고). 다만 태깅 모델은 문장에서 글자를 골라내기만 하므로
 * 검색문 낱말은 반드시 문장 속 글자 그대로여야 한다 ('국밥집' → '국밥'처럼 앞부분만 남기는 것은 된다)
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { SYSTEM } from "./ask.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");
try {
  process.loadEnvFile(join(ROOT, ".env"));   // ANTHROPIC_API_KEY
} catch {
  /* 환경변수에 이미 있으면 된다 */
}

const VERSION = process.argv[2] === "v2" ? "v2" : "v1";
// v1: 문장을 지어내는 쪽은 Haiku 보다 큰 Sonnet (정답이 틀리면 모델이 틀린 걸 배운다)
// v2: 셋이 돌아가며 (한 모델의 말버릇만 배우지 않게)
const MODELS = VERSION === "v1" ? ["claude-sonnet-5-5"] : ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"];
const PER_BATCH = 25;

// 시험 문제 종류마다 어떤 문장을 만들지. 시험 문장은 보여주지 않고 종류 설명만 준다
const KINDS = [
  "장소 + 음식 (예: '<장소> <음식>', '<장소> 근처 <음식>')",
  "장소 + 조건·분위기 + 음식이나 업종 (조용한, 가성비, 주차, 혼밥, 데이트, 노포, 뷰 같은 조건)",
  "장소만 있고 음식·조건은 없는 문장 ('<장소> 맛집', '<장소> 근처 먹을 데 추천' 등. query 는 빈 문자열)",
  "말이 긴 문장: 부탁하는 말·조사·군말이 붙은 장소 + 음식 (추천해줘, 알려줄래, 어디가 좋아, 먹고 싶은데 등)",
  "장소가 없는 문장: 음식이나 분위기·상황만 (place 는 빈 문자열)",
  "관광지·지역 이름 + 음식 (시·군·구, 해수욕장, 궁, 시장, 산 등)",
  "가게 이름만 치거나 지역 + 가게 이름 (실제로 있을 법한 가게·프랜차이즈 이름. query 에 가게 이름 그대로)",
  "역·동네 이름이 조사와 붙은 문장 ('<역>에서', '<동>에', '<역>쪽' 등) + 음식이나 조건",
];
// v2 에 더한 종류: 새 19문장에서 모델이 틀린 꼴 (결정 49·50번)
const KINDS_V2 = [
  "장소가 문장 끝이나 중간에 오는 문장 ('놀이방 있는 식당 <동네>쪽', '파스타 먹을 건데 <역> 근처')",
  "지명이 들어간 가게 이름 ('<동네>할매국밥', '<지역>왕족발' 같은 꼴), 가게 이름 + 본점·지점. query 에 가게 이름 통째로, place 는 빈 문자열",
  "가게 이름이나 장소에 영업시간·주차·예약 같은 질문이 붙은 문장 ('<가게> 몇시까지 해요', '<가게> 주차돼요?')",
  "빼고 싶은 것을 말하는 문장 ('카페말고 밥집', '안 매운 거', '줄 안서는', '비싸지 않은')",
  "오타·줄임말·초성이 섞인 문장 ('맛짐', 'ㅊㅊ', '마싰는', '추천좀', '알려주세여')",
  "누구와·어떤 상황인지가 조건인 문장 (부모님, 애기랑, 소개팅, 회식, 혼밥, 생일, 데이트)",
  "가격·시간이 조건인 문장 (만원이하, 가성비, 24시간, 새벽, 점심, 브런치) + 장소가 있거나 없거나",
];
// 지역을 돌려 가며 정해 줘서 같은 장소만 나오지 않게
const REGIONS = ["서울 북부", "서울 남부", "경기·인천", "부산·울산·경남", "대구·경북", "광주·전남·전북", "대전·충청", "강원·제주"];

// 시험에 나온 장소·가게 이름 — 학습 문장에 쓰면 안 된다
const TEST_NAMES = ["대전역", "춘천역", "강남역", "전주", "은행동", "성수동", "서울역", "부산역", "홍대입구역", "수원역",
  "광화문", "강릉역", "여의도", "해운대", "경복궁", "제주", "명동", "대전", "성심당", "장충동왕족발", "명동교자",
  // 새 19문장(parse_heldout)의 장소·가게 이름
  ...(VERSION === "v2" ? ["홍대", "서면", "을지로3가", "교촌", "황리단길", "한옥마을", "판교", "광교", "동성로", "강릉"] : [])];

const Batch = z.object({
  items: z.array(z.object({ text: z.string(), place: z.string(), query: z.string() })),
});

const prompt = (kind: string, region: string) => `식당 지도 검색창에 사람들이 칠 법한 문장을 ${PER_BATCH}개 만들고, 각각의 정답을 적어라.

종류: ${kind}
장소는 주로 ${region} 지역에서 고르되, 서로 다른 장소를 골고루 쓴다.
말투를 다양하게: 짧게 친 것, 띄어쓰기를 빼먹은 것, 반말·존댓말, 물음표 등.
이 이름들은 절대 쓰지 않는다: ${TEST_NAMES.join(", ")}

정답 규칙은 아래 검색창 설명과 같다.
---
${SYSTEM}
---
추가 규칙: place 와 query 의 낱말은 모두 문장(text) 안에 글자 그대로 들어 있어야 한다.
낱말 뒤를 잘라내는 것만 된다 ('국밥집' → '국밥', '혼밥하기' → '혼밥', '강남역에서' → '강남역'). 말을 바꾸거나 보태지 않는다.${VERSION === "v2" ? `
- 오타가 난 음식·조건 낱말은 친 글자 그대로 적는다. 오타 난 군말('맛짐', '마싰는곳')은 뺀다.
- 빼고 싶다고 한 것('카페말고'의 카페)은 query 에 넣지 않는다. '안 매운', '줄 안서는', '비싸지 않은'처럼 바라는 조건은 그대로 적는다.
- 지역과 그 안의 세부 장소가 같이 나오면 세부 장소만 place 에 ('김해 장유' → '장유').
- 영업시간·주차 같은 질문('몇시까지 해요')은 뺀다.` : ""}`;

async function main() {
  const client = new Anthropic();
  // v1: 종류마다 지역 3곳. v2: 모든 종류(15)마다 모델 3개 × 지역 2곳 = 90묶음 (약 2,250문장)
  const kinds = VERSION === "v1" ? KINDS : [...KINDS, ...KINDS_V2];
  const jobs = VERSION === "v1"
    ? kinds.flatMap((kind, k) => [0, 1, 2].map((i) => ({ kind, model: MODELS[0], region: REGIONS[(k + i * 3) % REGIONS.length] })))
    : kinds.flatMap((kind, k) => MODELS.flatMap((model, m) => [0, 1].map((i) => ({ kind, model, region: REGIONS[(k + m * 2 + i * 5) % REGIONS.length] }))));
  const out: { kind: number; text: string; place: string; query: string }[] = [];
  const failed: string[] = [];
  const tokens: Record<string, { input: number; output: number }> = {};   // 모델마다 값이 달라서 따로 센다
  // 4개씩 동시에 (한꺼번에 보내면 속도 제한에 걸린다)
  for (let i = 0; i < jobs.length; i += 4) {
    await Promise.all(jobs.slice(i, i + 4).map(async ({ kind, model, region }) => {
      const r = await client.messages.parse({
        model,
        max_tokens: 8000,
        output_config: { effort: "low", format: zodOutputFormat(Batch) },
        messages: [{ role: "user", content: prompt(kind, region) }],
      });
      tokens[model] ??= { input: 0, output: 0 };
      tokens[model].input += r.usage.input_tokens;
      tokens[model].output += r.usage.output_tokens;
      if (!r.parsed_output) failed.push(`${model} ${r.stop_reason}`);   // 거절·잘림은 세어서 알려 준다
      for (const it of r.parsed_output?.items ?? []) out.push({ kind: kinds.indexOf(kind), ...it });
    }).map((p) => p.catch((err) => { failed.push(String(err).slice(0, 80)); })));
    process.stdout.write(`\r  ${Math.min(i + 4, jobs.length)} / ${jobs.length} 묶음`);
  }
  console.log();

  // 거르기: 시험 문장·시험 장소, 같은 문장 두 번, 정답 글자가 문장에 없는 것 (태깅 모델이 배울 수 없다)
  const test = new Set((await readFile(join(ROOT, "data", "labels", "parse_queries.csv"), "utf8"))
    .trim().split("\n").slice(1).map((l) => l.split(",")[2]));
  // v2 는 v1 문장을 그대로 앞에 두고 새 문장을 뒤에 붙인다 (v1 에 든 문장과 같으면 중복으로 버린다)
  const v1 = VERSION === "v2"
    ? (await readFile(join(ROOT, "data", "labels", "tag_train.csv"), "utf8")).trim().split("\n").slice(1)
    : [];
  const seen = new Set<string>(v1.map((l) => (l.match(/^[^,]*,[^,]*,("(?:[^"]|"")*"|[^,]*)/)?.[1] ?? "").replace(/^"|"$/g, "")));
  const why: Record<string, number> = { 시험: 0, 중복: 0, 글자없음: 0 };
  const kept = out.filter((r) => {
    const reason = test.has(r.text) || TEST_NAMES.some((n) => r.text.includes(n)) ? "시험"
      : seen.has(r.text) ? "중복"
      : ![r.place, ...r.query.split(/\s+/)].filter(Boolean).every((w) => r.text.includes(w)) ? "글자없음"
      : null;
    seen.add(r.text);
    if (reason) why[reason]++;
    return !reason;
  });

  const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = kept.map((r, i) => [`t${String(v1.length + i + 1).padStart(4, "0")}`, r.kind, r.text, r.place, r.query].map((v) => cell(String(v))).join(","));
  const file = VERSION === "v1" ? "tag_train.csv" : "tag_train_v2.csv";
  await writeFile(join(ROOT, "data", "labels", file), ["id,kind,text,place,query", ...v1, ...lines].join("\n") + "\n");
  console.log(`만든 문장 ${out.length}, 남긴 문장 ${kept.length} (+ v1 ${v1.length}), 버린 이유`, why, `실패 ${failed.length}`, failed.slice(0, 5));
  console.log("토큰", tokens);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
