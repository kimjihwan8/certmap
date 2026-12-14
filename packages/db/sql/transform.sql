-- staging(CSV 그대로, 전부 글자) → 서비스용 표(stores, certs). load.ts 가 schema.sql 다음에 실행한다.
--
-- staging 표는 CSV 머리줄의 열 이름 그대로다:
--   staging.sangga      상가 277만 (prep_sangga.py)
--   staging.certs       인증 (prep_certs.py, 6종)
--   staging.matches     1단계 판정 상세: 후보를 찾은 건물 키 (match_all.py)
--   staging.cert_store  모든 인증의 최종 가게 번호 (match_stage2.py)
--   staging.new_stores  상가에 없어 인증으로 만든 가게 (match_stage2.py)
--
-- CSV 의 빈 칸은 COPY 가 처음부터 NULL 로 넣는다 (빈 글자 '' 가 아니다).
-- 그래서 'x = 값' 비교는 빈 칸이면 NULL 이 된다 → true/false 가 꼭 필요한 열은 COALESCE 로 false 를 준다.

-- 1-1. 상가 가게: 음식점 전부 + 음식점이 아니어도 인증이 붙은 가게
--      음식점만 먼저 거르면 상가 업종이 잘못 적힌 인증 식당이 빠진다 (결정 6·12번). 그래서 매칭 결과로 한 번 더 살린다.
--      dong: 지번 건물 키 '시도|법정동|번지'의 가운데 칸 (상가에 없는 가게는 빈칸)
INSERT INTO stores (store_id, origin, name, branch, name_norm, cat_large, cat_mid, cat_small,
                    sido, sgg, dong, road_key, bldg_name, floor, lat, lon, coord_source, is_food)
SELECT s.store_id, 'sangga', s.name_raw, s.branch_raw, s.name_norm,
       s.cat_large, s.cat_mid, s.cat_small, s.sido, s.sgg, nullif(split_part(s.jibun_key, '|', 2), ''),
       s.road_key, s.bldg_name, s.floor,
       s.lat::double precision, s.lon::double precision, 'sangga',
       COALESCE(s.cat_large = '음식', false)
FROM staging.sangga s
WHERE s.cat_large = '음식'
   OR s.store_id IN (SELECT store_id FROM staging.cert_store WHERE stage = '1');

-- 1-2. 상가에 없는 가게 (2단계에서 만든 새 가게)
--      is_food: 백년가게만 원본에서 음식점을 거르지 못했다(업종 열이 없음). 다른 소스가 하나라도 있으면 음식점이다.
INSERT INTO stores (store_id, origin, name, branch, name_norm, sido, sgg, road_key,
                    lat, lon, coord_source, is_food)
SELECT n.store_id, 'cert', n.name, n.branch, n.name_norm, n.sido, n.sgg, n.road_key,
       n.lat::double precision, n.lon::double precision, n.coord_source,
       CASE WHEN n.sources = '백년가게' THEN NULL ELSE true END
FROM staging.new_stores n;

-- 2. 인증: 최종 가게 번호(cert_store)와 1단계 상세(matches)를 붙여 넣는다
INSERT INTO certs (cert_id, store_id, source, name, branch, addr, sido, sgg, tel, food, menu,
                   cert_date, valid_to, license_no, since_year, lat, lon, is_chain,
                   match_stage, match_reason, match_found_by)
SELECT c.cert_id, cs.store_id, c.source, c.name_raw, c.branch,
       c.addr_raw, c.sido, c.sgg_city, c.tel,
       c.food_raw, c.menu,
       c.cert_date::date, c.valid_to::date,
       c.license_no, c.since_year::smallint,
       c.lat::double precision, c.lon::double precision,
       COALESCE(c.is_chain = '1', false),
       cs.stage::smallint, cs.how, m.found_by
FROM staging.certs c
JOIN staging.cert_store cs USING (cert_id)
JOIN staging.matches m USING (cert_id);

-- 3. 체크 열과 cert_count 를 certs 에서 계산해 채운다
--    가게마다 붙은 소스 목록을 배열로 모은 뒤('모범음식점' = ANY(배열)), 배열 길이를 cert_count 로 쓴다.
UPDATE stores s SET
    mobum      = '모범음식점'   = ANY(a.sources),
    good_price = '착한가격업소' = ANY(a.sources),
    baengnyeon = '백년가게'     = ANY(a.sources),
    tour       = '관광공사'     = ANY(a.sources),
    hygiene    = '식품안심업소' = ANY(a.sources),
    ansim      = '안심식당'     = ANY(a.sources),
    cert_count = cardinality(a.sources)
FROM (SELECT store_id, array_agg(DISTINCT source) AS sources FROM certs GROUP BY store_id) a
WHERE s.store_id = a.store_id;

-- 3-2. 관광공사 상세: 인증 표에 있는 관광공사 인증만 (10/22 목록 뒤에 생긴 가게는 인증 표에 아직 없다)
INSERT INTO tour_details (cert_id, store_id, overview, first_menu, menus, parking, open_time, rest_day, license_no)
SELECT t.cert_id, c.store_id, t.overview, t.first_menu, t.menus, t.parking, t.open_time, t.rest_day, t.license_no
FROM staging.tour_detail t JOIN certs c USING (cert_id);

