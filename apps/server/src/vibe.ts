/**
 * 의미 검색: "분위기 좋은", "닭갈비 파는 곳"처럼 칩으로 못 읽는 말을 가게 글에서 찾는다. 결정 일지 33·37·39·41번.
 *
 * 1. 검색어 → 벡터 (packages/embed, bge-m3 — DB 의 가게 글 벡터와 같은 모델)
 * 2. 기준점 근처에서 비슷한 정도(코사인 유사도)가 MIN_SIM 이상인 곳을 전부, 비슷한 순으로
 *    (몇 곳만 자르지 않는다 — 사용자 결정. 대신 기준 점수로 엉뚱한 곳을 뺀다. 근처에 너무 적으면 범위를 넓힌다)
 * 2-1. 검색문 낱말이 모두 글자 그대로 든 가게는 점수가 낮아도 넣고 맨 위에 둔다 (결정 일지 46번, 하이브리드 검색)
 * 3. 이유: 가게마다 글의 어느 조각(이름·업종·인증·메뉴·소개글)이 걸렸는지 보여준다 (결정 일지 45번)
 *    - 검색문 낱말이 글자 그대로 든 조각이 있으면 그것 (계산이 거의 없다)
 *    - 없으면 조각들을 임베딩해 검색어와 가장 가까운 조각 (위쪽 EMBED_TOP 곳까지. 다 하면 느리다)
 *    틀린 결과도 섞인다. 이유를 숨기지 않고 보여주면 "이름 때문에 잘못 걸렸구나"까지 사용자가 판단할 수 있다
 *
 * 글이 있는 가게(인증 가게 7.8만 곳)만 걸린다. 인증 없는 가게는 이 검색으로 찾을 수 없다 (결정 39번).
 * 칩을 골랐으면 그 조건을 모두 만족하는 가게 안에서만 찾는다 ("분위기 좋은 국밥집" → 국밥집 중에서 분위기).
 */
import { embedPassages, embedQuery, toVectorLiteral } from "@restaurant-map/embed";
import { pool } from "./db.js";
import { CERT_SQL, type CertFilter } from "./find.js";

export interface VibeHit {
  storeId: string;
  name: string;
  branch: string | null;
  category: string | null;
  sgg: string | null;
  distance: number;
  lat: number;
  lon: number;
  sources: string[];
  why: Why | null;           // 왜 걸렸나. 못 구하면(아래쪽 가게) null
}

/** 가게 글에서 걸린 조각. kind = 조각 종류, how = 글자가 같아서 / 뜻이 비슷해서 */
export interface Why {
  kind: "이름" | "업종" | "인증" | "메뉴" | "소개글";
  text: string;
  how: "글자" | "뜻";
}

// 기준 점수: 검색문 6개로 순위별 점수를 재 보고 정했다 (결정 41번). 칼국수는 0.6 위가 거의 다 칼국수집,
// 카페는 0.6 위가 다 카페였다. 검색문마다 맞는 점수가 달라서 완벽하지 않다 (닭갈비는 0.6 위에 돼지갈비가 섞인다)
const MIN_SIM = 0.6;
const MAX_HITS = 300;                  // 기준을 넘는 곳이 아주 많을 때(카페 등) 화면이 버티는 만큼만
const EMBED_TOP = 30;                  // 글자로 못 찾은 가게 중 위쪽 몇 곳까지 조각을 임베딩하나 (다 하면 수십 초 걸린다)
const MIN_RESULTS = 3;
const RADII = [5000, 20000, 60000];   // 이 안에 MIN_RESULTS 곳이 안 되면 넓힌다. 그래도 없으면 전국
const MAX_PIECES = 12;                 // 가게 하나에서 이유 후보로 볼 조각 수 (소개글이 길면 임베딩이 느려진다)

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);   // 길이 1 벡터끼리는 내적 = 코사인

// 가게 글에 규칙으로 붙인 인증 문구 (transform.sql 3-3 과 같아야 한다). 조각이 이 문구로만 되어 있으면 '인증' 조각이다
const CERT_PHRASES = new Set(["지자체가 지정한 모범음식점", "가격이 저렴한 착한가격업소", "30년 넘게 이어 온 오래된 가게",
  "한국관광공사가 소개한 음식점", "위생 등급을 받은 곳", "덜어 먹기와 수저 위생을 지키는 곳"]);

type Piece = { kind: Why["kind"]; text: string };

/**
 * 가게 글 → 종류가 붙은 조각들. 글은 transform.sql 3-3 이 '이름. 업종. 인증. 메뉴 …. 소개글' 순서로 이어 붙인 것이라
 * 마침표 뒤에서 자르고 자리·모양으로 종류를 붙인다 (업종이 없는 가게는 두 번째 조각이 인증이나 메뉴다)
 */
function pieces(text: string, name: string): Piece[] {
  return text.split(/(?<=[.!?])\s+/).map((t) => t.trim()).filter(Boolean).slice(0, MAX_PIECES).map((t, i): Piece => {
    const bare = t.replace(/\.$/, "");
    if (i === 0 && bare === name) return { kind: "이름", text: bare };
    if (bare.split(", ").every((p) => CERT_PHRASES.has(p))) return { kind: "인증", text: bare };
    if (bare.startsWith("메뉴 ")) return { kind: "메뉴", text: bare.slice(3) };
    if (i === 1) return { kind: "업종", text: bare.replace(/\s+/g, " ") };
    return { kind: "소개글", text: bare };
  });
}

// 어디에나 들어가는 말은 글자 비교에서 뺀다 ("좋은 재료"의 '좋은'이 "분위기 좋은"의 이유가 되면 엉뚱하다)
const STOP = new Set(["좋은", "맛있는", "맛집", "근처", "주변", "식당", "가게", "있는", "파는", "하는"]);

