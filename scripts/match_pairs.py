"""개발용 정답지를 '인증–후보' 쌍으로 풀어서 두 가지를 만든다. 결정 일지 55번.

사용: python3 scripts/match_pairs.py
읽는 것: data/labels/dev_items.json, dev_labels.csv  (개발용 300건. 시험용은 한 번만 쓰기로 해서 건드리지 않는다)
         상가·인증 정제 표 (후보의 비교용 이름이 필요해서 score.py 처럼 다시 불러온다)
쓰는 것:
  results/dice_bands_dev.txt   ① 유사도 구간별로 같은 가게 비율 — '비슷함' 기준 0.5 의 근거
  data/labels/pairs_dev.csv    ② 일치 : 헷갈리는 불일치 = 1 : 1 쌍 모음 — 규칙과 LLM 의 변별력 비교 (pair_bench.ts)

쌍의 정답: 정답지에서 고른 후보 = 1, 같은 문제의 다른 후보 = 0 (정답이 '없음'이면 후보 전부 0).
정답이 UNSURE 인 문제와, 정답지 화면에 안 보여 준 후보(9곳 넘는 건물)는 뺀다 — 정답을 모르는 쌍이다.

무작위 불일치(서로 다른 건물의 가게 쌍)는 만들지 않는다. 매칭은 같은 건물 후보끼리만 비교해서
다른 건물의 가게는 규칙에 들어오지도 않는다. 넣으면 누구나 맞히는 문제로 점수만 부풀린다.
"""
import csv
import json
import os
import random

from match_core import (LEVELS, NEAR_NAME, SAME_NAME, ROOT, candidates, common_bigrams, dice, dice_local,
                        judge_v1, level_v1, load_certs, load_index)
from normalize import name_norm

LABELS = os.path.join(ROOT, "data", "labels")
BANDS = [(0.9, 1.01), (0.7, 0.9), (0.5, 0.7), (0.3, 0.5), (0.0, 0.3)]
N_EACH = 100   # 일치·불일치 각 몇 쌍


def v1_similarity(c, s, common):
    """v1 이 '비슷함'을 잴 때 쓰는 점수 그대로: 인증 지점명을 상가 이름에서 떼고, 건물에서 흔한 묶음을 빼고 잰다"""
    branch = name_norm(c["branch"])
    rest = s["name_norm"].replace(branch, "") if branch else s["name_norm"]
    return dice_local(c["name_core"], rest, common)


