/**
 * 자연어 검색 v0: Claude 가 문장을 읽고 → 그걸로 의미 검색. 결정 일지 38번.
 *
 * 가장 단순한 버전부터 (사용자 방침): 규칙·칩·분해를 미리 설계하지 않는다.
 *   1. Claude 가 문장을 { 장소, 검색문 } 으로 바꾼다
 *        장소   = 문장에 나온 지명·역·건물 (거리 계산은 의미 검색이 못 하므로 이것만 따로 받는다)
 *        검색문 = 나머지를 가게 소개글에서 의미 검색이 잘 되도록 다듬은 문장
 *   2. 장소 → 좌표 (상가 건물 이름이 같은 곳. 못 찾으면 지금 지도 중심)
 *   3. 그 근처에서 검색문과 뜻이 가까운 가게 (bge-m3 의미 검색 + 근거 문장, vibe.ts)
 *      검색문이 비면("대전역"만 친 경우) 의미 검색을 하지 않고, 그 근처 인증 가게를 전부 가까운 순으로 (결정 41번)
 *   +  이름 검색: 친 글자가 이름에 들어간 가게 (규칙, 인증 없는 가게까지 86만 곳). Claude 와 동시에 돌린다 (결정 43번)
 *      Claude 는 '장충동왕족발'을 장소 '장충동' + '왕족발'로 자른다. 가게 이름은 AI 에 맡기지 않고 글자로 찾는다
 * 써보면서 문제가 보이면 그때 고친다.
 *
 * Claude 는 가게를 찾지 않는다 — 문장을 바꾸기만 하고, 가게는 언제나 DB 에서 나온다 (결정 9번).
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { pool } from "./db.js";
import { type PlaceHit, type SearchHit, searchPlaces, searchStores } from "./search.js";
import { searchVibe, type VibeHit } from "./vibe.js";

// Haiku: 문장 하나를 두 칸으로 나누는 가벼운 일이라 가장 빠르고 싼 모델로 충분하다 (사용자 선택, Opus 의 1/40 가격).
// 환경변수 CLAUDE_MODEL 로 바꿀 수 있다 (예: claude-opus-5-5)
const MODEL = process.env.CLAUDE_MODEL ?? "claude-haiku-5-5";

// 키는 ANTHROPIC_API_KEY 환경변수에서 읽는다 (index.ts 가 프로젝트 루트의 .env 를 불러 둔다).
// 처음 검색할 때 만든다 — import 는 index.ts 가 .env 를 읽기 전에 실행되므로, 여기서 바로 만들면 키를 못 찾는다
let client: Anthropic | null = null;

// Claude 가 돌려줄 모양. 이 모양 밖의 답은 API 가 막아 준다 (구조화 출력)
const Understood = z.object({
  place: z.string().describe("문장에 나온 지명·역·건물·동네 이름 하나. 없으면 빈 문자열"),
  query: z.string().describe("장소를 뺀 나머지 요구를, 가게 소개글에서 찾기 좋은 자연스러운 한국어 문장으로. 요구가 없거나 '맛집'뿐이면 빈 문자열"),
});
export type Understood = z.infer<typeof Understood>;

const SYSTEM = `너는 식당 지도 서비스의 검색창이다. 사용자가 친 문장을 받아서 두 가지로 바꾼다.
- place: 문장에 나온 장소(역, 동네, 건물, 지명) 이름만. 장소가 없으면 빈 문자열.
- query: 장소를 뺀 나머지 요구를, 가게 소개글에서 의미 검색으로 찾기 좋은 문장으로 다듬는다.
  장소 말고 다른 요구가 없거나 "맛집", "식당", "밥집"처럼 아무 가게나 뜻하는 말뿐이면 빈 문자열로 둔다.
가게 이름이나 사실을 지어내지 말고, 사용자가 말한 것만 옮긴다.`;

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
    distance: r.distance, lat: r.lat, lon: r.lon, sources: r.sources, evidence: "",
  }));
}

export interface AskResult {
  understood: Understood;
  place: PlaceHit | null;           // 장소를 지도에서 찾았으면 그 위치
  placeFound: boolean;              // 장소를 말했는데 못 찾았으면 false (지도 중심 기준으로 찾았다는 뜻)
  nameHits: SearchHit[];            // 이름에 친 글자가 들어간 가게 (지도 중심에서 가까운 순). 문장이면 보통 비어 있다
  mode: "near" | "vibe";
  center: { lat: number; lon: number };   // 실제로 찾은 기준점 (장소 또는 지도 중심). 화면이 범위 원을 그린다            // near = 장소만 쳐서 근처 전부, vibe = 검색문으로 의미 검색
  radius: number | null;
  hits: VibeHit[];
  ms: { claude: number; search: number };
}

export async function ask(text: string, lat: number, lon: number): Promise<AskResult> {
  const t0 = Date.now();
  client ??= new Anthropic();
  const byName = searchStores(text, lat, lon).catch((): SearchHit[] => []);   // 기다리지 않고 먼저 시작 (Claude 응답 1~2초 동안 끝난다)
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
  const claudeMs = Date.now() - t0;

  const t1 = Date.now();
  // 같은 이름의 장소가 여러 곳이면(은행동 = 시흥·대전·성남) 지금 보고 있는 지도에서 가장 가까운 곳
  const places = understood.place ? await searchPlaces(understood.place) : [];
  const far = (p: PlaceHit) => (p.lat - lat) ** 2 + ((p.lon - lon) * Math.cos((lat * Math.PI) / 180)) ** 2;
  const place = places.sort((a, b) => far(a) - far(b))[0] ?? null;
  const center = place ? { lat: place.lat, lon: place.lon } : { lat, lon };
  const near = understood.query.trim() === "";
  const nameHits = await byName;
  const named = new Set(nameHits.map((h) => h.storeId));
  // 근처 전부는 장소를 실제로 찾았을 때만. '성심당'처럼 장소로 읽었지만 없는 이름이면, 지도 중심 근처 수백 곳은 엉뚱하다
  // (그런 이름은 보통 가게 이름이라 이름 검색 쪽에 나온다)
  const { radius, hits: found } = near
    ? place ? { radius: NEAR_RADIUS, hits: await nearStores(center.lat, center.lon) } : { radius: null, hits: [] }
    : await searchVibe({ q: understood.query, ...center, certs: [], cats: [] });
  const hits = found.filter((h) => !named.has(h.storeId));   // 이름 검색에 이미 나온 가게는 한 번만
  return {
    understood, place, placeFound: !understood.place || place !== null, nameHits, mode: near ? "near" : "vibe", center, radius, hits,
    ms: { claude: claudeMs, search: Date.now() - t1 },
  };
}