/** 검색문 → 글자로 비교할 낱말들. '국밥집' 은 '국밥' 으로 찾는다 */
export const wordsOf = (q: string) =>
  q.split(/\s+/).filter((w) => !STOP.has(w)).map((w) => w.replace(/집$/, "")).filter((w) => w.length >= 2);

/** 검색문 낱말이 글자 그대로 든 조각 (낱말이 가장 많이 든 것) */
function literal(ps: Piece[], q: string): Piece | null {
  const words = wordsOf(q);
  let best: Piece | null = null, bestN = 0;
  for (const p of ps) {
    const n = words.filter((w) => p.text.includes(w)).length;
    if (n > bestN) [best, bestN] = [p, n];
  }
  return best;
}

export async function searchVibe(p: {
  q: string; lat: number; lon: number; certs: CertFilter[]; cats: string[];
}): Promise<{ radius: number | null; hits: VibeHit[] }> {
  const qv = await embedQuery(p.q);
  const params: unknown[] = [toVectorLiteral(qv), p.lon, p.lat];
  const add = (v: unknown) => `$${params.push(v)}`;
  // 칩 조건: 고른 것을 모두 만족해야 한다 (조건 검색과 달리 여기서는 거르기 — 근거 문장으로 보여줄 목록이 짧아서)
  const chipFilter = [
    ...p.certs.map((c) => `AND ${CERT_SQL[c]}`),
    ...(p.cats.length ? [`AND s.cat_small = ANY(${add(p.cats)})`] : []),
  ].join(" ");
  // 글자 포함 (하이브리드 검색, 결정 일지 46번): 검색문 낱말이 '모두' 글자 그대로 든 가게는 점수가 기준 아래여도 넣고 맨 위에 둔다.
  // "국밥"처럼 낱말 하나뿐인 검색문은 점수가 낮게 나와(대전역 근처 1등 0.593) 기준만 쓰면 근처 국밥집이 하나도 안 걸렸다.
  // '하나라도'가 아니라 '모두': "분위기 좋은 국밥"에서 '분위기'만 든 가게까지 끌려오지 않게
  const words = wordsOf(p.q);
  const likes = words.length ? add(words.map((w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`)) : null;
  const lit = likes ? `t.text LIKE ALL(${likes}::text[])` : "false";
  const radiusParam = `$${params.length + 1}`;   // 반경은 맨 뒤에 붙인다 (전국 검색에서는 안 쓴다)
  const sql = (withinRadius: boolean) => `
    SELECT s.store_id, s.name, s.branch, s.cat_mid, s.cat_small, s.sgg, s.lat, s.lon, t.text,
           round(ST_Distance(s.geom, c.g))::int AS distance,
           array(SELECT DISTINCT source FROM certs ct WHERE ct.store_id = s.store_id ORDER BY 1) AS sources
    FROM store_texts t JOIN stores s USING (store_id), (SELECT ST_MakePoint($2, $3)::geography AS g) c
    WHERE s.geom IS NOT NULL ${chipFilter} ${withinRadius ? `AND ST_DWithin(s.geom, c.g, ${radiusParam})` : ""}`;
  // 유사도를 반경 안의 모든 가게에 대해 정확히 잰 뒤 기준으로 거른다.
  // MATERIALIZED: 유사도를 먼저 전부 잰 다음에 거르고 정렬하게 순서를 고정한다. 벡터 색인(HNSW)을 다시 만들어도
  // Postgres 가 그 색인으로 40곳 남짓만 꺼내 잘리는 일이 없게 (결정 59번에서 색인은 지웠다). 반경 안 가게는 수천 곳이라 다 재도 빠르다
  const ranked = (withinRadius: boolean) => `
    WITH c AS MATERIALIZED (${sql(withinRadius).replace("t.text,", `t.text, 1 - (t.embedding <=> $1::vector) AS sim, ${lit} AS lit,`)})
    SELECT * FROM c WHERE lit OR sim >= ${MIN_SIM} ORDER BY lit DESC, sim DESC LIMIT ${MAX_HITS}`;

  let rows: Record<string, any>[] = [];
  let radius: number | null = null;
  for (const r of RADII) {
    rows = (await pool.query(ranked(true), [...params, r])).rows;
    radius = r;
    if (rows.length >= MIN_RESULTS) break;
  }
  if (rows.length < MIN_RESULTS) {
    rows = (await pool.query(ranked(false), params)).rows;
    radius = null;   // 전국
  }

  // 이유: 먼저 글자로, 못 찾은 가게는 위쪽 EMBED_TOP 곳까지 조각을 한 번에 임베딩해서 (가게마다 따로 부르는 것보다 빠르다)
  const split = rows.map((r) => pieces(r.text, r.name));
  const why: (Why | null)[] = split.map((ps) => {
    const hit = literal(ps, p.q);
    return hit ? { ...hit, how: "글자" } : null;
  });
  const need = rows.map((_, i) => i).filter((i) => !why[i]).slice(0, EMBED_TOP);
  const flat = need.flatMap((i) => split[i].map((x) => x.text));
  const vecs = flat.length ? await embedPassages(flat) : [];
  let k = 0;
  for (const i of need) {
    let bestScore = -1;
    for (const piece of split[i]) {
      const score = dot(qv, vecs[k++]);
      if (score > bestScore) [why[i], bestScore] = [{ ...piece, how: "뜻" }, score];
    }
  }
  const hits = rows.map((r, i) => ({
    storeId: r.store_id, name: r.name, branch: r.branch, category: r.cat_small, sgg: r.sgg,
    distance: r.distance, lat: r.lat, lon: r.lon, sources: r.sources, why: why[i],
  }));
  return { radius, hits };
}