def main():
    with open(os.path.join(LABELS, "dev_items.json"), encoding="utf-8") as f:
        items = json.load(f)
    with open(os.path.join(LABELS, "dev_labels.csv"), encoding="utf-8") as f:
        gold = {r["item_id"]: r["answer"] for r in csv.DictReader(f)}
    want = {it["item_id"] for it in items}
    certs = {c["cert_id"]: c for c in load_certs() if c["cert_id"] in want}
    index = load_index(list(certs.values()))

    pairs = []
    for it in items:
        g = gold[it["item_id"]]
        if g == "UNSURE":
            continue
        c = certs[it["item_id"]]
        cands, _ = candidates(c, index)
        common = common_bigrams(cands)
        pick, _ = judge_v1(c, cands)
        shown = {s["store_id"] for s in it["cands"]}   # 정답지 화면에 보여 준 후보만 정답을 안다
        right = set() if g == "NONE" else set(g.split("|"))
        for s in cands:
            if s["store_id"] not in shown:
                continue
            pairs.append({
                "item_id": it["item_id"], "c": c, "s": s, "label": int(s["store_id"] in right),
                "level": level_v1(c, s, common), "raw_dice": dice(c["name_norm"], s["name_norm"]),
                "sim": v1_similarity(c, s, common),
                "rule_v1": int(bool(pick) and pick["store_id"] == s["store_id"]),
            })

    # ① 유사도 구간별 같은 가게 비율
    lines = ["# 유사도 구간별 같은 가게 비율 (개발용 정답지, 인증–후보 쌍)", "",
             f"쌍 {len(pairs):,}개 (같은 가게 {sum(p['label'] for p in pairs)}, 다른 가게 {sum(1 - p['label'] for p in pairs)})",
             "점수 = v1 이 '비슷함'을 잴 때 쓰는 두 글자 묶음 유사도 (인증 지점명·건물에서 흔한 묶음을 뺀 뒤)",
             "쌍 단위라 구간 크기로 가중하지 않았다 (정답지의 쉬운 구간이 적게 뽑혀 있다)", ""]
    for title, sub in (("전체 쌍", pairs),
                       ("이름이 같음·포함이 아닌 쌍 — '비슷함' 기준이 실제로 판가름하는 곳",
                        [p for p in pairs if p["level"] not in SAME_NAME and p["level"] != "contain"])):
        lines += [f"## {title} ({len(sub)}쌍)", f"{'점수':<12}{'쌍':>6}{'같은 가게':>10}{'다른 가게':>10}{'같은 가게 비율':>14}"]
        for lo, hi in BANDS:
            b = [p for p in sub if lo <= p["sim"] < hi]
            n1 = sum(p["label"] for p in b)
            rate = f"{n1 / len(b):.1%}" if b else "-"
            lines.append(f"{f'{lo:.1f}~{min(hi, 1):.1f}':<12}{len(b):>6}{n1:>10}{len(b) - n1:>10}{rate:>14}")
        lines.append("")
        # 기준을 t 로 두면: t 이상을 '비슷함'으로 볼 때 그중 같은 가게 비율(정밀도)과, 같은 가게 중 t 이상인 비율(재현율)
        lines += [f"{'기준 t':<8}{'t 이상 쌍':>10}{'그중 같은 가게':>16}{'다른 가게':>10}{'같은 가게 중 t 이상':>20}"]
        total1 = sum(p["label"] for p in sub)
        for t in (0.3, 0.4, 0.5, 0.6, 0.7, 0.8):
            b = [p for p in sub if p["sim"] >= t]
            n1 = sum(p["label"] for p in b)
            prec = f"{n1 / len(b):.1%}" if b else "-"
            rec = f"{n1 / total1:.1%}" if total1 else "-"
            lines.append(f"{t:<8}{len(b):>10}{prec:>16}{len(b) - n1:>10}{rec:>20}")
        lines.append("")
    text = "\n".join(lines)
    with open(os.path.join(ROOT, "results", "dice_bands_dev.txt"), "w", encoding="utf-8") as f:
        f.write(text + "\n")
    print(text)

    # ② 1:1 쌍 모음
    #   일치: 표기가 다른 같은 가게(이름이 정리 후에도 똑같지 않은 것)부터, 모자라면 똑같은 것으로 채운다
    #   불일치: 같은 건물의 다른 가게 중 이름이 가장 비슷한 것부터 (헷갈리는 불일치)
    rng = random.Random(20261204)
    pos = [p for p in pairs if p["label"] == 1]
    rng.shuffle(pos)
    pos.sort(key=lambda p: p["level"] == "exact")          # 표기가 다른 것이 앞으로
    neg = sorted((p for p in pairs if p["label"] == 0), key=lambda p: -max(p["sim"], p["raw_dice"]))
    chosen = [("일치", p) for p in pos[:N_EACH]] + [("헷갈리는 불일치", p) for p in neg[:N_EACH]]
    rng.shuffle(chosen)
    cols = ["pair_id", "kind", "label", "cert_source", "cert_name", "cert_addr", "cert_food",
            "store_name", "store_branch", "store_cat", "store_floor", "store_bldg", "level", "sim", "rule_v1"]
    with open(os.path.join(LABELS, "pairs_dev.csv"), "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for i, (kind, p) in enumerate(chosen, 1):
            c, s = p["c"], p["s"]
            w.writerow([f"P{i:03d}", kind, p["label"], c["source"], c["name_raw"], c["addr_raw"], c["food_raw"],
                        s["name_raw"], s["branch_raw"], " > ".join(x for x in (s["cat_large"], s["cat_mid"], s["cat_small"]) if x),
                        s["floor"], s["bldg_name"], p["level"], f"{p['sim']:.2f}", p["rule_v1"]])
    exact_pos = sum(p["level"] == "exact" for _, p in chosen if p["label"] == 1)
    print(f"\n쌍 모음: 일치 {min(N_EACH, len(pos))} (그중 이름이 정리 후 똑같은 것 {exact_pos}) / "
          f"헷갈리는 불일치 {min(N_EACH, len(neg))} → data/labels/pairs_dev.csv")


if __name__ == "__main__":
    main()
