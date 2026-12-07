/**
 * 타일 한 장의 크기: 가게를 하나하나 넣을 때 vs 격자로 묶을 때. 결정 일지 27번 (results/tiles.txt) 을 지금 데이터로 다시 잰다.
 *
 * 사용: cd apps/server && npx tsx src/tile_bench.ts
 * 대전역이 든 타일을 확대 수준마다 두 SQL(tiles.ts 의 STORES_SQL·GRID_SQL)로 만들어 바이트 수와 DB 시간을 잰다 (압축 전 MVT).
 * 서비스는 z12 까지 격자, z13 부터 하나하나다.
 */
import { pool } from "./db.js";
import { GRID_SQL, STORES_SQL } from "./tiles.js";

const LON = 127.4335, LAT = 36.3315;   // 대전역
const tileOf = (z: number) => {
  const n = 2 ** z, r = (LAT * Math.PI) / 180;
  return [Math.floor(((LON + 180) / 360) * n), Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)];
};
const kb = (b: number) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)}MB` : `${(b / 1e3).toFixed(1)}KB`);

async function measure(sql: string, z: number, x: number, y: number) {
  await pool.query(sql, [z, x, y]);   // 한 번 데워 두고
  const t = performance.now();
  const { rows } = await pool.query<{ tile: Buffer }>(sql, [z, x, y]);
  return { bytes: rows[0].tile.length, ms: performance.now() - t };
}

console.log("# 대전역이 든 타일 한 장 (압축 전 MVT, DB 시간은 두 번째 실행)\n");
console.log("확대   가게 하나하나          8×8 격자            줄어든 비율");
for (const z of [7, 9, 11, 12]) {
  const [x, y] = tileOf(z);
  const a = await measure(STORES_SQL, z, x, y), b = await measure(GRID_SQL, z, x, y);
  console.log(`z${String(z).padEnd(4)} ${kb(a.bytes).padStart(8)} ${a.ms.toFixed(0).padStart(5)}ms    ${kb(b.bytes).padStart(7)} ${b.ms.toFixed(0).padStart(4)}ms    1/${Math.round(a.bytes / b.bytes).toLocaleString()}`);
}
await pool.end();
