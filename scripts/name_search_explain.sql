-- 이름 검색 '딤섬': pg_trgm(예전) vs pg_bigm(지금) 쿼리 계획과 시간. 결정 일지 57번.
-- 사용: docker exec -i restaurant-map-db-1 psql -U map -d restaurant_map -q < scripts/name_search_explain.sql
-- 예전 상태는 트랜잭션 안에서 만든다: pg_bigm 색인을 지우고 pg_trgm 색인을 만들어 잰 뒤 ROLLBACK 으로 되돌린다 (DB 는 그대로)
-- 쿼리는 서비스(search.ts searchStores)와 같은 모양: 이름에 든 가게를 지도 중심(대전역)에서 가까운 순 15곳. 시간 제한은 걸지 않았다
\pset footer off

\echo '=== 1) 예전: pg_trgm 색인 (두 글자는 조각을 못 만들어 색인을 못 쓴다) ==='
BEGIN;
DROP INDEX stores_bigm_idx;
CREATE INDEX tmp_trgm_idx ON stores USING gin (search_text gin_trgm_ops);
\o /dev/null
SELECT store_id FROM stores, (SELECT ST_MakePoint(127.4335, 36.3315)::geography AS center) c
WHERE search_text LIKE '%딤섬%' AND geom IS NOT NULL ORDER BY geom <-> center LIMIT 15;
\o
EXPLAIN (ANALYZE, COSTS OFF)
SELECT store_id FROM stores, (SELECT ST_MakePoint(127.4335, 36.3315)::geography AS center) c
WHERE search_text LIKE '%딤섬%' AND geom IS NOT NULL ORDER BY geom <-> center LIMIT 15;
ROLLBACK;

\echo ''
\echo '=== 2) 지금: pg_bigm 색인 ==='
\o /dev/null
SELECT store_id FROM stores, (SELECT ST_MakePoint(127.4335, 36.3315)::geography AS center) c
WHERE search_text LIKE '%딤섬%' AND geom IS NOT NULL ORDER BY geom <-> center LIMIT 15;
\o
EXPLAIN (ANALYZE, COSTS OFF)
SELECT store_id FROM stores, (SELECT ST_MakePoint(127.4335, 36.3315)::geography AS center) c
WHERE search_text LIKE '%딤섬%' AND geom IS NOT NULL ORDER BY geom <-> center LIMIT 15;
