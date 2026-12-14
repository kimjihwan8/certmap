/**
 * 자연어 검색: 문장을 { 장소, 검색문 } 으로 나누고 → 그걸로 의미 검색. 결정 일지 38·48·52번.
 *
 * 가장 단순한 버전부터 (사용자 방침): 규칙·칩·분해를 미리 설계하지 않는다.
 *   1. 문장을 { 장소, 검색문 } 으로 나눈다. 나누는 쪽은 PARSER 환경변수로 고른다 (결정 48·52번)
 *        tagger (기본) = 태깅 모델 (AI, klue/roberta-base, 서버 안에서 5ms. tagger.ts)
 *        claude        = Claude Haiku (AI, API 로 1~2초)
 *      정확도: 52문제는 둘 다 94.2%, 새 19문장은 태깅 모델 78.9% 대 Claude 57.9%
 *        장소   = 문장에 나온 지명·역·건물 (거리 계산은 의미 검색이 못 하므로 이것만 따로 받는다)
 *        검색문 = 음식·업종·분위기·조건의 핵심 낱말만, 사용자가 쓴 말 그대로 (다듬지 않는다. 결정 47번)
 *   2. 장소 → 좌표 (상가 건물 이름이 같은 곳. 못 찾으면 지금 지도 중심)
 *   3. 그 근처에서 검색문과 뜻이 가까운 가게 (bge-m3 의미 검색 + 근거 문장, vibe.ts)
 *      검색문이 비면("대전역"만 친 경우) 의미 검색을 하지 않고, 그 근처 인증 가게를 전부 가까운 순으로 (결정 41번)
 *   0. 그 전에, 친 글자가 가게 이름이면('성심당', '스타벅스') 문장을 나누지 않고 이름 검색만 한다 (규칙, 결정 66번)
 *      태깅 모델은 '성심당'을 장소 '성심' + 검색문 '당'으로, '스타벅스'를 검색문으로 나눠서 의미 검색으로 가 버린다.
 *      가게 이름은 AI 에 맡기지 않고 글자로 찾는다 (결정 43번과 같은 생각)
 *   +  장소만 쳤는데 그 장소를 못 찾으면 가게 이름으로 보고 이름 검색 (규칙, 결정 66번).
 *      전에는 이름 검색을 언제나 같이 돌려 결과를 위아래로 붙였다 (결정 43번). 이제는 경우마다 한 가지만 보여준다
 * 써보면서 문제가 보이면 그때 고친다.
 *
 * 모델은 가게를 찾지 않는다 — 문장을 나누기만 하고, 가게는 언제나 DB 에서 나온다 (결정 9번).
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { pool } from "./db.js";
import { looksLikeStoreName, type PlaceHit, type SearchHit, searchPlaces, searchStores } from "./search.js";
import { tag } from "./tagger.js";
import { searchVibe, type VibeHit } from "./vibe.js";

// Haiku: 문장 하나를 두 칸으로 나누는 가벼운 일이라 가장 빠르고 싼 모델로 충분하다 (사용자 선택, Opus 의 1/40 가격).
// 환경변수 CLAUDE_MODEL 로 바꿀 수 있다 (예: claude-opus-5-5)
const MODEL = process.env.CLAUDE_MODEL ?? "claude-haiku-5-5";

// 문장 나누기를 누가 하나 (결정 48·52번). 기본은 태깅 모델: 수백 배 빠르고 API 비용이 없고, 새 문장도 더 잘 맞혔다.
// Claude 는 비교·되돌리기용으로 남겨 둔다 (PARSER=claude)
const PARSER: "tagger" | "claude" = process.env.PARSER === "claude" ? "claude" : "tagger";

// 키는 ANTHROPIC_API_KEY 환경변수에서 읽는다 (index.ts 가 프로젝트 루트의 .env 를 불러 둔다).
// 처음 검색할 때 만든다 — import 는 index.ts 가 .env 를 읽기 전에 실행되므로, 여기서 바로 만들면 키를 못 찾는다
let client: Anthropic | null = null;

// Claude 가 돌려줄 모양. 이 모양 밖의 답은 API 가 막아 준다 (구조화 출력)
export const Understood = z.object({
  place: z.string().describe("문장에 나온 지명·역·건물·동네 이름 하나. 없으면 빈 문자열"),
  query: z.string().describe("음식·업종·분위기·조건의 핵심 낱말만, 사용자가 쓴 말 그대로. 없으면 빈 문자열"),
});
export type Understood = z.infer<typeof Understood>;

// 결정 47번에서 바꿨다. 전에는 query 를 "의미 검색으로 찾기 좋은 문장으로 다듬으라"고 했더니
// "국밥 맛집 추천", "순대국을 파는 가게"처럼 말을 보태서, 낱말이 모두 들어 있어야 하는 글자 포함 검색(46번)이 줄었다.
// 예시는 시험 문제(parse_queries.csv)에 없는 문장만 쓴다 — 시험 문장을 넣으면 점수가 부풀려진다
export const SYSTEM = `너는 식당 지도 서비스의 검색창이다. 사용자가 친 문장을 두 칸으로 나눈다.

place: 문장에 나온 장소(역, 동네, 건물, 지명, 명소) 이름만. "근처", "앞", "에서" 같은 말은 붙이지 않는다. 없으면 빈 문자열.

query: 원하는 음식·업종·분위기·조건의 핵심 낱말만, 사용자가 쓴 말 그대로 적는다. 다듬거나 말을 보태지 않는다.
- 뺄 것: 위치 말("근처", "주변", "가까운", "쪽"), 부탁하는 말("추천해줘", "알려줘", "있어?", "찾아줘", "먹고 싶어"),
  조사("을", "에서"), 아무 가게나 뜻하는 말("맛집", "식당", "밥집", "곳", "데"), 막연한 칭찬("맛있는", "괜찮은", "잘하는")
- 꾸미는 말은 핵심 낱말로 줄인다: "야경이 보이는 술집" → "야경 술집", "혼술하기 좋은 곳" → "혼술", "주차 되는 횟집" → "주차 횟집"
- 카페, 술집, 빵집, 고깃집처럼 특정 업종을 뜻하는 말은 조건이다. 빼지 않는다.
- 뺄 것을 다 빼고 남는 게 없으면 빈 문자열.

가게 이름이나 사실을 지어내지 않는다.`;

const NEAR_RADIUS = 5000;   // 장소만 쳤을 때 보여줄 범위 (미터)

/** 장소만 쳤을 때: 반경 안 인증 가게 전부, 가까운 순 (의미 검색 결과와 같은 모양으로) */
async function nearStores(lat: number, lon: number): Promise<VibeHit[]> {
  const { rows } = await pool.query(
    `SELECT s.store_id, s.name, s.branch, s.cat_small, s.sgg, s.lat, s.lon,
            round(ST_Distance(s.geom, c.g))::int AS distance,
            array(SELECT DISTINCT source FROM certs ct WHERE ct.store_id = s.store_id ORDER BY 1) AS sources
     FROM stores s, (SELECT ST_MakePoint($2, $1)::geography AS g) c
     WHERE s.cert_count > 0 AND ST_DWithin(s.geom, c.g, $3)
     ORDER BY s.geom <-> c.g`,
    [lat, lon, NEAR_RADIUS],
  );
  return rows.map((r) => ({
    storeId: r.store_id, name: r.name, branch: r.branch, category: r.cat_small, sgg: r.sgg,
    distance: r.distance, lat: r.lat, lon: r.lon, sources: r.sources, why: null,
  }));
}

