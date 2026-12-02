"""문장 나누기 채점 (정확도·정밀도·재현율): parse_bench.ts 가 남긴 문장별 답으로 계산한다. 결정 일지 50번.

사용: python3 scripts/parse_metrics.py   → results/parse_metrics.txt
읽는 것: data/labels/parse_pred.csv (Claude 가 쓴 52문제), data/labels/parse_heldout_pred.csv (새 19문장)

정확도 = 장소도 검색어도 정답과 똑같은 문장 비율 (parse_bench 의 '엄격'과 같다)
정밀도·재현율은 칸마다 따로 (어느 칸에서 어떻게 틀리나 보려고):
  장소    모델이 장소를 냈을 때 맞은 비율 = 정밀도 (엉뚱한 말을 장소로 넣으면 떨어진다)
          정답에 장소가 있을 때 맞힌 비율 = 재현율 (장소를 놓치면 떨어진다)
  검색어  낱말 단위. 모델이 낸 낱말 중 정답에 있는 비율 = 정밀도 (군말을 남기면 떨어진다)
          정답 낱말 중 모델이 낸 비율 = 재현율 (필요한 말을 버리면 떨어진다)
  F1 = 정밀도와 재현율의 조화평균 (둘 다 높아야 높다)
"""
import csv
import os
from collections import defaultdict

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
SETS = [("Claude 가 쓴 52문제", "parse_pred.csv"), ("새 19문장", "parse_heldout_pred.csv")]
OUT = os.path.join(ROOT, "results", "parse_metrics.txt")

# vibe.ts 의 wordsOf 와 같아야 한다 (검색이 실제로 쓰는 낱말로 비교)
STOP = {"좋은", "맛있는", "맛집", "근처", "주변", "식당", "가게", "있는", "파는", "하는"}


def words_of(q):
    ws = [w for w in q.split() if w not in STOP]
    ws = [w[:-1] if w.endswith("집") else w for w in ws]
    return {w for w in ws if len(w) >= 2}


def prf(tp, n_pred, n_gold):
    p = tp / n_pred if n_pred else 0.0
    r = tp / n_gold if n_gold else 0.0
    return p, r, (2 * p * r / (p + r) if p + r else 0.0)


def main():
    lines = []
    for title, name in SETS:
        path = os.path.join(ROOT, "data", "labels", name)
        if not os.path.exists(path):
            continue
        by = defaultdict(list)
        with open(path, encoding="utf-8") as f:
            for r in csv.DictReader(f):
                by[r["system"]].append(r)
        lines.append(f"## {title} ({name})")
        lines.append(f"{'방법':<26}{'정확도':>8}  {'장소 정밀도':>10}{'재현율':>8}{'F1':>7}  {'검색어 정밀도':>12}{'재현율':>8}{'F1':>7}")
        for system, rows in by.items():
            exact = sum(r["place_ok"] == "true" and r["strict"] == "true" for r in rows) / len(rows)
            norm = lambda s: s.replace(" ", "")
            p_tp = sum(bool(r["pred_place"]) and norm(r["pred_place"]) == norm(r["place"]) for r in rows)
            p_pred = sum(bool(r["pred_place"]) for r in rows)
            p_gold = sum(bool(r["place"]) for r in rows)
            q_tp = q_pred = q_gold = 0
            for r in rows:
                pred, gold = words_of(r["pred_query"]), words_of(r["query"])
                q_tp += len(pred & gold)
                q_pred += len(pred)
                q_gold += len(gold)
            pp, pr, pf = prf(p_tp, p_pred, p_gold)
            qp, qr, qf = prf(q_tp, q_pred, q_gold)
            lines.append(f"{system:<26}{exact:>8.1%}  {pp:>10.1%}{pr:>8.1%}{pf:>7.2f}  {qp:>12.1%}{qr:>8.1%}{qf:>7.2f}")
        lines.append("")
    text = "\n".join(lines)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(text + "\n")
    print(text)


if __name__ == "__main__":
    main()
