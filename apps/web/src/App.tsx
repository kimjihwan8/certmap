/**
 * 화면 전체: 왼쪽 사이드바(검색창 + 조건 칩 + 목록/상세) + 오른쪽 지도. 네이버 지도식 배치. 결정 일지 29·30·32·38번.
 *
 * 사이드바에 보이는 것 (위에 있을수록 우선):
 *   1. 가게 상세    가게를 골랐을 때. '← 목록'으로 돌아간다
 *   2. 건물 목록    묶음 점(같은 건물 여러 곳)을 누르거나, 상세에서 '같은 건물의 다른 인증 가게'를 눌렀을 때
 *   3. 문장 검색    엔터를 쳤을 때. 모델이 문장을 { 장소, 검색문 } 으로 나누고, 그 근처에서 의미 검색 (결정 38·48번)
 *   4. 이름 검색    검색창에 글자를 치는 동안 (칩이 없을 때). 장소(📍)가 맨 위
 *   5. 근처 목록    그 밖의 모든 경우. 칩이 있으면 조건을 많이 만족한 순, 없으면 실린 목록이 많은 순
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Map as MapLibre } from "maplibre-gl";
import {
  type AskResult, askQuery, type BuildingStore, type CertFilter, fetchBuilding, fetchStore, type PlaceHit, type StoreDetail,
} from "./api";
import { FilterChips } from "./FilterChips";
import { CERT_CHIPS, formatDistance } from "./labels";
import { MapView } from "./MapView";
import { type ListItem, StoreList } from "./StoreList";
import { StorePanel } from "./StorePanel";
import { useFind } from "./useFind";
import { useStoreSearch } from "./useStoreSearch";
import { VibeSection } from "./VibeSection";

const START_CENTER = { lat: 36.3324, lon: 127.4342 };   // 대전역 (MapView 의 START 와 같다)

export function App() {
  const [query, setQuery] = useState("");
  const [certs, setCerts] = useState<CertFilter[]>([]);
  const [cats, setCats] = useState<string[]>([]);
  const [store, setStore] = useState<StoreDetail | null>(null);
  const [building, setBuilding] = useState<BuildingStore[] | null>(null);
  const [active, setActive] = useState(0);           // 목록에서 가리킨 줄 (키보드)
  const [hover, setHover] = useState<number | null>(null);   // 목록에서 마우스를 올린 줄 → 지도에 강조
  const [error, setError] = useState<string | null>(null);
  const [center, setCenter] = useState(START_CENTER);   // 근처 목록 기준점 = 지도를 옮긴 뒤의 중심
  const [placeName, setPlaceName] = useState<string | null>(null);   // 장소를 골랐으면 그 이름 ('대전역 근처')
  const [navigated, setNavigated] = useState(false);   // 방향키로 목록을 골랐는지. 그때만 엔터 = 가게 열기
  const [asked, setAsked] = useState<{ text: string; result: AskResult; at: number } | null>(null);   // 마지막 문장 검색
  const [asking, setAsking] = useState<string | null>(null);   // 문장 검색 중인 문장 (의미 검색까지 1초 안팎. Claude 로 나누면 2~3초)
  const [askHover, setAskHover] = useState<{ lat: number; lon: number } | null>(null);
  const map = useRef<MapLibre | null>(null);
  const askSeq = useRef(0);   // 문장 검색 번호. 늦게 온 옛 응답이 새 화면을 덮지 않게 한다

  // 상세·건물 목록을 보는 동안에는 지도가 그 가게로 날아가도 목록을 다시 찾지 않는다
  // (목록으로 돌아왔을 때 순서가 바뀌어 있으면 헷갈린다)
  const browsing = useRef(false);
  browsing.current = store !== null || building !== null;

  // 이름 검색은 검색하는 순간의 지도 중심에서 가까운 순
  const getCenter = useCallback(() => {
    const c = map.current?.getCenter();
    return c ? { lat: c.lat, lon: c.lng } : START_CENTER;
  }, []);
  const onReady = useCallback((m: MapLibre) => {
    map.current = m;
    m.on("moveend", (e) => {
      if (browsing.current) return;
      // 앱이 장소로 옮긴 게 아니면(드래그·내 위치·묶음 클릭) 더 이상 '대전역 근처'가 아니다.
      // 전에는 드래그(originalEvent)만 봐서, 내 위치를 눌러도 '대전역 근처'가 남았다 (QA, 결정 65번)
      if (!(e as { fromApp?: boolean }).fromApp) setPlaceName(null);
      const c = m.getCenter();
      setCenter({ lat: c.lat, lon: c.lng });
    });
  }, []);

  const chipsOn = certs.length > 0 || cats.length > 0;
  const askMode = asked !== null || asking !== null;
  const nameMode = query.trim() !== "" && !chipsOn && !askMode;
  const { hits, places, loading: nameLoading, failed: nameFailed } = useStoreSearch(nameMode ? query : "", getCenter);
  const find = useFind({ enabled: !nameMode, certs, cats, q: chipsOn ? query.trim() : "", center });

  // 실패해도 화면이 멈추지 않게, 불러오기는 전부 이 함수를 거친다
  async function load<T>(work: () => Promise<T>): Promise<T | undefined> {
    setError(null);
    try {
      return await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function openStore(id: string) {
    const s = await load(() => fetchStore(id));
    if (s === null) setError("지금은 없는 가게예요");   // 타일은 1시간 캐시라, 데이터를 다시 만든 직후에는 사라진 가게가 찍혀 있을 수 있다
    if (s) {
      setStore(s);
      setHover(null);
      setAskHover(null);
    }
  }
  async function openBuilding(id: string) {
    const list = await load(() => fetchBuilding(id));
    if (list) {
      setBuilding(list);
      setStore(null);
      setActive(0);
    }
  }
  // 지도에서 점을 눌렀을 때: 혼자 있는 가게면 상세, 같은 건물에 여러 곳이면 건물 목록
  function onMapSelect(id: string, n: number) {
    if (n > 1) openBuilding(id);
    else openStore(id);
  }
  // 장소로 지도를 옮긴다. 기준점은 고르는 즉시 바꾼다 — 지도가 날아가 도착(moveend)할 때까지 기다리면
  // 그동안 옛 자리의 결과가 '서울역 근처'라는 머리말 아래 보인다 (실제로 겪은 문제)
  function moveTo(p: PlaceHit) {
    setPlaceName(p.name);
    setCenter({ lat: p.lat, lon: p.lon });
    map.current?.flyTo({ center: [p.lon, p.lat], zoom: 15 }, { fromApp: true });
  }
  function pickPlace(p: PlaceHit) {
    setQuery("");
    resetNav();
    moveTo(p);
  }
  function resetNav() {
    setActive(0);
    setNavigated(false);
  }
  // 진행 중인 문장 검색을 버린다 (새로 치기·지우기·칩). 응답이 와도 화면에 안 올린다
  function cancelAsk() {
    askSeq.current++;
    setAsking(null);
    setAsked(null);
    setAskHover(null);
  }

  // 엔터: 모델이 문장을 나누고 그 근처에서 의미 검색. 가게는 언제나 DB 에서 나온다 (결정 9번)
  async function runAsk(text: string) {
    const id = ++askSeq.current;
    setAsking(text);
    setAsked(null);
    setStore(null);
    setBuilding(null);
    const r = await load(() => askQuery(text, getCenter().lat, getCenter().lon));
    if (id !== askSeq.current) return;   // 기다리는 동안 지웠거나 다른 문장을 쳤다
    setAsking(null);
    if (!r) return;
    setAsked({ text, result: r, at: Date.now() });
    if (r.place) setPlaceName(r.place.name);   // 지도 이동은 MapView 가 결과에 맞춰 한다 (fitKey)
  }

  function onQueryChange(q: string) {
    setQuery(q);
    setNavigated(false);
    setBuilding(null);     // 검색을 시작하면 건물 목록 대신 검색 결과를 보여준다
    setStore(null);
    setActive(0);
    setError(null);
    cancelAsk();           // 새로 치기 시작하면 지난(또는 진행 중인) 문장 검색을 지운다
  }
  function clearAll() {
    setQuery("");
    setCerts([]);
    setCats([]);
    setPlaceName(null);
    setError(null);
    resetNav();
    cancelAsk();
  }
  // 칩을 바꾸면 결과 목록으로 돌아간다
  useEffect(() => {
    setStore(null);
    setBuilding(null);
    resetNav();
    cancelAsk();
  }, [certs, cats]);

  // 칩이 가리키는 인증 원본 (목록 배지를 진하게 칠할 것). 칩이 없으면 null
  const hitSources = certs.length ? CERT_CHIPS.filter((c) => certs.includes(c.key)).flatMap((c) => c.sources) : null;

  // 사이드바 목록 한 줄의 공통 모양: 건물 목록 > 이름 검색 > 근처 목록
  type Row = {
    storeId: string; name: string; branch: string | null; category: string | null; sgg: string | null;
    floor: string | null; distance?: number; lat: number; lon: number; sources: string[]; matched: string[];
  };
  const rows: Row[] = useMemo(() => {
    if (building) return building.map((b) => ({ ...b, sgg: null, lat: 0, lon: 0, matched: [] }));
    if (nameMode) return hits.map((h) => ({ ...h, floor: null, matched: [] }));
    return (find.result?.hits ?? []).map((h) => ({ ...h, floor: null }));
  }, [building, nameMode, hits, find.result]);
  const conditions = find.result?.conditions ?? 0;
  const items: ListItem[] = rows.map((r) => ({
    storeId: r.storeId, name: r.name, branch: r.branch, category: r.category,
    place: r.floor ? `${r.floor}층` : r.sgg, distance: r.distance, sources: r.sources,
    categoryHit: r.matched.includes("category"),
    mark: nameMode ? query.replace(/\s+/g, "") : undefined,   // 이름 검색: 친 글자를 굵게
    score: !building && !nameMode && conditions > 1 ? { got: r.matched.length, of: conditions } : undefined,
  }));

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // 한글을 조합하는 중의 엔터는 무시한다. 맥 크롬·사파리는 조합 끝 엔터를 두 번 보내서 문장 검색이 두 번 갔다 (QA, 결정 65번)
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    // 문장 검색 화면에서는 방향키로 고를 목록이 없다 (items 는 화면에 안 보이는 근처 목록이다). 엔터는 늘 다시 검색
    if (e.key === "Enter" && (askMode || !(navigated && items.length))) {
      if (query.trim()) runAsk(query.trim());
      e.preventDefault();
      return;
    }
    if (e.key === "Escape") {
      clearAll();
      return;
    }
    if (askMode || store || items.length === 0) return;
    // 아직 방향키를 안 눌렀으면(가리킨 줄이 안 보이는 상태) 첫 줄·마지막 줄부터. 전에는 첫 ↓가 둘째 줄로 갔다 (QA, 결정 65번)
    if (e.key === "ArrowDown") setActive((a) => (navigated ? (a + 1) % items.length : 0));
    else if (e.key === "ArrowUp") setActive((a) => (navigated ? (a - 1 + items.length) % items.length : items.length - 1));
    // 방향키로 고른 뒤 목록이 짧아졌을 수 있다 (지도를 옮겨 다시 찾음). 마지막 줄을 넘지 않게
    else if (e.key === "Enter") openStore(items[Math.min(active, items.length - 1)].storeId);
    else return;
    setNavigated(true);
    e.preventDefault();
  }

  // 지도: 검색 결과(문장·이름·칩)를 빨간 점으로 찍고, 마우스를 올린 가게를 강조한다.
  // 처음 화면의 '이 근처 인증 가게'는 따로 찍지 않는다 — 지도의 파란 점이 이미 그 가게들이다. 상세·건물 목록을 볼 때도 숨긴다
  const mapResults = useMemo(() => {
    if (building || store) return [];
    // 문장 검색은 장소 근처 결과를 앞에 둔다. 지도는 맨 앞 결과 기준으로 맞추는데, 이름 결과가 앞이면
    // '춘천역 닭갈비'에서 90km 떨어진 '춘천역닭갈비막국수'(당진)로 날아갔다 (QA, 결정 65번)
    const list = askMode ? [...(asked?.result.hits ?? []), ...(asked?.result.nameHits ?? [])] : nameMode || chipsOn ? rows : [];
    return list.map((r) => ({ storeId: r.storeId, name: r.name, lat: r.lat, lon: r.lon }));
  }, [building, store, rows, askMode, asked, nameMode, chipsOn]);
  // 문장 검색 범위 원과 지도 맞추기 (새 문장마다 한 번)
  // useMemo: 렌더링마다 새 객체면 지도가 결과 층을 매번 다시 그린다 (목록에 마우스만 올려도)
  const area = useMemo(
    () => (asked && !store && !building ? { ...asked.result.center, radius: asked.result.radius ?? 0 } : null),
    [asked, store, building],
  );
  const fitKey = asked ? `${asked.text}@${asked.at}` : null;
  const hovered = hover !== null && !building && !store ? rows[hover] : undefined;
  const highlight = useMemo(
    () => (askHover && askMode && !store ? askHover : hovered ? { lat: hovered.lat, lon: hovered.lon } : null),
    [hovered, askHover, askMode, store],
  );
  // 같은 가게를 다시 그려도 지도가 또 날아가지 않도록, 가게가 바뀔 때만 새 객체를 만든다
  const selected = useMemo(
    () => (store ? { lat: store.lat, lon: store.lon, label: [store.name, store.branch].filter(Boolean).join(" ") } : null),
    [store],
  );

  // 근처 목록 머리말: 어디 기준 · 몇 곳 · (칩이 2개 이상이면) 모두 만족한 곳 수.
  // 아래 줄은 범위만. 정렬 기준 설명은 뺐다 — 화면에 글이 너무 많다 (사용자 지적, 결정 64번)
  function nearbyHead(): { title: string; sub: string } {
    const r = find.result;
    const where = placeName ? `${placeName} 근처` : "이 근처";
    if (!r) return { title: find.loading ? "찾는 중…" : find.failed ? "목록을 불러오지 못했어요" : where, sub: "" };
    const range = `${formatDistance(r.radius)} 안`;
    if (r.hits.length === 0) return { title: `${where}에 조건에 맞는 곳이 없어요`, sub: range };
    if (r.conditions === 0) return { title: `${where} 인증 가게`, sub: range };
    const all = r.hits.filter((h) => h.matched.length === r.conditions).length;
    return {
      title: r.conditions > 1 ? `${where} · 조건을 모두 만족 ${all}곳` : `${where} · ${r.hits.length}곳`,
      sub: range,
    };
  }

  const head = nearbyHead();
  return (
    <div className="app">
      <aside className="sidebar">
        <header className="sidebar-head">
          <div className="brand">
            <span className="logo" aria-hidden>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="#fff"><path d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z" /></svg>
            </span>
            <h1>검증된 식당 지도</h1>
          </div>
          <div className="search">
            <span className="icon" aria-hidden>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
            </span>
            <input
              type="text"
              value={query}
              placeholder="가게 이름이나 문장으로 검색"
              aria-label="검색"
              onChange={(e) => onQueryChange(e.target.value)}
              onKeyDown={onKeyDown}
            />
            {(query || chipsOn || placeName) && (
              <button className="clear" aria-label="검색 지우기" onClick={clearAll}>×</button>
            )}
          </div>
          <FilterChips certs={certs} cats={cats} onCerts={setCerts} onCats={setCats} />
        </header>

        <div className="sidebar-body">
          {error && <p className="error" role="alert">{error}</p>}

          {store ? (
            <StorePanel store={store} onBack={() => setStore(null)} onBuilding={() => openBuilding(store.storeId)} />
          ) : building ? (
            <>
              <div className="list-head">
                <button className="back" onClick={() => setBuilding(null)}>← 닫기</button>
                <div><div className="title">같은 건물의 인증 가게 {building.length}곳</div></div>
              </div>
              <StoreList items={items} active={navigated ? active : -1} hitSources={hitSources} onPick={(it) => openStore(it.storeId)} onHover={setHover} />
            </>
          ) : askMode ? (
            <>
              <VibeSection key={asked?.at ?? 0} text={asking ?? asked!.text} result={asking ? null : asked!.result} onPick={openStore} onHover={setAskHover} />
            </>
          ) : nameMode ? (
            <>
              {places.length > 0 && (
                <ul className="place-list" aria-label="장소">
                  {places.map((p) => (
                    <li key={`${p.name}-${p.sgg}`} onClick={() => pickPlace(p)}>
                      <span className="pin" aria-hidden>📍</span>
                      <div>
                        <div className="name">{p.name}</div>
                        <div className="muted">{p.sgg} · 이 장소로 이동</div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div className="list-head">
                <div>
                  <div className="title">{nameLoading ? "찾는 중…" : nameFailed ? "검색하지 못했어요. 잠시 뒤 다시 해 보세요" : items.length ? `가게 ${items.length}곳` : "이름에 이 글자가 든 가게가 없어요"}</div>
                </div>
              </div>
              <StoreList items={items} active={navigated ? active : -1} hitSources={null} onPick={(it) => openStore(it.storeId)} onHover={setHover} />
            </>
          ) : (
            <>
              <div className="list-head">
                <div>
                  <div className="title">{head.title}</div>
                  {head.sub && <div className="sub">{head.sub}</div>}
                </div>
              </div>
              <StoreList items={items} active={navigated ? active : -1} hitSources={hitSources} onPick={(it) => openStore(it.storeId)} onHover={setHover} />
            </>
          )}
        </div>
      </aside>

      <MapView onSelect={onMapSelect} onReady={onReady} selected={selected} results={mapResults} highlight={highlight}
        area={area && area.radius > 0 ? area : null} fitKey={fitKey} />
    </div>
  );
}
