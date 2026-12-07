# /// script
# requires-python = ">=3.12"
# dependencies = ["torch", "transformers", "onnx", "onnxruntime"]
# ///
"""문장 나누기 태깅 모델: 낱말 조각마다 장소 / 검색어 / 버림 중 하나를 고른다. 결정 일지 47-3번.

Claude 나 작은 LLM 은 답을 한 글자씩 '써서' 만든다. 이 일은 사실 문장에서 글자를 '골라내는' 일이라
글을 쓰지 않는 모델(BERT 계열, KoELECTRA-Small 1,400만 매개변수)에 조각마다 표시만 붙이게 한다.
그래서 답의 모양이 깨지거나, 없는 말을 지어내는 일이 구조상 생기지 않는다.

사용: uv run scripts/tag_model.py train          → data/processed/tagger/ (모델, 다시 만들 수 있어 올리지 않는다)
      uv run scripts/tag_model.py export         → data/processed/tagger/onnx/model.onnx (서비스용. Node 서버가 transformers.js 로 돌린다)
      uv run scripts/tag_model.py serve [--q8]   → http://127.0.0.1:8792/parse  (파이썬으로 잰 비교용. parse_bench.ts tagger-fp32)
      뒤에 --base roberta-base 를 붙이면 더 큰 기본 모델로 (결정 50번). 폴더는 data/processed/tagger-roberta-base/
      뒤에 --data v2 를 붙이면 늘린 학습 문장(tag_train_v2.csv, 결정 51번)으로. 폴더 이름 끝에 -v2

학습 문장: data/labels/tag_train.csv (Claude 가 만든 592문장, apps/server/src/tag_data.ts). 시험 문제는 학습에 쓰지 않는다
"""
import csv
import json
import os
import random
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import torch
from transformers import AutoModelForTokenClassification, AutoTokenizer, DataCollatorForTokenClassification

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
# 기본 모델: 이름 → (Hugging Face 모델, 학습률, 저장 폴더). 서비스는 koelectra-small (결정 48번)
# 큰 모델은 학습률을 낮춘다 — 이미 배운 것을 크게 흔들지 않게 (BERT 계열 파인튜닝의 흔한 값 5e-5)
BASES = {
    "koelectra-small": ("monologg/koelectra-small-v3-discriminator", 1e-4, "tagger"),        # 1,400만 매개변수
    "roberta-base": ("klue/roberta-base", 5e-5, "tagger-roberta-base"),                      # 1.1억 매개변수
}
_name = sys.argv[sys.argv.index("--base") + 1] if "--base" in sys.argv else "koelectra-small"
BASE, LR, _dir = BASES[_name]
_data = sys.argv[sys.argv.index("--data") + 1] if "--data" in sys.argv else "v1"
TRAIN = os.path.join(ROOT, "data", "labels", "tag_train.csv" if _data == "v1" else f"tag_train_{_data}.csv")
OUT = os.path.join(ROOT, "data", "processed", _dir if _data == "v1" else f"{_dir}-{_data}")
LABELS = ["O", "PLACE", "QUERY"]   # 버림 / 장소 / 검색어
PORT = 8792


def strip_jip(w):
    """'국밥집' → '국밥'. 채점·검색이 쓰는 vibe.ts 의 wordsOf 와 같은 규칙 (정답 모양을 하나로 맞춘다)"""
    return w[:-1] if w.endswith("집") and len(w) > 2 else w


def char_labels(text, place, query):
    """문장의 글자마다 표시. 정답 낱말이 문장 어디에 있는지 찾아서 칠한다"""
    marks = [0] * len(text)

    def paint(word, label, start=0):
        i = text.find(word, start)
        if i < 0:
            return False
        for k in range(i, i + len(word)):
            marks[k] = label
        return True

    if place:
        paint(place, 1)
    for w in query.split():
        w = strip_jip(w)
        # 장소와 겹치지 않는 자리를 찾는다 ('명동 칼국수'의 장소 '명동'과 가게 '명동교자'처럼 같은 글자가 두 번 나올 수 있다)
        i = 0
        while (j := text.find(w, i)) >= 0 and any(marks[k] == 1 for k in range(j, j + len(w))):
            i = j + 1
        paint(w, 2, i)
    return marks


def encode(tok, text, marks=None):
    enc = tok(text, return_offsets_mapping=True, truncation=True, max_length=64)
    offsets = enc.pop("offset_mapping")
    if marks is None:
        return enc, offsets
    # 조각의 첫 글자 표시를 조각 표시로. 특수 조각([CLS] 등)은 -100 = 채점에서 뺀다
    enc["labels"] = [-100 if s == e else marks[s] for s, e in offsets]
    return enc, offsets


def decode(text, offsets, preds):
    """조각 표시 → { place, query }. 붙어 있는 조각은 한 낱말, 띄어 있으면 다른 낱말"""
    groups = {1: [], 2: []}
    for (s, e), p in zip(offsets, preds):
        if s == e or p == 0:
            continue
        g = groups[p]
        if g and g[-1][1] == s:   # 바로 앞 조각에 이어 붙는다 ('춘천' + '역')
            g[-1][1] = e
        else:
            g.append([s, e])
    words = lambda label: [text[s:e] for s, e in groups[label]]
    return {"place": " ".join(words(1)), "query": " ".join(words(2))}


