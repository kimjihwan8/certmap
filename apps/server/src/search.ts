/**
 * 상호 검색. 치는 동안 사이드바 목록이 바로 바뀐다. 결정 일지 28·29·57번.
 *
 * 이름에 검색어가 들어간 가게를 지도 중심에서 가까운 순으로 몇 개만. 쿼리는 하나이고, 처리 순서는 Postgres 가 고른다:
 *   - 흔한 단어('카페' 2.7만 곳): 위치 색인이 가까운 곳부터 꺼내 이름을 확인하다가 LIMIT 개가 차면 멈춘다
 *   - 드문 단어('딤섬' 35곳): pg_bigm 색인(두 글자 조각)으로 든 가게만 바로 모아 거리순 정렬
 *   전에는 pg_trgm(세 글자 조각)이라 두 글자는 위치 색인 방식밖에 없었고, '딤섬'은 전국을 거의 다 꺼내 보다가
 *   시간 제한에 걸려 0곳이었다 (결정 57번). 지금은 최악도 수십 ms 다. 시간 제한은 혹시 모를 경우를 위해 남겨 둔다.
 */
import { pool } from "./db.js";

export interface SearchHit {
  storeId: string;
  name: string;
  branch: string | null;
  category: string | null;
  sgg: string | null;
  distance: number;          // 지도 중심에서 미터
  lat: number;               // 사이드바 목록과 함께 지도에도 결과를 찍는다
  lon: number;
  certCount: number;         // 0 = 공공 인증 없음
  sources: string[];         // 실린 인증 원본 이름들
}

const LIMIT = 15;           // 사이드바 목록 한 화면 분량
const TIMEOUT_MS = 300;      // 드문 단어가 0.75초까지 걸린 적이 있다 (결정 28번). 자동완성은 늦으면 의미가 없다

/** 검색어를 search_text 와 같은 모양으로: 소문자, 띄어쓰기 없음. LIKE 의 특수문자(% _ \)는 글자 그대로 찾도록 막는다. */
function toPattern(q: string): string {
  const text = q.toLowerCase().replace(/\s+/g, "");
  return "%" + text.replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";
}

