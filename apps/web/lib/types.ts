// ───────── 설정 ─────────
export type ProviderId = "anthropic" | "openai" | "gemini" | "openrouter" | "custom" | "claude-cli";
export type StageId = "ocr" | "translate" | "judge";
/** 번역 방향: "원문 언어 코드-번역 언어 코드" (예: "ko-ja"). 언어 목록은 lib/languages.ts */
export type Direction = string;

export interface ProviderConfig {
  apiKey: string;
  baseUrl: string; // custom 만 편집 가능, 나머지는 기본값
  useProxy: boolean; // CORS 가 막힐 때 Next.js route 로 중계
}

export interface StageModel {
  provider: ProviderId;
  model: string;
  /** $/1M tokens. 비워두면 내장 가격표 → 없으면 비용 미표시 */
  priceIn?: number;
  priceOut?: number;
}

export interface GlossaryEntry {
  source: string;
  target: string;
  note?: string;
}

export interface PipelineOptions {
  direction: Direction;
  readingDirection: "ltr" | "rtl";
  conf: number;
  overlap: number;
  tileRatio: number;
  ocrBatchSize: number;
  vlmOrderFix: boolean;
  contextN: number; // 이전 대사 몇 개를 번역 맥락으로 줄지
  useImageInTranslation: boolean;
  useImageInJudge: boolean;
  useGlossary: boolean;
  /** 장면 분석: 화자·등장인물 식별 + 박스 밖 텍스트 탐지 (구간당 VLM 1회) */
  sceneAnalysis: boolean;
  /** OCR 교차 확인: Judge 모델로 한 번 더 읽어 두 판독이 다른 말풍선을 표시 */
  ocrCrossCheck: boolean;
  /** 효과음 처리: 번역 / 원문 그대로 둠 / 번역 대상에서 뺌 */
  sfxPolicy: "translate" | "keep" | "skip";
  /** 검출이 놓친 텍스트를 VLM 이 찾으면 번역 단위로 추가한다 (위치는 대략) */
  recoverMissedText: boolean;
  /** Judge 반복 횟수 (1~3). 2 이상이면 점수 편차를 측정 */
  judgeRuns: number;
  glossary: GlossaryEntry[];
  /** 용어집이 샘플에서 온 것이면 그 샘플 id. 사람이 고치면 지운다 (샘플을 바꿀 때 사람이 만든 용어집을 덮어쓰지 않기 위한 표시) */
  glossarySample?: string;
  characterNotes: string;
  extraTranslationPrompt: string;
  /** 단계별 system 프롬프트 수정본. 비어 있으면 기본 프롬프트를 쓴다 */
  prompts: Partial<Record<PromptStage, string>>;
}

export type PromptStage = "ocr" | "order" | "scene" | "translate" | "judge";

export interface Settings {
  version: 1;
  providers: Record<ProviderId, ProviderConfig>;
  stages: Record<StageId, StageModel>;
  detectorUrl: string;
  rememberKeys: boolean;
  options: PipelineOptions;
}

// ───────── 검출 ─────────
export type BoxLabel = "bubble" | "text_bubble" | "text_free";

export interface DetBox {
  id: string;
  cls: number;
  label: BoxLabel;
  score: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  merged_from_tiles?: number[];
}

export interface DetectResult {
  model: { id: string; file: string; license: string };
  image: { width: number; height: number };
  params: Record<string, number>;
  tiles: { index: number; y0: number; y1: number }[];
  boxes: DetBox[];
  stats: { raw_boxes: number; merged_boxes: number };
  timing_ms: Record<string, number>;
}

/** OCR·번역의 단위. 말풍선(bubble + 안쪽 text_bubble) 또는 말풍선 밖 텍스트 */
export interface Unit {
  id: string; // 읽는 순서 확정 후 b1, b2 …
  kind: "bubble" | "free";
  box: { x1: number; y1: number; x2: number; y2: number }; // 화면 표시·crop 용 (말풍선 외곽)
  textBox?: { x1: number; y1: number; x2: number; y2: number };
  score: number;
  segment: number;
  order: number;
  orderSource: "geometry" | "vlm";
  /** VLM 보정 전, 기하 정렬만으로 정한 순서 (진단용) */
  geoOrder: number;
  /** 검출 박스 짝짓기 상태: 외곽+텍스트 / 외곽만 / 텍스트만 / 말풍선 밖 */
  pairing: "paired" | "bubble_only" | "text_only" | "free";
  /** 이 단위의 바탕이 된 검출 박스 id */
  detId: string;
  /** 검출이 놓친 것을 VLM 이 찾아 추가한 단위. 박스는 추정 위치다 */
  recovered?: boolean;
  /** 검출 영역 하나에 글 덩어리가 여럿이라 OCR 이 나눈 단위. 박스는 OCR 이 준 추정 위치다 */
  split?: boolean;
}

