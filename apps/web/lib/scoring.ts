/** 점수 계산, 규칙 기반 검사, chrF, 문자 단위 diff */
import type {
  BubbleEval,
  ErrorCategory,
  EvalSummary,
  GlossaryEntry,
  JudgeError,
  Severity,
  TranslationItem,
} from "./types";

export const SEVERITY_WEIGHT: Record<Severity, number> = { minor: 1, major: 5, critical: 10 };
export const CATEGORIES: ErrorCategory[] = [
  "accuracy",
  "fluency",
  "terminology",
  "style",
  "localization",
  "length",
];
export const CATEGORY_KO: Record<ErrorCategory, string> = {
  accuracy: "정확성",
  fluency: "유창성",
  terminology: "용어",
  style: "스타일",
  localization: "현지화",
  length: "길이",
};

/** 표시 폭: 전각(한글·가나·한자 등)=2, 그 외=1. 말풍선 수용 가능성의 근사치 */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s.replace(/\s+/g, " ")) {
    const c = ch.codePointAt(0)!;
    w += c >= 0x1100 && !(c >= 0x2000 && c <= 0x2e7f) ? 2 : 1;
  }
  return w;
}

/**
 * 표시 폭이 원문보다 지나치게 긴가. 원문이 아주 짧은 줄(이름 한 마디, 감탄사)은 비율이 의미가 없어 뺀다:
 * "고수!" → "コリアンダー!" 는 3.5배지만 말풍선에는 들어가고, 줄이려면 이름을 바꿔야 한다
 */
export const LONG_RATIO = 1.6;
export function tooLong(source: string, translation: string): boolean {
  return displayWidth(source) >= 10 && lengthRatio(source, translation) > LONG_RATIO;
}

export function lengthRatio(source: string, translation: string): number {
  const s = displayWidth(source);
  return s ? displayWidth(translation) / s : 1;
}

/**
 * 규칙 기반 검사 (LLM 없이 결정적으로 잡을 수 있는 것).
 * - 용어집 위반: 원문에 용어가 있는데 번역문에 지정 번역이 없음
 * - 빈 번역
 */
export function ruleChecks(t: TranslationItem, glossary: GlossaryEntry[]): JudgeError[] {
  const errors: JudgeError[] = [];
  if (t.skipped) return errors;
  if (t.source.trim() && !t.translation.trim()) {
    errors.push({
      category: "accuracy",
      subtype: "omission",
      severity: "critical",
      evidence: t.source,
      explanation: "번역문이 비어 있습니다.",
      origin: "rule",
    });
  }
  // 줄 나눔 표시(/)가 번역문에 그대로 남으면 식자할 수 없다
  if (!t.source.includes("/") && /\s\/\s|\S\/\s|\s\/\S/.test(t.translation)) {
    errors.push({
      category: "fluency",
      subtype: "format",
      severity: "major",
      evidence: "/",
      explanation: "번역문에 구분자 '/' 가 남아 있습니다. 말풍선에 그대로 넣을 수 없습니다.",
      origin: "rule",
    });
  }
  for (const g of glossary) {
    if (!g.source || !g.target) continue;
    if (t.source.includes(g.source) && !t.translation.toLowerCase().includes(g.target.toLowerCase())) {
      errors.push({
        category: "terminology",
        severity: "major",
        evidence: g.source,
        explanation: `용어집 위반: "${g.source}"는 "${g.target}"(으)로 번역해야 합니다.`,
        origin: "rule",
      });
    }
  }
  return errors;
}

export function scoreBubble(bubble_id: string, errors: JudgeError[], judged = true): BubbleEval {
  const penalty = errors.reduce((s, e) => s + SEVERITY_WEIGHT[e.severity], 0);
  // 말풍선 하나에서 critical 1개(10점) = 0점. minor 1개 = 90점.
  return { bubble_id, errors, penalty, score: Math.max(0, 100 - penalty * 10), judged };
}

export function summarize(bubbles: BubbleEval[], sourceChars: number): EvalSummary {
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<ErrorCategory, number>;
  const bySeverity: Record<Severity, number> = { minor: 0, major: 0, critical: 0 };
  let totalPenalty = 0;
  for (const b of bubbles) {
    totalPenalty += b.penalty;
    for (const e of b.errors) {
      byCategory[e.category]++;
      bySeverity[e.severity]++;
    }
  }
  return {
    bubbles,
    pageScore: bubbles.length
      ? Math.round((bubbles.reduce((s, b) => s + b.score, 0) / bubbles.length) * 10) / 10
      : 0,
    penaltyPer100Chars: sourceChars ? Math.round((totalPenalty / sourceChars) * 1000) / 10 : 0,
    byCategory,
    bySeverity,
    totalPenalty,
  };
}

