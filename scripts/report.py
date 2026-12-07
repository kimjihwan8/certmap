"""저장된 측정 결과를 블로그용 표로 찍는다. 다시 재지 않고 results/ 의 파일만 읽는다.

사용: python3 scripts/report.py <주제>
    pairs     규칙 vs LLM 매칭 (results/pair_bench.json, 결정 55번)
    llm       문장 나누기: Claude vs 작은 LLM (results/parse_bench.json, 결정 47-2번)
    tagger    문장 나누기: 태깅 모델 비교, 새 19문장 (results/parse_heldout_bench.json, 결정 50·51번)
    tagger-q8 태깅 모델 fp32 vs int8 (parse_bench.json + parse_heldout_bench.json, 결정 61번)
    embed     임베딩 모델 비교, 원본(fp32)끼리 (results/sem_bench_rerun.json + sem_score.txt, 결정 58번)
    quant     bge-m3 양자화 비교 (같은 파일들, 결정 58번)
    split     문장 통째로 vs 나눠서 (results/split_bench.json, 결정 60번)
    map       지도 그리기: 마커 vs GeoJSON vs 벡터 타일 (results/map_bench.json, 결정 62번)

한글은 화면에서 영문 두 칸을 차지해서, 칸 맞춤을 글자 폭으로 계산한다.
"""
import json
import os
import re
import sys
import unicodedata

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
RES = os.path.join(ROOT, "results")


def load(name):
    with open(os.path.join(RES, name), encoding="utf-8") as f:
        return json.load(f)


def width(s):
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in str(s))


def table(head, rows):
    cols = list(zip(head, *rows))
    ws = [max(width(c) for c in col) for col in cols]
    # 숫자 칸은 오른쪽, 글자 칸은 왼쪽에 맞춘다 (칸의 첫 줄 값으로 정한다)
    num = [bool(re.match(r"^[\d.,]+", str(rows[0][i]))) if rows else False for i in range(len(head))]
    line = lambda cells: "  ".join(" " * (w - width(c)) + str(c) if num[i] else str(c) + " " * (w - width(c))
                                   for i, (c, w) in enumerate(zip(cells, ws)))
    print(line(head))
    print("  ".join("-" * w for w in ws))
    for r in rows:
        print(line(r))


def sem_precision():
    """sem_score.py 가 쓴 채점 결과에서 모델별 평균 정밀도@5"""
    with open(os.path.join(RES, "sem_score.txt"), encoding="utf-8") as f:
        return {m.group(1): m.group(2) for m in re.finditer(r"^## (\S+): 평균 (\d+%)", f.read(), re.M)}


def pairs():
    d = load("pair_bench.json")
    print("# 헷갈리는 쌍 200개 (같은 가게 100 : 같은 건물의 다른 가게 100), 개발용 정답지\n")
    rows = []
    for k, name in [("rule_v1", "규칙 v1"), ("claude-haiku-5-5", "Claude Haiku"), ("claude-sonnet-5-5", "Claude Sonnet")]:
        r = d[k]
        rows.append([name, f"{r['precision']}%", f"{r['recall']}%", f"{r['fn']}쌍", f"{r['fp']}쌍"])
    table(["방법", "정밀도", "재현율", "놓친 같은 가게", "잘못 매칭"], rows)


def llm():
    d = load("parse_bench.json")
    print("# 문장 52개를 {장소, 검색어}로 나누기. CPU 2코어 (Claude 는 API)\n")
    rows = [[name, f"{d[k]['allStrict']}%", f"{d[k]['msMedian'] / 1000:.2f}초", size] for k, name, size in [
        ("claude", "Claude Haiku (API)", "-"),
        ("kanana-1.5-2.1b-q8", "Kanana 1.5 2.1B", "2,470MB"),
        ("qwen3.5-0.8b-q8", "Qwen3.5 0.8B", "812MB"),
    ]]
    table(["모델", "정확도", "시간(중앙값)", "모델 파일"], rows)


def tagger():
    d = load("parse_heldout_bench.json")
    print("# 학습에 안 쓴 새 문장 19개. 파이썬, CPU 2코어 (Claude 는 API)\n")
    rows = [[name, n, f"{d[k]['allStrict']}%", f"{d[k]['msMedian'] / 1000:.3f}초", size] for k, name, n, size in [
        ("tagger-fp32", "KoELECTRA-Small", "592", "54MB"),
        ("tagger-v2", "KoELECTRA-Small", "2,813", "54MB"),
        ("tagger-roberta-base", "klue/roberta-base", "592", "420MB"),
        ("tagger-roberta-base-v2", "klue/roberta-base", "2,813", "420MB"),
        ("claude", "Claude Haiku (API)", "-", "-"),
    ]]
    table(["모델", "학습 문장", "정확도", "시간(중앙값)", "모델 파일"], rows)