export type DiagStage = "detect" | "order" | "ocr" | "speaker" | "translate" | "judge";

/** 장면 분석이 식별한 등장인물. 대사를 화자별로 묶는 단위 */
export interface CastMember {
  id: string; // 등록부 id (p1 …). 예전 결과는 c1 …
  name: string;
  /** 이름이 작품 안에서 확인되지 않았다: name 은 겉모습 라벨일 뿐이다 */
  unnamed?: boolean;
  description: string;
  /** 등록부 대조 결과: 기존 인물과 일치 / 이번에 새로 등록 */
  match?: "known" | "new";
  confidence?: "high" | "low";
  /** 새로 등록했지만 이 기존 인물일 수도 있다고 본 후보 (사람이 확정) */
  maybe?: string;
  /** 등록부의 이 인물로 보고 붙였지만 확신이 없다: 말투는 이어 쓰되 사람의 확인이 필요하다 */
  tentative?: boolean;
  /** 대조를 확인한 근거 (인물 crop 과 기준 이미지를 일대일로 비교한 결과) */
  matchReason?: string;
  /** 겉과 속의 차이, 회귀·변장 같은 인물 설정 */
  persona?: string;
  /** 이 번역 방향에서 쓰는 말투 (등록부에 고정된 것의 사본) */
  voice?: { outer?: string; inner?: string; byListener?: { to: string; voice: string }[]; /** 한 장면의 대사만 보고 정한 임시 말투 */ provisional?: boolean };
}

/** 장면에서 찾은 인물의 위치. 화자 지정의 근거 */
export interface CastBox {
  id: string;
  form?: string;
  segment: number;
  box: { x1: number; y1: number; x2: number; y2: number };
  /** 이미지에 그린 표시 (같은 인물이 여러 번 나오면 p1, p1#2 …) */
  label?: string;
}

// ───────── 캐릭터 등록부 (작품 단위로 계속 유지) ─────────
export interface RegistryLine {
  image: string;
  text: string;
  type: LineType;
  to?: string | null;
  /** 이미지 안의 구간(장면) 번호. 말투가 몇 장면에서 확인됐는지 세는 데 쓴다 */
  seg?: number;
  /** 확신 없이 이 인물에 붙인 대사: 사람이 확인하기 전에는 말투의 근거로 쓰지 않는다 */
  tentative?: boolean;
}

/** 한 인물의 겉모습 하나. 회귀 전/후, 변장, 나이대처럼 모습이 달라도 인물은 하나다 */
export interface CharacterForm {
  id: string; // f1, f2 …
  label: string;
  /** 기준 이미지 파일명 */
  refs: string[];
}

/** 말투 하나: 원문에서의 말투와, 번역 언어별로 정한 말투 */
export interface VoiceSpec {
  source: string;
  /** 번역 언어 코드(ja, ko, en) → 그 언어에서 쓸 1인칭·어미·존대 수준 */
  target: Record<string, string>;
}

/** 인물의 말투. 한 번 정하면 이후 이미지에서 다시 뽑지 않고 그대로 쓴다 */
export interface CharacterVoice {
  /** 다른 사람에게 소리 내어 하는 말 */
  outer?: VoiceSpec;
  /** 속마음·1인칭 서술. 겉말투와 다를 때만 */
  inner?: VoiceSpec;
  /** 특정 상대에게만 달라지는 말투 */
  byListener: (VoiceSpec & { to: string })[];
  evidence: string[];
  confidence: "high" | "low";
  /** 사람이 확정함: 자동으로 다시 뽑지 않는다 */
  locked?: boolean;
  /** 이 말투를 정할 때 본 대사 수 (대사가 더 쌓이면 확신 낮은 말투는 다시 뽑는다) */
  basedOnLines: number;
}

