/**
 * 문장 검색 결과: 머리말 하나 + 가게 목록. 결정 일지 37·38·41번.
 * - vibe: 문장에서 나눈 검색문으로 인증 가게 글(업종·인증·메뉴·소개글)을 의미 검색한 결과. 기준 점수를 넘는 곳 전부.
 *   틀린 결과도 섞인다. 그래서 가게마다 글의 어느 조각이 걸렸는지(이유)를 보여주고, 맞는지는 사용자가 판단하게 한다 (결정 45번).
 * 이름 검색 결과는 친 글자를 굵게, 거리는 '대전역에서 1.2km'처럼 기준 장소를 붙인다.
 * - near: 장소만 쳤을 때. 그 근처 인증 가게 전부, 가까운 순.
 * 목록 모양은 다른 목록(StoreList)과 같다 — 인증 배지가 같은 자리에 보여야 비교하기 쉽다.
 * 맨 위: 이름에 친 글자가 들어간 가게 (규칙, 인증 없는 가게까지). 모델이 가게 이름을 장소로 잘라도 찾을 수 있게 (결정 43번)
 * 머리말 아래 작은 줄: 모델(태깅 모델 또는 Claude, 결정 48번)이 문장을 어떻게 읽었는지. 결과가 이상하면 원인을 볼 수 있다 (장소를 잘못 읽었나, 검색문이 이상한가)
 */
import { useState } from "react";
import type { AskResult } from "./api";
import { formatDistance } from "./labels";
import { type ListItem, StoreList } from "./StoreList";

export function VibeSection({ text, result, onPick, onHover }: {
  text: string;                 // 사용자가 친 문장
  result: AskResult | null;     // null = 문장을 읽는 중
  onPick: (storeId: string) => void;
  onHover: (point: { lat: number; lon: number } | null) => void;
}) {
  const [allNames, setAllNames] = useState(false);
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
  // 거리 기준: 장소를 찾았으면 그 장소, 아니면 지도 중심
  const from = result.place ? result.place.name : "지도 중심";
  const items: ListItem[] = result.hits.map((h) => ({
    storeId: h.storeId, name: h.name, branch: h.branch, category: h.category, place: h.sgg,
    distance: h.distance, sources: h.sources, why: h.why, from: from,
  }));
  const named: ListItem[] = result.nameHits.map((h) => ({
    storeId: h.storeId, name: h.name, branch: h.branch, category: h.category, place: h.sgg,
    distance: h.distance, sources: h.sources, mark: text.replace(/\s+/g, ""), from: "지도 중심",
  }));
  // 아래(문장·근처) 결과가 있으면 이름 결과는 3곳만 먼저 (대전역을 치면 이름에 '대전역'이 든 가게 15곳이 근처 목록을 밀어낸다)
  const both = named.length > 0 && result.hits.length > 0;
  const shown = both && !allNames ? named.slice(0, 3) : named;
  return (
    <>
      {named.length > 0 && (
        <>
          <div className="list-head">
            <div>
              <div className="title">이름에 “{text}”이(가) 들어간 가게 {named.length}곳</div>
              <div className="sub">지도 중심에서 가까운 순 · 인증 없는 가게도 나와요</div>
            </div>
          </div>
          <StoreList items={shown} active={-1} hitSources={null} onPick={(it) => onPick(it.storeId)}
            onHover={(i) => onHover(i === null ? null : { lat: result.nameHits[i].lat, lon: result.nameHits[i].lon })} />
          {shown.length < named.length && (
            <button className="more" onClick={() => setAllNames(true)}>이름 검색 결과 {named.length}곳 모두 보기</button>
          )}
        </>
      )}
      {!(result.hits.length === 0 && named.length > 0) && <>
      <div className="list-head ask-head">
        <div>
          <div className="title">{title}</div>
          <div className="sub">{sub}</div>
          <div className="read">
            {result.parser === "claude" ? "Claude가" : "태깅 모델이"} 읽은 것: 장소 {u.place ? `“${u.place}”` : "없음"} · 검색문 {u.query ? `“${u.query}”` : "없음"}
            {" · "}{((result.ms.parse + result.ms.search) / 1000).toFixed(1)}초
          </div>
        </div>
      </div>
      {result.hits.length === 0 && <p className="muted empty">{result.mode === "near" ? "그런 장소를 찾지 못했어요" : "비슷한 가게를 찾지 못했어요. 다른 말로 찾아보세요"}</p>}
      <StoreList items={items} active={-1} hitSources={null} onPick={(it) => onPick(it.storeId)}
        onHover={(i) => onHover(i === null ? null : { lat: result.hits[i].lat, lon: result.hits[i].lon })} />
      </>}
    </>
  );
}
