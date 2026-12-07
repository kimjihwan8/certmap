/**
 * 지도 그리기 방식 비교 (결정 일지 56번). 서비스 화면이 아니라 측정용 페이지다 (bench.html).
 *
 * 같은 인증 가게 7.5만 곳(좌표 있는 곳)을 세 방식으로 그려 비교한다:
 *   markers  가게마다 HTML 마커 — 네이버·카카오 지도 마커와 같은 원리 (마커 하나 = 화면 요소 하나)
 *   geojson  가게 전부를 GeoJSON 한 덩어리로 받아 GPU 로 그린다
 *   tiles    서비스 방식: 보이는 조각만 벡터 타일(MVT)로 받아 GPU 로 그린다. 멀리서는 격자로 묶는다
 * 배경 지도는 뺀다 — 배경 지도를 받는 시간이 섞이면 점 그리는 방식의 차이가 흐려진다.
 *
 * 주소: /bench.html?mode=tiles&view=korea  (view: korea = 전국 z7, daejeon = 대전역 z14)
 * 결과는 window.__bench 에 남긴다 (scripts/map_bench.py 가 읽는다)
 */
import { Map as MapLibre, Marker } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

const q = new URLSearchParams(location.search);
const mode = q.get("mode") ?? "tiles";
const view = q.get("view") ?? "korea";
const VIEWS: Record<string, { center: [number, number]; zoom: number }> = {
  korea: { center: [127.8, 36.2], zoom: 7 },
  daejeon: { center: [127.4335, 36.3315], zoom: 14 },
};
const GRID_MAX_ZOOM = 12;   // 서버 tiles.ts 와 같다

const map = new MapLibre({
  container: "map",
  style: { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#f3f4f6" } }] },
  ...VIEWS[view],
});

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
const idle = () => new Promise<void>((r) => map.once("idle", () => r()));

/** 데이터를 넣고 화면이 다 그려질 때까지 기다린다 */
async function draw() {
  const dot = { "circle-color": "#3d7be0", "circle-radius": 4, "circle-stroke-color": "#fff", "circle-stroke-width": 1 } as const;
  if (mode === "tiles") {
    map.addSource("certs", { type: "vector", tiles: [`${location.origin}/api/tiles/{z}/{x}/{y}`], maxzoom: 16 });
    map.addLayer({ id: "clusters", type: "circle", source: "certs", "source-layer": "clusters", maxzoom: GRID_MAX_ZOOM + 1,
      paint: { ...dot, "circle-radius": ["step", ["get", "n"], 9, 10, 13, 100, 18, 1000, 24] } });
    map.addLayer({ id: "stores", type: "circle", source: "certs", "source-layer": "stores", minzoom: GRID_MAX_ZOOM + 1, paint: dot });
    await idle();
  } else if (mode === "geojson") {
    map.addSource("certs", { type: "geojson", data: "/bench/points.geojson" });
    map.addLayer({ id: "stores", type: "circle", source: "certs", paint: dot });
    await idle();
  } else {
    // 마커: 가게마다 화면 요소(div)를 하나씩 만든다. 지도를 움직이면 요소 7.5만 개의 위치를 매번 다시 잡는다
    const data = await (await fetch("/bench/points.geojson")).json();
    for (const f of data.features) new Marker({ scale: 0.4 }).setLngLat(f.geometry.coordinates).addTo(map);
    // 마커는 지도 캔버스가 아니라 화면 요소라서, 다 붙여도 지도의 'idle' 신호가 다시 오지 않는다 (기다리면 멈춘다).
    // 아래 두 프레임 기다리기에서 브라우저가 요소 7.5만 개를 배치하고 그린다
  }
  await nextFrame();
  await nextFrame();   // 마지막 그리기까지 화면에 반영되게
}

/** 지도를 3초 동안 움직이면서 1초에 화면을 몇 번 다시 그리나 (60 에 가까울수록 부드럽다) */
async function fps(): Promise<number> {
  let frames = 0, running = true;
  const count = () => { frames++; if (running) requestAnimationFrame(count); };
  requestAnimationFrame(count);
  const t = performance.now();
  for (const [dx, dy] of [[300, 0], [0, 200], [-300, 0], [0, -200]]) {
    map.panBy([dx, dy], { duration: 750 });
    await new Promise((r) => setTimeout(r, 750));
  }
  running = false;
  return Math.round((frames / ((performance.now() - t) / 1000)) * 10) / 10;
}

map.once("load", async () => {
  const readyMs = Math.round(performance.now());   // 페이지를 열기 시작한 때부터 (navigation start = 0)
  await draw();
  const drawnMs = Math.round(performance.now());
  // 받은 데이터 크기는 map_bench.py 가 브라우저 네트워크 기록으로 센다.
  // 지도 라이브러리는 타일·GeoJSON 을 웹 워커에서 받아서, 이 페이지의 performance 기록에는 안 잡힌다
  const smooth = await fps();
  (window as unknown as { __bench: unknown }).__bench = {
    mode, view, readyMs, drawnMs, drawMs: drawnMs - readyMs, fps: smooth,
    domNodes: document.getElementsByTagName("*").length,
  };
});