export interface RegistryCharacter {
  id: string; // p1, p2 … 한 번 받으면 바뀌지 않는다
  name: string;
  /** 대사에서 이름이 확인됐는가. false 면 name 은 겉모습 라벨 */
  named: boolean;
  nameEvidence?: string;
  aliases: string[];
  description: string;
  forms: CharacterForm[];
  /** 겉과 속의 차이, 회귀·변장 같은 설정. 자동 제안 또는 사람이 입력 */
  persona?: string;
  voice?: CharacterVoice;
  firstSeen: string;
  seenIn: string[];
  /** 이 인물의 원문 대사 (말투를 정하는 근거) */
  lines: RegistryLine[];
  maybe?: string;
  maybeReason?: string;
  /** 이 인물로 보이지만 확신이 없어 확인을 기다리는 모습. 확인하면 기준 이미지가 되고, 아니면 다른 인물로 떼어낸다 */
  pending?: { image: string; file: string; reason?: string }[];
}

export interface Work {
  id: string;
  name: string;
  createdAt?: string;
  /** 작품 설정: 그림만으로는 알 수 없는 사실 (회귀물, 이중 신분, 인물 관계 등) */
  notes?: string;
}

/** 사람이 표시한 '문제 단계' (관찰 로그·평가셋의 재료) */
export interface Annotation {
  stage: DiagStage;
  note: string;
}

/** 세로로 긴 이미지를 '컷 묶음'으로 나눈 구간. 순서 보정·번역 맥락 이미지의 단위 */
export interface Segment {
  index: number;
  y0: number;
  y1: number;
  ambiguous: boolean;
}

// ───────── LLM 호출 기록 ─────────
export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface CallRecord {
  stage: StageId | "order" | "scene" | "verify" | "voice";
  provider: ProviderId;
  model: string;
  latencyMs: number;
  usage: Usage;
  costUsd: number | null;
  error?: string;
  /** 본 실행이 아닌 호출의 구분 (예: 참조 번역본 OCR) */
  note?: string;
  /** 실제로 보낸 프롬프트와 받은 응답 원문 (이미지는 자리표시만) */
  trace?: { system: string; user: string; images: number; response: string };
}

// ───────── 단계 결과 ─────────
/**
 * 텍스트의 종류. 번역 말투가 종류에 따라 갈린다 (같은 인물도 말과 속마음의 말투가 다를 수 있다).
 * dialogue 소리 내어 한 말 · thought 속마음 · narration 서술(인물의 1인칭 서술이면 화자가 있다)
 * sfx 효과음(인물이 낸 소리면 화자가 있다) · system 상태창·알림 · other 간판·제목 등
 */
export type LineType = "dialogue" | "thought" | "narration" | "sfx" | "system" | "other" | "none";
export const LINE_TYPES: LineType[] = ["dialogue", "thought", "narration", "sfx", "system", "other", "none"];
export const LINE_TYPE_KO: Record<LineType, string> = {
  dialogue: "말",
  thought: "속마음",
  narration: "내레이션",
  sfx: "효과음",
  system: "시스템 창",
  other: "기타",
  none: "없음",
};
/** 화자를 정한 근거. 그림(꼬리·위치)이 아니면 틀릴 가능성이 높다 */
export type SpeakerBasis = "tail" | "position" | "content" | "offscreen";

export interface OcrItem {
  id: string;
  text: string;
  type: LineType;
  /** 외침·속삭임 (말풍선 모양에서 읽은 것) */
  tone?: "shout" | "whisper";
  /** 화자 (cast id). 화자가 없는 텍스트이거나 알 수 없으면 null */
  speaker?: string | null;
  addressee?: string | null;
  speakerBasis?: SpeakerBasis;
  /** 이 장면에서 화자의 모습 (등록부의 form id) */
  speakerForm?: string;
  /** 교차 확인 모델의 판독과 일치도(0~1) */
  altText?: string;
  agreement?: number;
  /** 두 판독이 갈려 크게 확대해 한 번 더 읽었고, 그 결과로 원문을 정했다 */
  reread?: boolean;
  /** 원본 텍스트(정답)와 그에 대한 문자 오류율 */
  truth?: string;
  /** 글자만 비교한 문자 오류율 (문장부호·공백 무시) */
  cer?: number;
  /** 문장부호까지 포함한 문자 오류율 */
  cerRaw?: number;
  /** 원본에서의 순서 (읽는 순서 검증용) */
  truthIndex?: number;
}

