/**
 * 문장 검색 결과: 머리말 하나 + 가게 목록. 결정 일지 37·38·41번.
 * - vibe: Claude 가 다듬은 검색문으로 인증 가게 글(업종·인증·메뉴·소개글)을 의미 검색한 결과. 기준 점수를 넘는 곳 전부.
 *   틀린 결과도 섞인다. 그래서 위쪽 가게는 걸린 문장을 보여주고, 맞는지는 사용자가 판단하게 한다.
 * - near: 장소만 쳤을 때. 그 근처 인증 가게 전부, 가까운 순.
 * 목록 모양은 다른 목록(StoreList)과 같다 — 인증 배지가 같은 자리에 보여야 비교하기 쉽다.
 * 머리말 아래 작은 줄: Claude 가 문장을 어떻게 읽었는지. 결과가 이상하면 원인을 볼 수 있다 (장소를 잘못 읽었나, 검색문이 이상한가)
 */
import type { AskResult } from "./api";
import { formatDistance } from "./labels";
import { type ListItem, StoreList } from "./StoreList";

export function VibeSection({ text, result, onPick, onHover }: {
  text: string;                 // 사용자가 친 문장
  result: AskResult | null;     // null = Claude 가 읽는 중
  onPick: (storeId: string) => void;
  onHover: (point: { lat: number; lon: number } | null) => void;
}) {
  if (!result) {
    return (
      <div className="list-head ask-head">
        <div>
          <div className="title">“{text}”</div>
          <div className="sub">문장을 읽고 찾는 중…</div>
        </div>
      </div>
    );
  }
  const u = result.understood;
  const place = result.place ? result.place.name : u.place ? `${u.place}(못 찾아 지도 중심)` : "지도 중심";
  const where = result.radius ? `${formatDistance(result.radius)} 안` : "전국";
  const n = result.hits.length.toLocaleString();
  const title = result.mode === "near" ? `${place} 근처 인증 가게 ${n}곳` : `${place} 근처 “${u.query}” ${n}곳`;
  const sub = result.mode === "near" ? `${where} · 가까운 순` : `${where} · 비슷한 순 · 틀린 곳도 섞여 있어요`;
  const items: ListItem[] = result.hits.map((h) => ({
    storeId: h.storeId, name: h.name, branch: h.branch, category: h.category, place: h.sgg,
    distance: h.distance, sources: h.sources, evidence: h.evidence || undefined,
  }));
  return (
    <>
      <div className="list-head ask-head">
        <div>
          <div className="title">{title}</div>
          <div className="sub">{sub}</div>
          <div className="read">
            Claude가 읽은 것: 장소 {u.place ? `“${u.place}”` : "없음"} · 검색문 {u.query ? `“${u.query}”` : "없음"}
            {" · "}{((result.ms.claude + result.ms.search) / 1000).toFixed(1)}초
          </div>
        </div>
      </div>
      {result.hits.length === 0 && <p className="muted empty">비슷한 가게를 찾지 못했어요. 다른 말로 찾아보세요</p>}
      <StoreList items={items} active={-1} hitSources={null} onPick={(it) => onPick(it.storeId)}
        onHover={(i) => onHover(i === null ? null : { lat: result.hits[i].lat, lon: result.hits[i].lon })} />
    </>
  );
}