export interface AskResult {
  understood: Understood;
  parser: "tagger" | "claude";      // 문장을 누가 나눴나 (화면에 보여준다)
  place: PlaceHit | null;           // 장소를 지도에서 찾았으면 그 위치
  placeFound: boolean;              // 장소를 말했는데 못 찾았으면 false (지도 중심 기준으로 찾았다는 뜻)
  nameHits: SearchHit[];            // 이름에 친 글자가 들어간 가게 (장소를 찾았으면 그 장소, 아니면 지도 중심에서 가까운 순). 문장이면 보통 비어 있다
  mode: "name" | "near" | "vibe";
  center: { lat: number; lon: number };   // 실제로 찾은 기준점 (장소 또는 지도 중심). 화면이 범위 원을 그린다            // name = 가게 이름으로 보고 이름 검색만, near = 장소만 쳐서 근처 전부, vibe = 검색문으로 의미 검색
  radius: number | null;
  hits: VibeHit[];
  ms: { parse: number; search: number };   // 문장 나누기 / 검색에 걸린 시간
}

/**
 * 문장 → { 장소, 검색문 }. 검색과 따로 떼어 둔 이유: 다른 방법(작은 모델·규칙)과 같은 시험 문제로 비교하려고 (parse_bench.ts)
 * usage = 들어간·나온 토큰 수 (비용 계산용)
 */