export interface TranslationItem {
  bubble_id: string;
  source: string;
  translation: string;
  notes: string;
  /** 효과음 정책으로 번역하지 않은 줄: 평가에서 뺀다 */
  skipped?: "sfx_keep" | "sfx_skip";
  /** 길이 보정으로 줄이기 전의 번역 (표시 폭이 원문의 1.6배를 넘어 한 번 다시 번역한 줄) */
  shortenedFrom?: string;
  /** 한 문장으로 묶어 번역한 말풍선들의 id (자기 자신 포함, 읽는 순서) */
  group?: string[];
  /** 묶음 전체의 번역 문장 (묶음의 첫 줄에만 둔다). 조각들은 이 문장을 자른 것이다 */
  sentence?: string;
  /** 나눈 결과가 검사에 걸려 다시 나누기 전의 조각 */
  splitRepairedFrom?: string;
  /** 다시 나눈 뒤에도 남은 문제 (앞 조각에서 문장이 끝남 등) */
  splitIssue?: string;
  /** 번역 호출이 실패해 비어 있는 줄 */
  failed?: boolean;
}

/** 용어집에 없어서 번역 모델이 표기를 정한 고유명사·용어 (용어집 추가 후보) */
export interface TermCandidate {
  source: string;
  target: string;
  bubble_id?: string;
}

/** 오류 주입 검사: 번역문에 오류를 일부러 넣고 Judge 가 잡는지 본다 (사람 평가 없이 Judge 의 변별력을 재는 방법) */
/** 굵은 오류: omission · name_swap · register · meaning / 미묘한 오류: term_variant(용어집과 다른 표기) · politeness(존대 수준 한 단계 어긋남) */
export type ProbeKind = "omission" | "name_swap" | "register" | "meaning" | "term_variant" | "politeness";
export const SUBTLE_PROBES: ProbeKind[] = ["term_variant", "politeness"];

/** A/B 짝 비교: 절대 점수가 둘 다 높아 차이를 못 가를 때, 같은 Judge 가 두 번역을 나란히 놓고 고른다 (어느 쪽이 A 인지 모르는 채) */
/** 짝 비교에서 승패를 가른 근거. voice 는 "파이프라인이 정한 말투를 따랐다"라서 번역 품질의 독립된 근거가 아니다: 따로 센다 */
export type PairBasis = "meaning" | "terms" | "voice" | "naturalness" | "image";
export interface Pairwise {
  judge: StageModel;
  /** dupOf: 원문과 두 번역문이 다른 줄과 똑같아 따로 판정하지 않은 줄 (같은 효과음이 여러 번 그려진 경우), 또는 한 문장으로 묶여 대표 줄과 함께 판정된 줄. 집계에서 뺀다 */
  items: { bubble_id: string; winner: "A" | "B" | "tie"; reason: string; dupOf?: string; basis?: PairBasis }[];
  /** 두 번역문이 같아서 비교하지 않은 줄 수 */
  same: number;
}
/**
 * 반복 일관성 점검: 같은 설정으로 번역만 여러 번 다시 돌린 결과. 한 번의 실행에서는 A 와 B 가 우연히 같은 말투를 고를 수 있어서,
 * "같은 인물이 실행마다 같은 사람처럼 말하는가"는 반복해야 보인다. runs[0] 은 저장된 본 실행이다
 */
export interface Consistency {
  createdAt: string;
  variants: { label: string; runs: Record<string, string>[] }[];
}
export interface JudgeProbe {
  createdAt: string;
  judge: StageModel;
  items: {
    bubble_id: string;
    kind: ProbeKind;
    original: string;
    corrupted: string;
    /** Judge 가 이 줄에서 오류를 하나라도 보고했는가 */
    caught: boolean;
    /** 기대한 범주의 오류를 보고했는가 */
    categoryHit: boolean;
    categories: ErrorCategory[];
    score: number;
  }[];
  /** 손대지 않은 줄 중 Judge 가 오류를 보고한 줄 (오탐) */
  controls: { total: number; flagged: number };
}

export type ErrorCategory =
  | "accuracy"
  | "fluency"
  | "terminology"
  | "style"
  | "localization"
  | "length";