/** judge 출력 정규화: 모르는 카테고리·심각도는 버리지 않고 가장 가까운 값으로 */
export function normalizeError(raw: any): JudgeError | null {
  if (!raw || typeof raw !== "object") return null;
  const cat = String(raw.category ?? "").toLowerCase();
  const sev = String(raw.severity ?? "").toLowerCase();
  const category = (CATEGORIES as string[]).includes(cat)
    ? (cat as ErrorCategory)
    : ["mistranslation", "omission", "addition"].includes(cat)
      ? "accuracy"
      : null;
  if (!category) return null;
  // 길이는 Judge 가 판정하지 않는다: 같은 번역문에 실행마다 다른 판정이 나왔고, 표시 폭으로 직접 잴 수 있다
  if (category === "length") return null;
  const severity: Severity = sev === "critical" ? "critical" : sev === "major" ? "major" : "minor";
  return {
    category,
    subtype: raw.subtype ? String(raw.subtype) : category === "accuracy" && cat !== "accuracy" ? cat : undefined,
    severity,
    evidence: String(raw.evidence ?? ""),
    explanation: String(raw.explanation ?? ""),
    origin: "judge",
  };
}

// ───────── chrF (참조 번역이 있을 때) ─────────
function ngrams(s: string, n: number): Map<string, number> {
  const m = new Map<string, number>();
  const t = s.replace(/\s+/g, "");
  for (let i = 0; i + n <= t.length; i++) {
    const g = t.slice(i, i + n);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** chrF (문자 n-gram F-score, n=1..6, β=2). 0~100. 짧은 대사에 맞게 존재하는 n 만 평균 */
export function chrF(hyp: string, ref: string, maxN = 6, beta = 2): number {
  let pSum = 0;
  let rSum = 0;
  let count = 0;
  for (let n = 1; n <= maxN; n++) {
    const h = ngrams(hyp, n);
    const r = ngrams(ref, n);
    const hTotal = [...h.values()].reduce((a, b) => a + b, 0);
    const rTotal = [...r.values()].reduce((a, b) => a + b, 0);
    if (!hTotal || !rTotal) continue;
    let match = 0;
    for (const [g, c] of h) match += Math.min(c, r.get(g) ?? 0);
    pSum += match / hTotal;
    rSum += match / rTotal;
    count++;
  }
  if (!count) return 0;
  const p = pSum / count;
  const r = rSum / count;
  if (p + r === 0) return 0;
  const b2 = beta * beta;
  return Math.round(((1 + b2) * p * r) / (b2 * p + r) * 1000) / 10;
}

// ───────── 문자 단위 diff (비교 모드 하이라이트) ─────────
export type DiffPart = { text: string; changed: boolean };

export function diffChars(a: string, b: string): { a: DiffPart[]; b: DiffPart[] } {
  const A = [...a];
  const B = [...b];
  const n = A.length;
  const m = B.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const outA: DiffPart[] = [];
  const outB: DiffPart[] = [];
  const push = (arr: DiffPart[], ch: string, changed: boolean) => {
    const last = arr[arr.length - 1];
    if (last && last.changed === changed) last.text += ch;
    else arr.push({ text: ch, changed });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      push(outA, A[i++], false);
      push(outB, B[j++], false);
    } else if (dp[i + 1][j] >= dp[i][j + 1]) push(outA, A[i++], true);
    else push(outB, B[j++], true);
  }
  while (i < n) push(outA, A[i++], true);
  while (j < m) push(outB, B[j++], true);
  return { a: outA, b: outB };
}

// ───────── 문자열 유사도 · 원본 텍스트(정답) 대조 ─────────
/** 비교용 정규화: 공백 제거, 줄임표·물결 등 표기 흔들림 통일, 같은 토큰의 연속 반복 축약 */
export function normText(s: string): string {
  const tokens = s.replace(/…/g, "...").replace(/[~〜～]/g, "~").replace(/！/g, "!").replace(/？/g, "?").split(/\s+/).filter(Boolean);
  const dedup = tokens.filter((t, i) => i === 0 || t !== tokens[i - 1]);
  return dedup.join("").toLowerCase();
}

export function levenshtein(a: string, b: string): number {
  const A = [...a];
  const B = [...b];
  let prev = Array.from({ length: B.length + 1 }, (_, j) => j);
  for (let i = 1; i <= A.length; i++) {
    const cur = [i];
    for (let j = 1; j <= B.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[B.length];
}

/** 0~1. 1 이면 (정규화 후) 동일 */
export function similarity(a: string, b: string): number {
  const x = normText(a);
  const y = normText(b);
  const len = Math.max([...x].length, [...y].length);
  return len ? 1 - levenshtein(x, y) / len : 1;
}

/**
 * OCR 결과와 원본 텍스트 블록을 내용 유사도로 짝짓는다 (위치 정보 없이, 유사도 높은 쌍부터 탐욕적으로).
 * - 짝이 된 쌍: 문자 오류율(CER) = 편집거리 / 정답 길이
 * - 짝 없는 정답: 검출 누락이거나 OCR 이 크게 틀린 것
 */
/** 글자만 남긴다 (문장부호·기호·공백 제거). 줄임표·하이픈·띄어쓰기 차이를 오독으로 세지 않기 위한 비교용 */
export function lettersOnly(s: string): string {
  return normText(s).replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * OCR 결과와 원본 텍스트(정답)를 내용 유사도로 짝짓고 문자 오류율을 잰다.
 * cer 는 글자만 비교한 값(문장부호·공백 무시), cerRaw 는 문장부호까지 포함한 값이다.
 * truthIndex 는 원본에서의 순서: 읽는 순서를 정답과 비교하는 데 쓴다.
 */
/** 같은 조각이 되풀이된 글("짹짹짹짹", "Clap Clap")은 조각 하나로 줄인다. 효과음은 몇 번 되풀이해 그렸는지가 판마다 다르다 */
export function unrepeat(s: string): string {
  const a = [...s];
  for (let p = 1; p <= a.length / 2; p++) {
    if (a.length % p) continue;
    const unit = a.slice(0, p).join("");
    if (unit.repeat(a.length / p) === s) return unit;
  }
  return s;
}

export function matchTruth(
  items: { id: string; text: string }[],
  truthBlocks: string[],
): {
  perItem: Map<string, { truth: string; cer: number; cerRaw: number; truthIndex: number }>;
  unmatched: string[];
  absorbed: number;
  cer: number;
  cerRaw: number;
  matched: number;
  total: number;
} {
  // 같은 효과음이 여러 번 그려진 경우(예: 짝짝 ×16)는 한 종류로 본다. 순서는 처음 나온 위치
  const seen = new Map<string, { text: string; index: number }>();
  truthBlocks.forEach((t, index) => {
    const k = normText(t);
    if (k && !seen.has(k)) seen.set(k, { text: t, index });
  });
  const truths = [...seen.values()];
  // 글자가 있는 블록은 글자만으로, 기호뿐인 블록("!!!")은 기호까지 포함해 비교한다
  const key = (t: string) => unrepeat(lettersOnly(t)) || normText(t);
  const sim = (a: string, b: string) => {
    const x = key(a);
    const y = key(b);
    const len = Math.max([...x].length, [...y].length);
    return len ? 1 - levenshtein(x, y) / len : 1;
  };
  const pairs: { i: number; j: number; sim: number }[] = [];
  items.forEach((it, i) => truths.forEach((t, j) => pairs.push({ i, j, sim: sim(it.text, t.text) })));
  pairs.sort((a, b) => b.sim - a.sim);
  const usedI = new Set<number>();
  const usedJ = new Set<number>();
  const perItem = new Map<string, { truth: string; cer: number; cerRaw: number; truthIndex: number }>();
  const tot = { edits: 0, chars: 0, editsRaw: 0, charsRaw: 0 };
  const rate = (d: number, len: number) => (len ? Math.round((d / len) * 1000) / 1000 : 0);
  for (const p of pairs) {
    if (p.sim < 0.5) break;
    if (usedI.has(p.i) || usedJ.has(p.j)) continue;
    usedI.add(p.i);
    usedJ.add(p.j);
    const t = truths[p.j];
    const strictT = key(t.text);
    const d = levenshtein(key(items[p.i].text), strictT);
    const rawT = unrepeat(normText(t.text));
    const dRaw = levenshtein(unrepeat(normText(items[p.i].text)), rawT);
    tot.edits += d;
    tot.chars += [...strictT].length;
    tot.editsRaw += dRaw;
    tot.charsRaw += [...rawT].length;
    perItem.set(items[p.i].id, { truth: t.text, cer: rate(d, [...strictT].length), cerRaw: rate(dRaw, [...rawT].length), truthIndex: t.index });
  }
  // 같은 효과음이 여러 군데 그려져 단위가 여럿이면, 같은 글의 단위는 같은 원본 블록과 짝짓는다 (원본 쪽은 한 종류로 합쳐 두었다)
  items.forEach((it, i) => {
    if (usedI.has(i)) return;
    const twin = items.find((x, k) => usedI.has(k) && perItem.has(x.id) && key(x.text) === key(it.text));
    if (twin) perItem.set(it.id, perItem.get(twin.id)!);
  });
  // 짝이 없는 원본 블록 중, 어떤 OCR 결과 안에 통째로 들어 있는 것은 누락이 아니다 (원본 쪽이 한 말풍선을 여러 블록으로 나눈 경우)
  const all = items.map((it) => lettersOnly(it.text));
  const rest = truths.filter((_, j) => !usedJ.has(j));
  // 기호뿐인 블록("...")은 바로 앞 원본 블록과 짝지은 판독의 끝에 그 기호가 붙어 있으면 그 말풍선의 일부다
  const itemOfTruth = new Map<number, string>();
  for (const [id, v] of perItem) itemOfTruth.set(v.truthIndex, id);
  const inside = (t: { text: string; index: number }) => {
    const k = lettersOnly(t.text);
    if (k) return all.some((x) => x.includes(k));
    const prevId = itemOfTruth.get(t.index - 1);
    const prev = prevId != null ? items.find((it) => it.id === prevId) : undefined;
    return !!prev && normText(prev.text).endsWith(normText(t.text));
  };
  // 원본이 한 말풍선을 여러 블록으로 나눈 경우("큰" / "박수" / "부탁드립니다!"): 그 판독에 들어 있는 조각을 모두 모아 합친 것과 비교한다.
  // 조각 하나하고만 비교하면 나머지 글자가 전부 오류로 세어진다
  for (const it of items) {
    const hit = perItem.get(it.id);
    if (!hit) continue;
    const text = lettersOnly(it.text);
    const pieces = rest.filter((t) => lettersOnly(t.text) && text.includes(lettersOnly(t.text)));
    if (!pieces.length) continue;
    const all2 = [truths.find((t) => t.index === hit.truthIndex)!, ...pieces]
      .map((t) => ({ k: lettersOnly(t.text), at: text.indexOf(lettersOnly(t.text)) }))
      .sort((a, b) => (a.at < 0 ? 1e9 : a.at) - (b.at < 0 ? 1e9 : b.at));
    const combined = all2.map((x) => x.k).join("");
    const before = levenshtein(text, key(hit.truth));
    const after = levenshtein(text, combined);
    if (after >= before) continue;
    tot.edits += after - before;
    tot.chars += [...combined].length - [...key(hit.truth)].length;
    hit.cer = rate(after, [...combined].length);
    hit.cerRaw = Math.min(hit.cerRaw, hit.cer);
    hit.truth = [hit.truth, ...pieces.map((t) => t.text)].join(" + ");
  }
  return {
    perItem,
    unmatched: rest.filter((t) => !inside(t)).map((t) => t.text),
    absorbed: rest.filter((t) => inside(t)).length,
    cer: rate(tot.edits, tot.chars),
    cerRaw: rate(tot.editsRaw, tot.charsRaw),
    matched: usedJ.size,
    total: truths.length,
  };
}

/** 주어진 순서에서, 이웃한 두 항목의 정답 순서가 맞는 비율. 짝지은 항목만 센다 */
export function orderAgreement(truthIndices: (number | undefined)[]): { rate: number; pairs: number } {
  const xs = truthIndices.filter((x): x is number => x != null);
  if (xs.length < 2) return { rate: 1, pairs: 0 };
  let ok = 0;
  for (let i = 1; i < xs.length; i++) if (xs[i] > xs[i - 1]) ok++;
  return { rate: Math.round((ok / (xs.length - 1)) * 1000) / 1000, pairs: xs.length - 1 };
}

export function snapToTruth(text: string, truthBlocks: string[], minSim = 0.6): string {
  let best = text;
  let bestSim = minSim;
  for (const t of truthBlocks) {
    const s = similarity(text, t);
    if (s > bestSim) {
      bestSim = s;
      best = t;
    }
  }
  return best;
}