def tagger_q8():
    a, b = load("parse_bench.json"), load("parse_heldout_bench.json")
    print("# klue/roberta-base (학습 문장 2,813개). 서비스 코드(Node), 이 맥\n")
    rows = [[name, size, f"{a[k]['allStrict']}%", f"{b[k]['allStrict']}%", f"{b[k]['msMedian']}ms"] for k, name, size in [
        ("tagger", "fp32", "440MB"), ("tagger@q8", "int8", "111MB")]]
    table(["판", "모델 파일", "52문장 정확도", "새 19문장 정확도", "시간(중앙값)"], rows)


def embed():
    b, p = load("sem_bench_rerun.json"), sem_precision()
    print("# 질문 20개 × 상위 5곳, AI 판정자 3명 다수결. 원본(fp32), 같은 날 같은 맥\n")
    rows = [[name, p[k], f"{b[k]['queryMsMedian']}ms", f"{b[k]['fileMb']:,}MB"] for k, name in [
        ("e5-small@fp32", "multilingual-e5-small"), ("e5-base@fp32", "multilingual-e5-base"), ("bge-m3@fp32", "bge-m3")]]
    table(["모델", "정밀도@5", "검색어 응답", "모델 파일"], rows)


def quant():
    b, p = load("sem_bench_rerun.json"), sem_precision()
    print("# bge-m3 판별 비교. 같은 정답지, 같은 날 같은 맥\n")
    rows = []
    for dt, name in [("fp32", "fp32 (원본)"), ("fp16", "fp16"), ("q8", "int8"), ("q4", "q4")]:
        r = b[f"bge-m3@{dt}"]
        same = f"{r['vsFp32']['top5Overlap']:.0%}" if r["vsFp32"] else "-"
        rows.append([name, f"{r['fileMb']:,}MB", p[f"bge-m3@{dt}"], f"{r['queryMsMedian']}ms", same])
    table(["판", "모델 파일", "정밀도@5", "검색어 응답", "상위 5곳이 원본과 같음"], rows)


def split():
    d = load("split_bench.json")
    s = d["summary"]
    print(f"# 장소와 검색어가 있는 문장 {s['sentences']}개. 결과 상위 10곳 중 장소 5km 안 비율\n")
    table(["방식", "5km 안"], [["문장 통째로 의미 검색", f"{s['wholeNear']:.1%}"], ["{장소, 검색어}로 나눠서", f"{s['splitNear']:.1%}"]])
    print()
    for o in d["sentences"]:
        if o["id"] in ("p01", "p03"):
            print(f"\"{o['text']}\" 상위 3곳")
            for k, name in [("whole", "통째로"), ("split", "나눠서")]:
                print(f"  {name}: " + ", ".join(f"{h['name']}({h['distance'] / 1000:.1f}km)" for h in o[k]["hits"][:3]))


def map_():
    d = load("map_bench.json")["summary"]
    print("# 인증 가게 7.5만 곳 그리기. 크롬 1280×800, 배경 지도 없음, 3번 중앙값")
    print("# 시간 = 지도가 준비된 뒤부터 점이 다 그려질 때까지 (페이지 코드 받는 시간은 세 방식이 같아서 뺐다)\n")
    rows = []
    for net in ["제한 없음", "10Mbps"]:
        for view, vname in [("korea", "전국 (z7)"), ("daejeon", "대전역 (z14)")]:
            for mode, mname in [("markers", "마커"), ("geojson", "GeoJSON 통째로"), ("tiles", "벡터 타일 (MVT)")]:
                r = d[f"{net}/{view}/{mode}"]
                size = f"{r['bytes'] / 1e6:.1f}MB" if r["bytes"] >= 1e6 else f"{r['bytes'] / 1e3:.0f}KB"
                rows.append([net, vname, mname, f"{r['drawMs'] / 1000:.2f}초", size, f"{r['fps']:.0f}"])
    table(["네트워크", "화면", "방식", "다 그려질 때까지", "받은 데이터", "움직일 때 fps"], rows)


if __name__ == "__main__":
    {"pairs": pairs, "llm": llm, "tagger": tagger, "tagger-q8": tagger_q8, "embed": embed, "quant": quant,
     "split": split, "map": map_}[sys.argv[1]]()