def train():
    random.seed(0)
    torch.manual_seed(0)
    with open(TRAIN, encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    random.shuffle(rows)
    n_val = len(rows) // 10   # 10% 는 학습에 안 쓰고 지켜본다 (외워 버리는지 확인)
    val, tr = rows[:n_val], rows[n_val:]

    tok = AutoTokenizer.from_pretrained(BASE)
    model = AutoModelForTokenClassification.from_pretrained(
        BASE, num_labels=len(LABELS), id2label=dict(enumerate(LABELS)), label2id={l: i for i, l in enumerate(LABELS)})
    data = [encode(tok, r["text"], char_labels(r["text"], r["place"], r["query"]))[0] for r in tr]
    opt = torch.optim.AdamW(model.parameters(), lr=LR)
    collate = DataCollatorForTokenClassification(tok)   # 길이를 맞추고 정답 칸은 -100 으로 채운다

    def exact(rs):
        """학습에 안 쓴 문장에서 장소·검색문이 둘 다 정답과 같은 비율"""
        model.eval()
        ok = 0
        with torch.no_grad():
            for r in rs:
                enc, offs = encode(tok, r["text"])
                pred = model(**{k: torch.tensor([v]) for k, v in enc.items()}).logits[0].argmax(-1).tolist()
                d = decode(r["text"], offs, pred)
                gold_q = " ".join(strip_jip(w) for w in r["query"].split())
                ok += d["place"] == r["place"] and d["query"] == gold_q
        model.train()
        return ok / len(rs)

    t0 = time.time()
    for epoch in range(15):
        random.shuffle(data)
        total = 0.0
        for i in range(0, len(data), 16):
            batch = collate(data[i:i + 16])
            loss = model(**batch).loss
            loss.backward()
            opt.step()
            opt.zero_grad()
            total += loss.item()
        print(f"  {epoch + 1:2d}번째  손실 {total / (len(data) / 16):.3f}  지켜본 문장 정답률 {exact(val):.1%}", flush=True)
    print(f"학습 {len(tr)}문장, {time.time() - t0:.0f}초")
    os.makedirs(OUT, exist_ok=True)
    model.save_pretrained(OUT)
    tok.save_pretrained(OUT)


def serve(q8):
    # 배포할 서버처럼 CPU 2개만 쓴다 (Oracle 무료 서버가 2코어. 작은 LLM 비교 때와 같은 조건)
    torch.set_num_threads(2)
    tok = AutoTokenizer.from_pretrained(OUT)
    model = AutoModelForTokenClassification.from_pretrained(OUT).eval()
    if q8:
        # int8: 계산 대부분인 Linear 층만 8비트로 (임베딩 모델 q8 과 같은 생각)
        # ARM(맥, Oracle 무료 서버)은 int8 계산 엔진을 직접 골라야 한다. 안 고르면 'NoQEngine' 오류
        torch.backends.quantized.engine = "qnnpack"
        model = torch.ao.quantization.quantize_dynamic(model, {torch.nn.Linear}, dtype=torch.qint8)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            text = json.loads(self.rfile.read(int(self.headers["content-length"])))["text"]
            enc, offs = encode(tok, text)
            with torch.no_grad():
                pred = model(**{k: torch.tensor([v]) for k, v in enc.items()}).logits[0].argmax(-1).tolist()
            body = json.dumps(decode(text, offs, pred), ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    print(f"태깅 모델 {_name} 학습문장 {_data} {'q8' if q8 else 'fp32'} → http://127.0.0.1:{PORT}/parse", flush=True)
    HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


def export():
    """서비스 서버는 Node 라서 PyTorch 를 못 쓴다. 임베딩 모델처럼 ONNX 로 바꿔 transformers.js 로 돌린다.
    양자화하지 않는다: q8 은 빠르지 않았고 한 문장을 더 틀렸다 (결정 47-3번). 56MB 는 그냥 들어간다"""
    tok = AutoTokenizer.from_pretrained(OUT)
    model = AutoModelForTokenClassification.from_pretrained(OUT).eval()
    enc = tok("대전역 근처 국밥", return_tensors="pt")
    names = ["input_ids", "attention_mask", "token_type_ids"]
    os.makedirs(os.path.join(OUT, "onnx"), exist_ok=True)
    path = os.path.join(OUT, "onnx", "model.onnx")
    seq = {0: "batch", 1: "seq"}   # 문장 길이가 매번 달라서 길이 축을 열어 둔다
    torch.onnx.export(model, tuple(enc[n] for n in names), path, input_names=names, output_names=["logits"],
                      dynamic_axes={**{n: seq for n in names}, "logits": seq}, dynamo=False)
    print(f"{path}  {os.path.getsize(path) / 1e6:.0f}MB")


def quantize():
    """ONNX 모델을 int8 로 (결정 61번). 47-3번은 작은 KoELECTRA(56MB)로만 재서 '필요 없다'고 했는데,
    roberta-base 는 440MB 라 다시 잰다. transformers.js 는 dtype 'q8' 일 때 model_quantized.onnx 를 찾는다"""
    from onnxruntime.quantization import QuantType, quantize_dynamic
    src = os.path.join(OUT, "onnx", "model.onnx")
    dst = os.path.join(OUT, "onnx", "model_quantized.onnx")
    # 동적 양자화: 가중치만 미리 int8 로 바꾸고, 계산 중간값은 문장마다 그때그때 바꾼다 (학습 다시 안 함)
    quantize_dynamic(src, dst, weight_type=QuantType.QInt8)
    print(f"{dst}  {os.path.getsize(src) / 1e6:.0f}MB → {os.path.getsize(dst) / 1e6:.0f}MB")


if __name__ == "__main__":
    {"train": train, "export": export, "quantize": quantize, "serve": lambda: serve("--q8" in sys.argv)}[sys.argv[1]]()