-- 3-3. 의미 검색 문서: 인증 가게마다 '이름. 업종. 인증. 메뉴. (소개글)' 한 덩어리. 결정 일지 39번.
--      전에는 소개글이 있는 가게(관광공사, 약 1천 곳)만 문서가 있어서, "국밥집"을 찾아도 소개글 있는 카페가 나왔다.
--      소개글이 없는 가게도 이름·업종·인증·메뉴만으로 한 줄을 만들어 준다 — 의미 검색은 글자가 있어야 찾을 수 있다.
--      메뉴를 넣는 이유: "물회", "어탕국수"처럼 메뉴로 찾을 때도 걸리게. 한 가게에 같은 소스 인증이 둘이면 이어 붙인다
--      (빈칸은 concat_ws 가 건너뛴다. 원본 업종(food)은 상가 업종이 없는 가게(origin='cert')에만 쓴다)
--      인증은 이름 대신 뜻으로 적는다: 이름 그대로 넣었더니 "아이랑", "해장" 같은 말이 '안심식당'·'식품안심업소'의
--      '안심'에 끌려가 그 인증 가게만 나왔다 (결정 일지 40번). 인증으로 거르는 일은 칩이 한다
WITH c AS (
  SELECT store_id,
         string_agg(DISTINCT CASE source
           WHEN '모범음식점'   THEN '지자체가 지정한 모범음식점'
           WHEN '착한가격업소' THEN '가격이 저렴한 착한가격업소'
           WHEN '백년가게'     THEN '30년 넘게 이어 온 오래된 가게'
           WHEN '관광공사'     THEN '한국관광공사가 소개한 음식점'
           WHEN '식품안심업소' THEN '위생 등급을 받은 곳'
           WHEN '안심식당'     THEN '덜어 먹기와 수저 위생을 지키는 곳'
           ELSE source END, ', ') AS sources,
         string_agg(DISTINCT food, ', ')   AS foods,
         string_agg(DISTINCT menu, ', ')   AS menus
  FROM certs GROUP BY store_id
), t AS (
  SELECT store_id,
         string_agg(concat_ws('. ', nullif(concat_ws(', ', first_menu, menus), ''), overview), ' ') AS tour_text
  FROM tour_details WHERE overview IS NOT NULL GROUP BY store_id
)
INSERT INTO store_texts (store_id, text)
SELECT s.store_id,
       concat_ws('. ',
         s.name,
         coalesce(nullif(concat_ws(' ', s.cat_mid, s.cat_small), ''), c.foods),
         c.sources,
         '메뉴 ' || c.menus,
         t.tour_text)
FROM stores s JOIN c USING (store_id) LEFT JOIN t USING (store_id)
WHERE s.cert_count > 0;

-- 4. 색인: 데이터를 다 넣은 뒤에 만든다 (넣기 전에 만들면 행마다 색인을 고쳐서 느리다)
CREATE INDEX stores_geom_idx ON stores USING gist (geom);           -- "이 좌표 반경 1km 안" 을 빠르게
-- 벡터 타일용: 인증 가게만 담은 부분 색인 (기본 지도는 인증 가게만 그린다. 결정 27번)
CREATE INDEX stores_tile_idx ON stores USING gist (geom_3857) WHERE cert_count > 0;
CREATE INDEX stores_cert_idx ON stores (cert_count) WHERE cert_count > 0;  -- 인증 가게만 고를 때
CREATE INDEX certs_store_idx ON certs (store_id);                   -- 가게 상세 화면에서 인증 목록 찾기
-- 상호 검색 (LIKE '%딤섬%'). pg_bigm = 두 글자 조각 색인 (결정 57번). 전에 쓴 pg_trgm 은 세 글자 조각이라 두 글자 검색에 못 썼다.
-- 이 색인이 있으면 Postgres 가 드문 단어는 이 색인으로, 흔한 단어는 위치 색인으로 '가까운 순 꺼내기'를 알아서 고른다
CREATE INDEX stores_bigm_idx ON stores USING gin (search_text gin_bigm_ops);
-- 상호명 판단 ('성심당'이 가게 이름인지). search.ts 의 looksLikeStoreName 과 식이 같아야 색인을 쓴다 (결정 66번)
CREATE INDEX stores_name_idx ON stores (replace(lower(name), ' ', ''));
CREATE INDEX stores_bldg_idx ON stores (replace(bldg_name, ' ', '')) WHERE bldg_name IS NOT NULL;  -- 장소 검색 ('대전역' = 건물 이름)
-- 장소 검색 ('은행동' = 동 이름). '성수동1가'·'성수동2가'는 '성수동'으로 묶어 찾는다 (search.ts 와 같은 식이어야 색인을 쓴다)
CREATE INDEX stores_dong_idx ON stores (regexp_replace(dong, '[0-9]+가$', '')) WHERE dong IS NOT NULL;
-- 장소 검색에 더한 칸들 (결정 53번). 식이 search.ts 와 글자까지 같아야 색인을 쓴다 (없으면 87만 곳을 다 훑어 0.7ms → 165ms)
CREATE INDEX stores_dong_raw_idx ON stores (dong) WHERE dong IS NOT NULL;                                -- '을지로3가'처럼 가까지 친 동
CREATE INDEX stores_branch_idx ON stores (replace(branch, ' ', '')) WHERE branch IS NOT NULL;           -- '홍대' = 지점명 '홍대점'
CREATE INDEX stores_road_idx ON stores (split_part(road_key, '|', 2)) WHERE road_key IS NOT NULL;      -- '동성로' = 도로명
CREATE INDEX stores_sgg_idx ON stores (split_part(sgg, ' ', 1)) WHERE sgg IS NOT NULL;                 -- '강릉' = 강릉시

-- 5. 다 옮겼으니 staging 을 지우고, 통계를 갱신한다 (Postgres 가 쿼리 계획을 잘 세우도록)
DROP SCHEMA staging CASCADE;
ANALYZE stores;
ANALYZE certs;
