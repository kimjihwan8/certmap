/**
 * 문장을 나누는 게 나은가: 문장 통째로 의미 검색 vs {장소, 검색문} 으로 나눠서 검색. 결정 일지 60번.
 *
 * 사용: cd apps/server && npx tsx src/split_bench.ts
 * 읽는 것: data/labels/parse_queries.csv, parse_heldout.csv 중 장소와 검색문이 둘 다 있는 문장
 * 쓰는 것: results/split_bench.json (문장마다 두 방식의 상위 10곳과 장소까지 거리)
 *
 * 두 방식:
 *   통째로  문장 전체를 임베딩해 전국 가게 글 7.7만 곳과 비교, 비슷한 순 10곳 (위치를 따로 쓰지 않는다)
 *   나눠서  서비스와 같다 (ask.ts): 장소 → 좌표, 그 근처에서 검색문으로 의미 검색 (searchVibe), 위쪽 10곳
 * 나누기는 정답지의 {장소, 검색문} 을 쓴다 — 태깅 모델이 틀린 몫은 빼고 '나누는 설계' 자체만 비교하려고.
 * 재는 것: 상위 10곳 중 장소에서 5km 안인 가게 비율. 음식이 맞는지는 판정하지 않았다 (결과 예시는 파일에 남긴다)
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { embedQuery, toVectorLiteral } from "@restaurant-map/embed";
import { pool } from "./db.js";
import { searchPlaces } from "./search.js";
import { searchVibe } from "./vibe.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const TOP = 10;
const NEAR = 5000;   // 미터. 서비스의 첫 검색 반경과 같다

const readCsv = async (name: string) => {
  const [head, ...lines] = (await readFile(join(ROOT, "data", "labels", name), "utf8")).trim().split("\n");
  const keys = head.split(",");
  return lines.map((l) => Object.fromEntries(l.split(",").map((v, i) => [keys[i], v])) as Record<string, string>);
};

async function main() {
  const rows = [...await readCsv("parse_queries.csv"), ...await readCsv("parse_heldout.csv")].filter((r) => r.place && r.query);
  const out = [];
  for (const r of rows) {
    // 장소 → 좌표: ask.ts 와 같은 고르기 (1등의 20% 미만인 작은 곳은 빼고, 그중 첫째). 기준 지도 중심이 없어 가게 많은 순 첫째
    const places = await searchPlaces(r.place);
    const place = places.filter((p) => p.stores >= places[0]?.stores * 0.2)[0];
    if (!place) { out.push({ id: r.id, text: r.text, place: r.place, found: false }); continue; }

    // 통째로: 문장 전체 벡터와 전국 가게 글 비교
    const qv = toVectorLiteral(await embedQuery(r.text));
    const whole = (await pool.query(
      `SELECT s.name, s.sgg, round(ST_Distance(s.geom, ST_MakePoint($2, $3)::geography))::int AS distance
       FROM store_texts t JOIN stores s USING (store_id)
       WHERE s.geom IS NOT NULL ORDER BY t.embedding <=> $1::vector LIMIT ${TOP}`,
      [qv, place.lon, place.lat],
    )).rows;

    // 나눠서: 서비스 그대로
    const split = (await searchVibe({ q: r.query, lat: place.lat, lon: place.lon, certs: [], cats: [] })).hits
      .slice(0, TOP).map((h) => ({ name: h.name, sgg: h.sgg, distance: h.distance }));

    const near = (hs: { distance: number }[]) => hs.filter((h) => h.distance <= NEAR).length;
    out.push({ id: r.id, text: r.text, place: r.place, query: r.query, found: true,
      whole: { n: whole.length, near: near(whole), hits: whole }, split: { n: split.length, near: near(split), hits: split } });
    console.log(`${r.id} ${r.text.padEnd(24)} 통째로 ${near(whole)}/${whole.length}  나눠서 ${near(split)}/${split.length}`);
  }
  const done = out.filter((o) => o.found) as { whole: { n: number; near: number }; split: { n: number; near: number } }[];
  const rate = (k: "whole" | "split") => done.reduce((s, o) => s + o[k].near, 0) / done.reduce((s, o) => s + o[k].n, 0);
  const summary = { sentences: done.length, notFound: out.length - done.length, wholeNear: rate("whole"), splitNear: rate("split") };
  console.log(summary);
  await writeFile(join(ROOT, "results", "split_bench.json"), JSON.stringify({ summary, sentences: out }, null, 2) + "\n");
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