export async function understand(text: string): Promise<{ understood: Understood; usage: { input: number; output: number } }> {
  client ??= new Anthropic();
  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 2000,
    system: SYSTEM,
    // effort low: 문장 하나를 나누는 가벼운 일이라 깊이 생각할 필요가 없다 (응답이 빨라진다)
    output_config: { effort: "low", format: zodOutputFormat(Understood) },
    messages: [{ role: "user", content: text }],
  });
  // 거절되거나 모양이 깨지면, 문장을 그대로 검색문으로 쓴다 (검색이 멈추는 것보다 낫다)
  const understood: Understood =
    response.stop_reason !== "refusal" && response.parsed_output ? response.parsed_output : { place: "", query: text };
  return { understood, usage: { input: response.usage.input_tokens, output: response.usage.output_tokens } };
}

export async function ask(text: string, lat: number, lon: number): Promise<AskResult> {
  const t0 = Date.now();
  const byName = (): Promise<SearchHit[]> => searchStores(text, lat, lon).catch((): SearchHit[] => []);
  const empty: Understood = { place: "", query: "" };
  // 0. 가게 이름이면 문장을 나누지 않는다 ('성심당' → 장소 '성심' + 검색문 '당'이 되는 걸 막는다)
  if (await looksLikeStoreName(text).catch(() => false)) {
    const parseMs = Date.now() - t0;
    const t1 = Date.now();
    const nameHits = await byName();
    return {
      understood: empty, parser: PARSER, place: null, placeFound: true, nameHits, mode: "name", center: { lat, lon }, radius: null, hits: [],
      ms: { parse: parseMs, search: Date.now() - t1 },
    };
  }
  const understood = PARSER === "claude" ? (await understand(text)).understood : await tag(text);
  const parseMs = Date.now() - t0;

  const t1 = Date.now();
  // 같은 이름의 장소가 여러 곳이면(은행동 = 시흥·대전·성남) 지금 보고 있는 지도에서 가장 가까운 곳
  const places = understood.place ? await searchPlaces(understood.place) : [];
  const far = (p: PlaceHit) => (p.lat - lat) ** 2 + ((p.lon - lon) * Math.cos((lat * Math.PI) / 180)) ** 2;
  // 다만 1등의 20%도 안 되는 작은 곳은 뺀다: 지점명·도로명으로 찾으면서(결정 53번) '홍대점'이 몇 곳뿐인 서대문구가
  // 마포구(243곳)보다 지도 중심에 가깝다고 뽑혔다. '은행동'(512·200·168곳)처럼 진짜 여러 곳인 이름은 그대로 가까운 곳
  const big = places.filter((p) => p.stores >= places[0]?.stores * 0.2);   // searchPlaces 는 가게 많은 순
  const place = big.sort((a, b) => far(a) - far(b))[0] ?? null;
  const center = place ? { lat: place.lat, lon: place.lon } : { lat, lon };
  const near = understood.query.trim() === "";
  const ms = () => ({ parse: parseMs, search: Date.now() - t1 });
  // 장소만 쳤는데 못 찾았으면 가게 이름으로 본다 ('딤섬'은 태깅 모델이 장소로 읽는다)
  if (near && understood.place && !place) {
    const nameHits = await byName();
    return { understood, parser: PARSER, place: null, placeFound: true, nameHits, mode: "name", center, radius: null, hits: [], ms: ms() };
  }
  // 근처 전부는 장소를 찾았거나, 장소를 아예 안 말했을 때('맛집 추천해줘' → 장소·검색문 둘 다 없음 → 지도 중심 근처)
  const { radius, hits } = near
    ? { radius: NEAR_RADIUS, hits: await nearStores(center.lat, center.lon) }
    : await searchVibe({ q: understood.query, ...center, certs: [], cats: [] });
  return {
    understood, parser: PARSER, place, placeFound: !understood.place || place !== null, nameHits: [], mode: near ? "near" : "vibe", center, radius, hits,
    ms: ms(),
  };
}
