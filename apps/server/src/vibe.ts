/**
 * 의미 검색: "분위기 좋은", "닭갈비 파는 곳"처럼 칩으로 못 읽는 말을 가게 글에서 찾는다. 결정 일지 33·37·39·41번.
 *
 * 1. 검색어 → 벡터 (packages/embed, bge-m3 — DB 의 가게 글 벡터와 같은 모델)
 * 2. 기준점 근처에서 비슷한 정도(코사인 유사도)가 MIN_SIM 이상인 곳을 전부, 비슷한 순으로
 *    (몇 곳만 자르지 않는다 — 사용자 결정. 대신 기준 점수로 엉뚱한 곳을 뺀다. 근처에 너무 적으면 범위를 넓힌다)
 * 3. 근거 문장: 위쪽 EVIDENCE_TOP 곳의 글을 문장으로 나눠 다시 임베딩하고, 검색어와 가장 가까운 문장을 고른다
 *    틀린 결과도 섞인다. 근거 문장을 보여주면 사용자가 맞는지 직접 판단할 수 있다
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
  evidence: string;          // 검색어와 가장 가까운 문장 (위쪽 EVIDENCE_TOP 곳만. 나머지는 빈칸)
}

// 기준 점수: 검색문 6개로 순위별 점수를 재 보고 정했다 (결정 41번). 칼국수는 0.6 위가 거의 다 칼국수집,
// 카페는 0.6 위가 다 카페였다. 검색문마다 맞는 점수가 달라서 완벽하지 않다 (닭갈비는 0.6 위에 돼지갈비가 섞인다)
const MIN_SIM = 0.6;
const MAX_HITS = 300;                  // 기준을 넘는 곳이 아주 많을 때(카페 등) 화면이 버티는 만큼만
const EVIDENCE_TOP = 10;               // 근거 문장은 위쪽 몇 곳만 (가게마다 문장을 임베딩해야 해서, 다 하면 수십 초 걸린다)
const MIN_RESULTS = 3;
const RADII = [5000, 20000, 60000];   // 이 안에 MIN_RESULTS 곳이 안 되면 넓힌다. 그래도 없으면 전국
const MAX_SENTENCES = 12;              // 가게 하나에서 근거 후보로 볼 문장 수 (너무 길면 임베딩이 느려진다)

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);   // 길이 1 벡터끼리는 내적 = 코사인

// 가게 글에 규칙으로 붙인 인증 문구 (transform.sql 3-3 과 같아야 한다). 근거로 보여줘 봐야 배지와 같은 말이라 뺀다
const CERT_PHRASES = new Set(["지자체가 지정한 모범음식점", "가격이 저렴한 착한가격업소", "30년 넘게 이어 온 오래된 가게",
  "한국관광공사가 소개한 음식점", "위생 등급을 받은 곳", "덜어 먹기와 수저 위생을 지키는 곳", "LX 직원 추천 맛집"]);

/**
 * 가게 글 → 근거 후보 문장들. 마침표 뒤에서 자른다.
 * 빼는 것: 너무 짧은 조각, 맨 앞의 가게 이름, 업종 문장('한식 국수/칼국수'), 인증 문구 — 목록에 이미 보이는 정보라서.
 * 남는 것: 메뉴('메뉴 닭갈비 13000원')와 관광공사 소개글 문장. 남는 게 없으면 근거 없이 보여준다
 */
function sentences(text: string, name: string, category: string): string[] {
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim())
    .filter((s) => {
      const bare = s.replace(/\.$/, "");
      return s.length >= 8 && bare !== name && bare !== category && !bare.split(", ").every((p) => CERT_PHRASES.has(p));
    })
    .slice(0, MAX_SENTENCES);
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
  const radiusParam = `$${params.length + 1}`;   // 반경은 맨 뒤에 붙인다 (전국 검색에서는 안 쓴다)
  const sql = (withinRadius: boolean) => `
    SELECT s.store_id, s.name, s.branch, s.cat_mid, s.cat_small, s.sgg, s.lat, s.lon, t.text,
           round(ST_Distance(s.geom, c.g))::int AS distance,
           array(SELECT DISTINCT source FROM certs ct WHERE ct.store_id = s.store_id ORDER BY 1) AS sources
    FROM store_texts t JOIN stores s USING (store_id), (SELECT ST_MakePoint($2, $3)::geography AS g) c
    WHERE s.geom IS NOT NULL ${chipFilter} ${withinRadius ? `AND ST_DWithin(s.geom, c.g, ${radiusParam})` : ""}`;
  // 유사도를 반경 안의 모든 가게에 대해 정확히 잰 뒤 기준으로 거른다.
  // MATERIALIZED: 'ORDER BY 거리 LIMIT' 모양이면 Postgres 가 HNSW 색인을 쓰는데, 색인은 한 번에 40곳 남짓만 꺼내서
  // 기준을 넘는 곳이 더 있어도 잘린다. 반경 안 가게는 수천 곳이라 다 재도 빠르다
  const ranked = (withinRadius: boolean) => `
    WITH c AS MATERIALIZED (${sql(withinRadius).replace("t.text,", "t.text, 1 - (t.embedding <=> $1::vector) AS sim,")})
    SELECT * FROM c WHERE sim >= ${MIN_SIM} ORDER BY sim DESC LIMIT ${MAX_HITS}`;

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

  // 근거 문장: 고른 가게들의 문장을 한 번에 임베딩해서 (가게마다 따로 부르는 것보다 빠르다) 가게별로 가장 가까운 문장
  const split = rows.map((r, i) => (i < EVIDENCE_TOP ? sentences(r.text, r.name, [r.cat_mid, r.cat_small].filter(Boolean).join(" ")) : []));
  const flat = split.flat();
  const vecs = flat.length ? await embedPassages(flat) : [];
  let k = 0;
  const hits = rows.map((r, i) => {
    let best = "", bestScore = -1;
    for (const s of split[i]) {
      const score = dot(qv, vecs[k++]);
      if (score > bestScore) [best, bestScore] = [s, score];
    }
    return {
      storeId: r.store_id, name: r.name, branch: r.branch, category: r.cat_small, sgg: r.sgg,
      distance: r.distance, lat: r.lat, lon: r.lon, sources: r.sources, evidence: best,
    };
  });
  return { radius, hits };
}