export async function searchStores(q: string, lat: number, lon: number): Promise<SearchHit[]> {
  if (q.replace(/\s+/g, "").length === 0) return [];
  const client = await pool.connect();
  let broken: Error | undefined;   // ROLLBACK 까지 실패한 연결이면 풀에 돌려놓지 않고 버린다
  try {
    // 이 연결의 이번 트랜잭션에만 시간 제한을 건다 (다른 쿼리에는 영향 없음)
    await client.query("BEGIN");
    await client.query(`SET LOCAL statement_timeout = ${TIMEOUT_MS}`);
    const { rows } = await client.query(
      `SELECT store_id, name, branch, cat_small, sgg, cert_count, lat, lon,
              round(ST_Distance(geom, center))::int AS distance,
              array(SELECT DISTINCT source FROM certs ct WHERE ct.store_id = stores.store_id ORDER BY 1) AS sources
       FROM stores, (SELECT ST_MakePoint($3, $2)::geography AS center) c
       WHERE search_text LIKE $1 AND geom IS NOT NULL   -- 좌표 없는 가게(지오코딩 대기)는 지도에 띄울 수 없어 뺀다
       ORDER BY geom <-> center
       LIMIT ${LIMIT}`,
      [toPattern(q), lat, lon],
    );
    await client.query("COMMIT");
    return rows.map((r) => ({
      storeId: r.store_id, name: r.name, branch: r.branch, category: r.cat_small, sgg: r.sgg,
      distance: r.distance, lat: r.lat, lon: r.lon, certCount: r.cert_count, sources: r.sources,
    }));
  } catch (err) {
    // 연결이 끊겨 ROLLBACK 도 실패하면, 원래 오류를 가리지 않고 그 연결을 풀에 돌려놓지 않는다 (QA, 결정 65번)
    await client.query("ROLLBACK").catch((e: Error) => { broken = e; });
    // 시간 초과(57014)면 오류 대신 빈 결과. 자동완성 하나 못 보여주는 것보다 화면이 멈추는 게 더 나쁘다
    if ((err as { code?: string }).code === "57014") return [];
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * 친 글자가 가게 이름인지 (규칙). 결정 일지 66번.
 * 이름에 검색어가 든 가게 중, 이름이 검색어와 정확히 같은 가게가 5% 이상이면 가게 이름으로 본다.
 *   가게 이름: 스타벅스 94%, 명랑핫도그 40%, 장충동왕족발 23%, 성심당 17%, 빽다방 5.7%
 *   업종·음식: 카페 0.4%, 맛집 1.8%, 짜장면 3.9%, 국밥·치킨·칼국수 0.1% 이하
 *   장소: 해운대 3.2%, 명동 1.0%, 대전역·성수동 0%
 * 입력 82개 중 틀린 것: '중국집'(46%, 이름이 그냥 '중국집'인 가게가 57곳)을 가게 이름으로 본다.
 * 이름이 데이터에 없거나('을지면옥') 지점명까지 이름에 붙어 있는('맥도날드' 정확히 같은 이름 0곳) 가게는 못 알아본다.
 * '카페'처럼 흔한 단어는 2.7만 곳을 다 세지 않는다: 5% 를 넘으려면 '정확히 같은 수 × 20'곳 안에 끝나야 하므로 거기까지만 센다
 */
const NAME_RATIO = 0.05;
export async function looksLikeStoreName(q: string): Promise<boolean> {
  const text = q.toLowerCase().replace(/\s+/g, "");
  if (text.length < 2) return false;
  const { rows: [{ exact }] } = await pool.query(
    "SELECT count(*)::int AS exact FROM stores WHERE replace(lower(name), ' ', '') = $1",
    [text],
  );
  if (exact === 0) return false;
  const cap = Math.floor(exact / NAME_RATIO);
  const { rows: [{ contains }] } = await pool.query(
    "SELECT count(*)::int AS contains FROM (SELECT 1 FROM stores WHERE search_text LIKE $1 LIMIT $2) t",
    [toPattern(q), cap + 1],
  );
  return contains <= cap;
}

/**
 * 장소 찾기: 상가 가게 데이터에서 이름이 검색어와 정확히 같은 곳 (규칙). 결정 일지 11·41·53번.
 * 좌표는 그렇게 찾은 가게들의 평균. LLM 이나 지도 API 에 묻지 않고 우리 데이터에서 찾는다.
 * 어느 칸을 보나 (사용자 제안으로 3~5를 더했다. 결정 53번):
 *   1. 건물 이름  '대전역' → 대전역 건물의 가게들
 *   2. 법정동      '연남동', '성수동'(1가·2가를 묶어서), '을지로3가'(그대로)
 *   3. 지점명      '홍대' → 지점명이 '홍대점'인 가게들. 가게들이 스스로 붙인 동네 이름이라 별칭('홍대', '서면')을 안다
 *   4. 도로명      '동성로' → 동성로·동성로길 위의 가게들
 *   5. 시군구      '강릉' → 강릉시 가게 전체
 * '정확히 같은' 이름만 쓰는 이유: '대전역'이 들어간 이름으로 찾으면 '서대전역코아루써밋' 같은 아파트가 섞인다.
 * 같은 이름이 여러 곳이면(은행동 = 대전 중구, 성남 중원구) 가게가 많은 곳부터. 치는 동안 목록에 다 보여서 고를 수 있다.
 * 모르는 것: 가게 데이터 어디에도 없는 별칭·관광지('황리단길')는 못 찾는다
 */
export interface PlaceHit {
  name: string;
  sgg: string | null;
  lat: number;
  lon: number;
  stores: number;            // 그 건물·동에 있는 가게 수 (같은 이름이 여러 곳이면 큰 곳 먼저)
  how: "건물" | "동" | "지점명" | "도로명" | "시군구";   // 어느 칸에서 찾았나
}

export async function searchPlaces(q: string): Promise<PlaceHit[]> {
  const text = q.replace(/\s+/g, "");
  if (text.length < 2) return [];
  // 칸마다 따로 찾아 합친다. 칸마다 색인이 있어서(transform.sql) 각각 1ms 안쪽이다.
  // 한 번에 훑으며 CASE 로 고르면 색인을 못 써서 165ms 걸렸다
  const part = (how: string, where: string, name = "$1") => `
    SELECT ${name} AS name, concat_ws(' ', sido, sgg) AS sgg, avg(lat) AS lat, avg(lon) AS lon, count(*)::int AS stores, '${how}' AS how
    FROM stores WHERE ${where} AND lat IS NOT NULL GROUP BY sido, sgg`;
  const { rows } = await pool.query(
    `SELECT * FROM (${[
      part("건물", "replace(bldg_name, ' ', '') = $1 AND bldg_name IS NOT NULL", "min(bldg_name)"),
      part("동", "regexp_replace(dong, '[0-9]+가$', '') = $1 AND dong IS NOT NULL"),
      part("동", "dong = $1 AND dong IS NOT NULL AND dong ~ '[0-9]+가$'"),   // '을지로3가'처럼 가까지 친 것 (위와 겹치지 않게)
      part("지점명", "replace(branch, ' ', '') IN ($1 || '점', $1) AND branch IS NOT NULL"),
      part("도로명", "split_part(road_key, '|', 2) IN ($1, $1 || '로', $1 || '길') AND road_key IS NOT NULL"),
      part("시군구", "split_part(sgg, ' ', 1) IN ($1 || '시', $1 || '군', $1 || '구') AND sgg IS NOT NULL"),
    ].join(" UNION ALL ")}) p ORDER BY stores DESC LIMIT 3`,
    [text],
  );
  return rows.map((r) => ({ name: r.name, sgg: r.sgg, lat: r.lat, lon: r.lon, stores: r.stores, how: r.how }));
}
