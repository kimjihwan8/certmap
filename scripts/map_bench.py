# /// script
# requires-python = ">=3.12"
# dependencies = ["playwright"]
# ///
"""지도 그리기 방식 비교: 마커 / GeoJSON 통째로 / 벡터 타일. 결정 일지 56·62번.

사용: uv run scripts/map_bench.py   (화면 개발 서버 5173·API 서버 8790 이 켜져 있어야 한다)
준비: apps/web/public/bench/points.geojson (인증 가게 7.5만 곳. 만드는 법은 결정 일지 56번)
쓰는 것: results/map_bench.json, results/map_bench.txt

크롬 창을 실제로 띄운다(headless 아님): 창 없이 돌리면 GPU 대신 CPU 가 그려서(소프트웨어 WebGL) 서비스와 조건이 달라진다.
매번 새 창(새 캐시)으로 연다 — 앞에서 받은 데이터를 다시 쓰면 처음 여는 사람의 시간이 아니다.

네트워크 두 가지:
  제한 없음  내 컴퓨터(localhost)에서 받는다. 받는 시간이 거의 0 이라 그리는 시간만 보인다
  10Mbps     내려받기 10Mbps·지연 40ms 로 묶는다 (크롬 개발자 도구의 네트워크 제한과 같은 기능). 실제로 인터넷에서 받는 경우에 가깝다
받은 데이터는 브라우저 네트워크 기록으로 센다 (지도 라이브러리가 웹 워커에서 받아서 페이지의 performance 기록에는 안 잡힌다).
"""
import json
import os
import statistics

from playwright.sync_api import TimeoutError as PwTimeout
from playwright.sync_api import sync_playwright

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
URL = "http://localhost:5173/bench.html?mode={mode}&view={view}"
MODES = ["tiles", "geojson", "markers"]
VIEWS = ["korea", "daejeon"]
NETS = {"제한 없음": None, "10Mbps": {"latency": 40, "downloadThroughput": 10e6 / 8, "uploadThroughput": 5e6 / 8}}
REPEAT = 3
TIMEOUT_MS = 180_000   # 3분 안에 다 못 그리면 '못 그림'으로 센다


def is_data(url):
    return "/bench/points" in url or "/api/tiles/" in url


def main():
    runs = []
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=False)
        for net, cond in NETS.items():
            for view in VIEWS:
                for mode in MODES:
                    for i in range(REPEAT):
                        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
                        page = ctx.new_page()
                        if cond:
                            cdp = ctx.new_cdp_session(page)
                            cdp.send("Network.enable")
                            cdp.send("Network.emulateNetworkConditions", {"offline": False, **cond})
                        got = []   # (요청 수, 바이트) — 워커가 보낸 요청도 컨텍스트 이벤트로 온다
                        ctx.on("requestfinished", lambda req: got.append(req.sizes()["responseBodySize"]) if is_data(req.url) else None)
                        try:
                            page.goto(URL.format(mode=mode, view=view))
                            page.wait_for_function("window.__bench", timeout=TIMEOUT_MS)
                            r = page.evaluate("window.__bench")
                            r.update(net=net, requests=len(got), bytes=sum(got))
                        except PwTimeout:
                            r = {"mode": mode, "view": view, "net": net, "timeout": True}
                        ctx.close()
                        runs.append(r)
                        print(f"  {net:6} {view:8} {mode:8} #{i + 1}  {r}", flush=True)
        browser.close()

    # 3번의 중앙값
    lines = ["# 지도 그리기 방식 비교 (인증 가게 7.5만 곳, 배경 지도 없음, 크롬 1280×800, 3번 중앙값)", "",
             "다 그려질 때까지 = 지도가 준비된 뒤(코드 받기 끝)부터 점이 다 그려질 때까지. 페이지 코드를 받는 시간은 세 방식이 같아서 뺐다", "",
             f"{'네트워크':<8}{'화면':<10}{'방식':<10}{'다 그려질 때까지':>12}{'받은 데이터':>12}{'요청 수':>8}{'움직일 때 fps':>12}"]
    summary = {}
    for net in NETS:
        for view in VIEWS:
            for mode in MODES:
                rs = [r for r in runs if r["net"] == net and r["view"] == view and r["mode"] == mode and not r.get("timeout")]
                key = f"{net}/{view}/{mode}"
                if not rs:
                    lines.append(f"{net:<8}{view:<10}{mode:<10}{'3분 안에 못 그림':>12}")
                    summary[key] = {"timeout": True}
                    continue
                med = lambda k: statistics.median(r[k] for r in rs)
                s = {"drawMs": med("drawMs"), "drawnMs": med("drawnMs"), "bytes": med("bytes"), "requests": med("requests"), "fps": med("fps"),
                     "domNodes": med("domNodes"), "runs": len(rs)}
                summary[key] = s
                size = f"{s['bytes'] / 1e6:.1f}MB" if s["bytes"] >= 1e6 else f"{s['bytes'] / 1e3:.0f}KB"
                lines.append(f"{net:<8}{view:<10}{mode:<10}{s['drawMs'] / 1000:>10.2f}초{size:>12}{s['requests']:>8.0f}{s['fps']:>12.0f}")
    text = "\n".join(lines)
    with open(os.path.join(ROOT, "results", "map_bench.txt"), "w", encoding="utf-8") as f:
        f.write(text + "\n")
    with open(os.path.join(ROOT, "results", "map_bench.json"), "w", encoding="utf-8") as f:
        json.dump({"summary": summary, "runs": runs}, f, ensure_ascii=False, indent=2)
    print(text)


if __name__ == "__main__":
    main()