export type Severity = "minor" | "major" | "critical";

export interface JudgeError {
  category: ErrorCategory;
  subtype?: string;
  severity: Severity;
  evidence: string; // 문제가 된 원문/번역문 구절
  explanation: string;
  origin: "judge" | "rule"; // LLM 판정 vs 규칙 기반 검사
}

export interface BubbleEval {
  bubble_id: string;
  errors: JudgeError[];
  penalty: number;
  score: number; // 0~100
  /** Judge 를 여러 번 돌렸을 때 회차별 점수 (score 는 평균) */
  runs?: number[];
  /** Judge 출력에 이 말풍선이 있었는가. false 면 '오류 없음'이 아니라 '평가 안 됨' */
  judged: boolean;
}

export interface EvalSummary {
  bubbles: BubbleEval[];
  pageScore: number; // 말풍선 점수 평균
  pageScoreRuns?: number[]; // Judge 회차별 컷 점수
  penaltyPer100Chars: number; // 원문 100자당 감점 (길이 정규화)
  byCategory: Record<ErrorCategory, number>;
  bySeverity: Record<Severity, number>;
  totalPenalty: number;
}

export interface StageTiming {
  stage: "detect" | "ocr" | "order" | "scene" | "voice" | "verify" | "translate" | "judge";
  latencyMs: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

export interface VariantResult {
  label: string;
  config: {
    translate: StageModel;
    judge: StageModel;
    contextN: number;
    useImage: boolean;
    useGlossary: boolean;
    useSpeakers: boolean;
    extraPrompt: string;
  };
  translations: TranslationItem[];
  evaluation: EvalSummary | null;
  timings: StageTiming[];
  calls: CallRecord[];
  newTerms?: TermCandidate[];
}

export interface RunResult {
  schema: "webtoon-pipeline-result/v1";
  createdAt: string;
  image: { name: string; width: number; height: number; src?: string };
  direction: Direction;
  detection: DetectResult;
  units: Unit[];
  segments: Segment[];
  ocr: OcrItem[];
  ocrModel: StageModel;
  baseTimings: StageTiming[]; // detect / ocr / order
  baseCalls: CallRecord[];
  variants: VariantResult[]; // 1개 = 일반 실행, 2개 = 비교 모드
  /** 공식 번역본 등 참조 번역 (bubble_id → text). 있으면 chrF 계산 */
  reference?: { source: string; items: Record<string, string> };
  credits?: string;
  /** OCR 이 '텍스트 없음'으로 판정해 버린 검출 영역 (검출 오탐 또는 빈 말풍선) */
  dropped?: { detId: string; box: Unit["box"]; score: number; kind: Unit["kind"] }[];
  /** 사람이 OCR 원문을 고친 말풍선 id → 고치기 전 텍스트 */
  ocrEdited?: Record<string, string>;
  annotations?: Record<string, Annotation>;
  cast?: CastMember[];
  /** 이 실행이 쓴 캐릭터 등록부. 있으면 cast 의 id 는 등록부 id(p1…) */
  work?: { id: string; name: string; notes?: string };
  /** 장면에서 찾은 인물의 위치 (화자 지정의 근거) */
  castBoxes?: CastBox[];
  /** VLM 이 보고한 '박스가 없는 텍스트' (검출 누락 후보). x·y 는 전체 이미지 기준 0~1 */
  missedText?: { segment: number; text: string; x: number; y: number; type?: LineType; box?: { x1: number; y1: number; x2: number; y2: number } }[];
  /** 원본 텍스트(정답) 대비 측정 */
  truth?: {
    total: number;
    matched: number;
    cer: number;
    cerRaw?: number;
    unmatched: string[];
    /** 짝은 없지만 다른 말풍선의 판독 안에 들어 있는 원본 블록 수 (누락 아님) */
    absorbed?: number;
    source: string;
    /** 읽는 순서를 원본 순서와 비교: 이웃한 쌍 중 순서가 맞는 비율 */
    order?: { geo: number; final: number; pairs: number };
  };
  judgeProbe?: JudgeProbe;
  pairwise?: Pairwise;
  consistency?: Consistency;
}

export interface Progress {
  stage: StageTiming["stage"] | "done" | "error";
  message: string;
  done?: number;
  total?: number;
}
