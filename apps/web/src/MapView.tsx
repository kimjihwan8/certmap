/**
 * 지도. MapLibre 가 우리 서버의 벡터 타일(/api/tiles)을 GPU 로 그린다. 결정 일지 27·29·32번.
 *
 * 층:
 *   clusters   z12 까지. 격자 칸마다 원 하나 + 가게 수. 누르면 그 자리로 확대
 *   stores     z13 부터. 같은 건물(같은 좌표)의 가게는 점 하나 + 개수(n). 누르면 n=1 은 상세, n>1 은 건물 목록
 *              색 진하기 = 실린 공공 목록 수. 특정 목록을 따로 칠하지 않는다 (결정 32번)
 *   results    사이드바 목록(검색 결과)의 가게. 빨간 점 + 이름. 많으면 묶음(빨간 원 + 개수)
 *              결과가 있으면 위 층(다른 인증 가게)은 흐리게 — 둘 다 진하면 어느 게 결과인지 안 보인다 (사용자 지적)
 *   area       문장 검색의 범위 원 ("대전역 5km 안")
 *   highlight  목록에서 마우스를 올린 가게
 */
import { useEffect, useRef } from "react";
import { GeolocateControl, type GeoJSONSource, Map as MapLibre, Marker, NavigationControl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

// 서버 tiles.ts 의 GRID_MAX_ZOOM 과 맞춘다: 여기까지는 묶음, 다음 수준부터 가게 점
const GRID_MAX_ZOOM = 12;
// 처음 보여줄 곳: 대전역. 지금까지 모든 예시가 대전역이라서
const START = { center: [127.4342, 36.3324] as [number, number], zoom: 14 };
const FONT = ["Noto Sans Regular"];
// 넓은 화면에서는 사이드바가 지도 왼쪽 위에 떠 있다 (style.css 의 --gap + --sidebar-w + --gap).
// 그만큼 지도에 왼쪽 여백을 줘서, 지도 중심·결과 맞추기·가게로 날아가기가 사이드바에 안 가린 자리 기준이 되게 한다
const SIDEBAR_SPACE = 16 + 392 + 16;
const WIDE = "(min-width: 721px)";

// 바탕 지도는 항상 밝은 positron (OSM 기반, 무료·키 없음). 흐린 색이라 우리 점이 잘 보인다.
// 예전에는 시스템이 다크 모드면 어두운 바탕을 썼는데, 어두운 바탕에 파란 점이 빽빽하면 눈이 아프다 (사용자 지적, 결정 36번)
const THEME = { basemap: "https://tiles.openfreemap.org/styles/positron", dots: ["#93b8f5", "#3d7be0", "#1e3a8a"], text: "#1f2937", halo: "#ffffff", ring: "#ffffff" };

export interface MapResult {
  storeId: string;
  name: string;
  lat: number;
  lon: number;
}

// 결과가 있을 때 흐리게 할 바탕 층과, 원래 투명도
// (테두리도 같이: 원만 투명하게 하면 흰 테두리 고리가 남는다)
const BASE_LAYERS = [["clusters", "circle-opacity", 0.85], ["clusters", "circle-stroke-opacity", 1], ["stores", "circle-opacity", 1],
  ["stores", "circle-stroke-opacity", 1], ["cluster-count", "text-opacity", 1],
  ["store-count", "text-opacity", 1], ["store-names", "text-opacity", 1]] as const;
const RED = "#e5484d";

/** 원(중심, 반지름 m)을 지도에 그릴 다각형으로. 지구를 평면으로 보는 근사지만 수 km 원에는 충분하다 */
function circle(lat: number, lon: number, m: number): { type: "Polygon"; coordinates: [number, number][][] } {
  const pts: [number, number][] = [];
  for (let i = 0; i <= 64; i++) {
    const a = (i / 64) * 2 * Math.PI;
    pts.push([lon + (m * Math.cos(a)) / (111320 * Math.cos((lat * Math.PI) / 180)), lat + (m * Math.sin(a)) / 110540]);
  }
  return { type: "Polygon", coordinates: [pts] };
}

export function MapView({ onSelect, onReady, selected, results, highlight, area, fitKey }: {
  onSelect: (storeId: string, n: number) => void;     // n = 그 점에 겹친 가게 수
  onReady: (map: MapLibre) => void;                   // 검색이 지도 중심을 읽을 수 있게 지도 객체를 넘긴다
  selected: { lat: number; lon: number; label: string } | null;   // 고른 가게. 그 자리로 이동하고 이름 붙은 핀을 띄운다
  results: MapResult[];
  highlight: { lat: number; lon: number } | null;
  area: { lat: number; lon: number; radius: number } | null;   // 문장 검색 범위. null 이면 안 그린다
  fitKey: string | null;                                       // 바뀔 때마다 지도를 결과에 맞춘다 (새 문장 검색)
}) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibre | null>(null);
  const markers = useRef<Marker[]>([]);
  // onSelect 가 렌더링마다 바뀌어도 지도를 다시 만들지 않도록, 최신 함수를 ref 에 담아 둔다
  const select = useRef(onSelect);
  select.current = onSelect;
  // 결과·강조도 최신 값을 ref 에 담는다. 지도가 다 뜨기 전에 값이 오면 load 때 다시 반영한다
  const latest = useRef({ results, highlight, area });
  latest.current = { results, highlight, area };

  function applyOverlays() {
    const map = mapRef.current;
    (map?.getSource("results") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: latest.current.results.map((r, i) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [r.lon, r.lat] },
        properties: { id: r.storeId, name: r.name, rank: i },
      })),
    });
    // 결과가 있으면 바탕(다른 인증 가게)을 흐리게, 가게 이름은 숨긴다
    const focus = latest.current.results.length > 0;
    // 묶음은 투명하게가 아니라 아예 끈다. 투명한 원도 클릭을 받아서, 빈 곳을 누르면 지도가 확대됐다 (QA, 결정 65번)
    for (const id of ["clusters", "cluster-count"]) {
      if (map?.getLayer(id)) map.setLayoutProperty(id, "visibility", focus ? "none" : "visible");
    }
    for (const [id, prop, full] of BASE_LAYERS) {
      // 묶음(큰 파란 원)은 결과 묶음(빨간 원)과 헷갈려서 아예 숨기고, 가게 점만 흐리게 남긴다
      const dimmed = id === "stores" && prop === "circle-opacity" ? full * 0.3 : 0;
      if (map?.getLayer(id)) map.setPaintProperty(id, prop, focus ? dimmed : full);
    }
    const a = latest.current.area;
    (map?.getSource("area") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: a ? [{ type: "Feature", geometry: circle(a.lat, a.lon, a.radius), properties: {} }] : [],
    });
    const h = latest.current.highlight;
    (map?.getSource("highlight") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: h ? [{ type: "Feature", geometry: { type: "Point", coordinates: [h.lon, h.lat] }, properties: {} }] : [],
    });
  }

  useEffect(() => {
    // 지도 출처 표시는 접히는 ⓘ 버튼으로 (휴대폰에서 펼쳐 두면 지도 아래쪽을 크게 가린다)
    const map = new MapLibre({ container: container.current!, style: THEME.basemap, attributionControl: { compact: true }, ...START });
    mapRef.current = map;
    const wide = matchMedia(WIDE);
    // fromApp: App 이 '사용자가 옮긴 게 아니다'로 알아본다 (장소 이름을 지우지 않게)
    const pad = () => map.setPadding({ top: 0, right: 0, bottom: 0, left: wide.matches ? SIDEBAR_SPACE : 0 }, { fromApp: true });
    pad();
    wide.addEventListener("change", pad);
    onReady(map);
    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    // 내 위치: 누르면 지도가 내 위치로 가고, 목록도 그 자리 기준으로 다시 찾는다 (moveend)
    map.addControl(new GeolocateControl({ positionOptions: { enableHighAccuracy: false } }), "top-right");
    // 개발 중에만: 브라우저 자동 테스트(스크린샷·클릭 확인)가 지도에 접근할 수 있게 열어 둔다. 배포 빌드에는 안 들어간다
    if (import.meta.env.DEV) (window as unknown as { map: MapLibre }).map = map;

    map.on("load", () => {
      map.addSource("certs", {
        type: "vector",
        tiles: [`${location.origin}/api/tiles/{z}/{x}/{y}`],
        maxzoom: 16,     // z16 보다 더 확대하면 z16 타일을 늘려 쓴다 (점 위치는 충분히 정확하다)
      });

      // 묶음: 가게 수가 많을수록 큰 원
      map.addLayer({
        id: "clusters", type: "circle", source: "certs", "source-layer": "clusters",
        maxzoom: GRID_MAX_ZOOM + 1,
        paint: {
          "circle-color": THEME.dots[1],
          "circle-opacity": 0.85,
          "circle-radius": ["step", ["get", "n"], 9, 10, 13, 100, 18, 1000, 24],
          "circle-stroke-color": THEME.ring,
          "circle-stroke-width": 1.5,
        },
      });
      map.addLayer({
        id: "cluster-count", type: "symbol", source: "certs", "source-layer": "clusters",
        maxzoom: GRID_MAX_ZOOM + 1,
        layout: { "text-field": ["to-string", ["get", "n"]], "text-size": 11, "text-font": FONT },
        paint: { "text-color": "#ffffff" },
      });

      // 가게 점: 실린 목록이 많을수록 진하고 크다. 같은 건물에 여러 곳(n>1)이면 원을 키우고 안에 개수
      map.addLayer({
        id: "stores", type: "circle", source: "certs", "source-layer": "stores",
        minzoom: GRID_MAX_ZOOM + 1,
        paint: {
          "circle-color": ["step", ["get", "cert_count"], THEME.dots[0], 2, THEME.dots[1], 3, THEME.dots[2]],
          "circle-radius": ["case", [">", ["get", "n"], 1], 10, ["step", ["get", "cert_count"], 5, 2, 6.5, 3, 8]],
          "circle-stroke-color": THEME.ring,
          "circle-stroke-width": 1.5,
        },
      });
      map.addLayer({
        id: "store-count", type: "symbol", source: "certs", "source-layer": "stores",
        minzoom: GRID_MAX_ZOOM + 1,
        filter: [">", ["get", "n"], 1],
        layout: { "text-field": ["to-string", ["get", "n"]], "text-size": 11, "text-font": FONT, "text-allow-overlap": true },
        paint: { "text-color": "#ffffff" },
      });
      // 가게 이름은 많이 확대했을 때만 (z15 아래에서는 글자가 겹쳐 읽을 수 없다). 묶음이면 '대표 외 n-1곳'
      map.addLayer({
        id: "store-names", type: "symbol", source: "certs", "source-layer": "stores",
        minzoom: 15,
        layout: {
          "text-field": ["case", [">", ["get", "n"], 1],
            ["concat", ["get", "name"], " 외 ", ["to-string", ["-", ["get", "n"], 1]], "곳"],
            ["get", "name"]],
          "text-size": 12, "text-font": FONT,
          "text-offset": [0, 1.2], "text-anchor": "top", "text-optional": true,
        },
        paint: { "text-color": THEME.text, "text-halo-color": THEME.halo, "text-halo-width": 1.5 },
      });

      // 검색 범위 원: 옅은 면 + 점선 테두리 (결과 층 아래)
      map.addSource("area", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "area-fill", type: "fill", source: "area", paint: { "fill-color": RED, "fill-opacity": 0.03 } });
      map.addLayer({
        id: "area-line", type: "line", source: "area",
        paint: { "line-color": RED, "line-opacity": 0.5, "line-width": 1.5, "line-dasharray": [3, 2] },
      });

      // 목록의 가게: 빨간 점. 결과가 수백~천 곳이면(장소만 친 경우) 점이 뭉개지므로 가까운 것끼리 묶는다 (지도 라이브러리가 해 준다)
      map.addSource("results", {
        type: "geojson", data: { type: "FeatureCollection", features: [] },
        cluster: true, clusterRadius: 40, clusterMaxZoom: 14,
      });
      map.addLayer({
        id: "result-clusters", type: "circle", source: "results", filter: ["has", "point_count"],
        paint: {
          "circle-color": RED, "circle-opacity": 0.9,
          "circle-radius": ["step", ["get", "point_count"], 12, 10, 15, 50, 19, 200, 24],
          "circle-stroke-color": "#fff", "circle-stroke-width": 2,
        },
      });
      map.addLayer({
        id: "result-cluster-count", type: "symbol", source: "results", filter: ["has", "point_count"],
        layout: { "text-field": ["get", "point_count_abbreviated"], "text-size": 12, "text-font": FONT, "text-allow-overlap": true },
        paint: { "text-color": "#fff" },
      });
      map.addLayer({
        id: "results", type: "circle", source: "results", filter: ["!", ["has", "point_count"]],
        paint: { "circle-color": RED, "circle-radius": 6, "circle-stroke-color": "#fff", "circle-stroke-width": 2 },
      });
      // 결과 이름: 겹치는 이름은 지도 라이브러리가 알아서 뺀다 (목록 위쪽 가게부터 남도록 순서를 준다)
      map.addLayer({
        id: "result-names", type: "symbol", source: "results", filter: ["!", ["has", "point_count"]],
        layout: {
          "text-field": ["get", "name"], "text-size": 12, "text-font": FONT, "text-offset": [0, 0.9], "text-anchor": "top",
          "symbol-sort-key": ["get", "rank"], "text-optional": true,
        },
        paint: { "text-color": "#b42318", "text-halo-color": THEME.halo, "text-halo-width": 1.5 },
      });
      // 목록에서 마우스를 올린 가게: 크게 깜빡이는 대신 굵은 테두리 하나 (움직임은 눈을 피곤하게 한다)
      map.addSource("highlight", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({
        id: "highlight", type: "circle", source: "highlight",
        paint: { "circle-color": "rgba(229,72,77,0.18)", "circle-radius": 14, "circle-stroke-color": RED, "circle-stroke-width": 3 },
      });
      applyOverlays();
    });

    map.on("click", "stores", (e) => {
      // 결과 점이 같은 자리 파란 점 위에 있으면 두 층이 같이 클릭을 받는다. 결과 쪽만 처리한다
      // (전에는 건물 목록과 가게 상세가 동시에 열리려다 늦게 온 쪽이 이겼다, QA, 결정 65번)
      if (map.queryRenderedFeatures(e.point, { layers: ["results", "result-clusters"] }).length) return;
      const p = e.features?.[0]?.properties;
      if (p && typeof p.id === "string") select.current(p.id, Number(p.n ?? 1));
    });
    map.on("click", "results", (e) => {
      const id = e.features?.[0]?.properties?.id;
      if (typeof id === "string") select.current(id, 1);
    });
    // 결과 묶음을 누르면 묶음이 풀리는 만큼 확대
    map.on("click", "result-clusters", async (e) => {
      const f = e.features?.[0];
      if (!f) return;
      const zoom = await (map.getSource("results") as GeoJSONSource).getClusterExpansionZoom(f.properties.cluster_id);
      map.easeTo({ center: (f.geometry as unknown as { coordinates: [number, number] }).coordinates, zoom });
    });
    map.on("click", "clusters", (e) => {
      map.easeTo({ center: e.lngLat, zoom: Math.min(map.getZoom() + 2, GRID_MAX_ZOOM + 1) });
    });
    for (const layer of ["stores", "clusters", "results", "result-clusters"]) {
      map.on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
    }
    return () => {
      wide.removeEventListener("change", pad);
      map.remove();
    };
  }, []);   // 지도는 처음 한 번만 만든다 (onReady 는 App 에서 useCallback 으로 고정돼 있다)

  useEffect(applyOverlays, [results, highlight, area]);

  // 새 문장 검색: 결과가 다 보이게 지도를 맞춘다. 결과가 없으면 범위 원에 맞춘다
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !fitKey) return;
    // 첫 결과(가장 가깝거나 가장 비슷한 곳)에서 30km 안만 맞춘다. 이름 검색은 제주의 '성심당'까지 나와서, 다 맞추면 전국이 보인다
    const first = results[0];
    const near = (r: MapResult) => Math.hypot(r.lat - first.lat, (r.lon - first.lon) * 0.8) < 0.27;   // 위도 0.27도 ≈ 30km
    const pts: [number, number][] = first ? results.filter(near).map((r) => [r.lon, r.lat]) : [];
    if (pts.length === 0 && area) pts.push(...circle(area.lat, area.lon, area.radius).coordinates[0] as [number, number][]);
    if (pts.length === 0) return;
    const lons = pts.map((p) => p[0]), lats = pts.map((p) => p[1]);
    map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 48, maxZoom: 16 }, { fromApp: true });
  }, [fitKey]);   // 결과가 같은 검색에서 바뀌지는 않으므로 fitKey 만 본다

  // 가게를 고르면 그 자리로 이동하고, 핀 아래에 그 가게 이름을 붙인다.
  // 이름이 꼭 필요한 이유:
  //   - 인증 없는 가게는 타일에 점·이름이 없다 (결정 27번: 지도에는 인증 가게만)
  //   - 상가 좌표는 건물 단위라, 같은 건물의 다른 가게 이름이 핀 자리에 보일 수 있다 (성심당 대전역점 ↔ 예산국수)
  useEffect(() => {
    const map = mapRef.current;
    markers.current.forEach((m) => m.remove());
    markers.current = [];
    if (!map || !selected) return;
    const at: [number, number] = [selected.lon, selected.lat];
    const label = document.createElement("div");
    label.className = "pin-label";
    label.textContent = selected.label;
    markers.current = [
      new Marker({ color: "#e5484d" }).setLngLat(at).addTo(map),
      new Marker({ element: label, anchor: "top", offset: [0, 6] }).setLngLat(at).addTo(map),
    ];
    map.flyTo({ center: at, zoom: Math.max(map.getZoom(), 16) });
  }, [selected]);

  return (
    <div className="map-wrap">
      <div ref={container} className="map" />
      <div className="legend" aria-label="범례">
        {results.length > 0 ? (
          <>
            <span><i style={{ background: RED }} />검색 결과</span>
            <span><i style={{ background: THEME.dots[1], opacity: 0.35 }} />다른 인증 가게</span>
          </>
        ) : (
          <>
            <span><i style={{ background: THEME.dots[0] }} />목록 1개</span>
            <span><i style={{ background: THEME.dots[1] }} />2개</span>
            <span><i style={{ background: THEME.dots[2] }} />3개 이상</span>
            <span><i className="n" style={{ background: THEME.dots[1] }}>3</i>같은 건물</span>
          </>
        )}
      </div>
    </div>
  );
}
