/**
 * 문장 나누기 태깅 모델 (AI, klue/roberta-base): 낱말 조각마다 장소 / 검색어 / 버림 중 하나를 고른다. 결정 일지 47-3·48·52번.
 *
 * 글을 쓰지 않고 문장에서 글자를 골라내기만 한다 → 한 번 읽으면 끝나서 빠르고(문장당 수 ms), 문장에 없는 말은 낼 수 없다.
 * 학습·ONNX 내보내기는 scripts/tag_model.py (train → export, --base roberta-base --data v2).
 * 모델 파일은 data/processed/tagger-roberta-base-v2/ (440MB. 다시 만들 수 있어 깃에 안 올린다)
 * 임베딩(packages/embed)과 같은 도구(transformers.js)로 서버 안에서 돈다. 키·비용이 없다.
 */
import { AutoModelForTokenClassification, AutoTokenizer, env, Tensor } from "@huggingface/transformers";
import { join } from "node:path";
import type { Understood } from "./ask.js";

// transformers.js 는 '모델 폴더 위치 + 이름'으로 내 컴퓨터의 모델을 찾는다.
// 임베딩 모델(Xenova/bge-m3)은 이 위치에 없으므로 전처럼 내려받은 캐시에서 불러온다
env.localModelPath = join(import.meta.dirname, "..", "..", "..", "data", "processed");
// 서비스 모델: roberta-base + 학습 문장 2,813개 (결정 52번). 새 19문장 78.9% (KoELECTRA 47.4%, Claude 57.9%).
// 비교용으로 TAGGER_MODEL=tagger 를 주면 처음 KoELECTRA(54MB)로 돌아간다
const NAME = process.env.TAGGER_MODEL ?? "tagger-roberta-base-v2";
const LABELS = ["O", "PLACE", "QUERY"] as const;   // 버림 / 장소 / 검색어 (학습 때와 같은 순서)

type Loaded = { tokenizer: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>; model: Awaited<ReturnType<typeof AutoModelForTokenClassification.from_pretrained>> };
let loaded: Promise<Loaded> | null = null;

/** 처음 쓸 때 한 번만 불러온다. 파일이 없으면 어떻게 만드는지 알려 준다 */
function load(): Promise<Loaded> {
  loaded ??= (async () => {
    try {
      const opts = { local_files_only: true } as const;
      return {
        tokenizer: await AutoTokenizer.from_pretrained(NAME, opts),
        // 정밀도: 기본 fp32. TAGGER_DTYPE=q8 이면 int8 판(model_quantized.onnx, tag_model.py quantize)으로 비교한다 (결정 61번)
        model: await AutoModelForTokenClassification.from_pretrained(NAME, { ...opts, dtype: process.env.TAGGER_DTYPE === "q8" ? "q8" : "fp32" }),
      };
    } catch (err) {
      loaded = null;
      throw new Error(`태깅 모델 파일이 없다 (${env.localModelPath}/${NAME}). uv run scripts/tag_model.py train → export (--base roberta-base --data v2) 로 만든다`, { cause: err });
    }
  })();
  return loaded;
}

/**
 * 조각 → 문장 속 글자 위치. 파이썬 토크나이저는 위치를 알려 주지만 transformers.js 는 안 알려 줘서 직접 맞춘다.
 * '##' 로 시작하는 조각은 앞 조각에 바로 붙고, 아니면 띄어쓰기를 건너뛴다. 이 모델은 대소문자·글자 모양을 바꾸지 않는다
 */
function offsets(text: string, tokens: string[]): [number, number][] {
  const out: [number, number][] = [];
  let pos = 0;
  for (const t of tokens) {
    const cont = t.startsWith("##");
    const piece = cont ? t.slice(2) : t;
    if (!cont) while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (t === "[UNK]") {   // 모르는 글자: 다음 띄어쓰기까지를 이 조각으로 본다
      const end = text.slice(pos).search(/\s/);
      out.push([pos, end < 0 ? text.length : pos + end]);
    } else if (text.startsWith(piece, pos)) {
      out.push([pos, pos + piece.length]);
    } else {
      out.push([pos, pos]);   // 못 맞추면 빈 자리 (그 조각은 버림 취급)
      continue;
    }
    pos = out[out.length - 1][1];
  }
  return out;
}

/** 문장 → { 장소, 검색문 }. 붙어 있는 조각은 한 낱말, 띄어 있으면 다른 낱말 (scripts/tag_model.py 의 decode 와 같다) */
export async function tag(text: string): Promise<Understood> {
  const { tokenizer, model } = await load();
  const tokens = tokenizer.tokenize(text);
  const inputs = tokenizer(text);   // [CLS] 조각들 [SEP]
  const { logits } = (await model(inputs)) as { logits: Tensor };
  const [, n, k] = logits.dims;
  const scores = logits.data as Float32Array;
  const pred = Array.from({ length: n }, (_, i) => {
    const row = scores.subarray(i * k, i * k + k);
    return LABELS[row.indexOf(Math.max(...row))];
  }).slice(1, n - 1);   // [CLS]·[SEP] 빼기

  const groups: Record<"PLACE" | "QUERY", [number, number][]> = { PLACE: [], QUERY: [] };
  offsets(text, tokens).forEach(([s, e], i) => {
    const label = pred[i];
    if (s === e || !label || label === "O") return;
    const g = groups[label];
    const last = g[g.length - 1];
    if (last && last[1] === s) last[1] = e;   // 바로 앞 조각에 이어 붙는다 ('춘천' + '역')
    else g.push([s, e]);
  });
  const words = (g: [number, number][]) => g.map(([s, e]) => text.slice(s, e)).join(" ");
  return { place: words(groups.PLACE), query: words(groups.QUERY) };
}
