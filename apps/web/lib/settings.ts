/**
 * 설정 저장소. 브라우저 저장소만 사용한다 (서버 전송·저장 없음).
 * - 키 제외 설정: localStorage
 * - API 키: '키 기억하기' 체크 시 localStorage, 아니면 sessionStorage(탭을 닫으면 사라짐)
 */
import { DEFAULT_BASE_URL } from "./providers";
import type { ProviderId, Settings, StageModel } from "./types";

const SETTINGS_KEY = "wtp.settings.v1";
const KEYS_KEY = "wtp.keys.v1";
export const PROVIDERS: ProviderId[] = ["anthropic", "openai", "gemini", "openrouter", "custom", "claude-cli"];

export const DEFAULT_DETECTOR_URL = process.env.NEXT_PUBLIC_DETECTOR_URL ?? "http://localhost:7860";

/** 내장 가격표 ($/1M tokens). Anthropic 공식 가격(2026-11 기준). 그 외 제공자는 설정에서 입력하거나 OpenRouter 목록에서 자동으로 채운다. */
export const PRICE_TABLE: Record<string, { in: number; out: number }> = {
  "claude-fable-5-2": { in: 8, out: 40 },
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-opus-5": { in: 5, out: 25 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-sonnet-5": { in: 2, out: 10 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};

export function priceOf(m: StageModel): { in: number; out: number } | null {
  if (m.priceIn != null && m.priceOut != null) return { in: m.priceIn, out: m.priceOut };
  return PRICE_TABLE[m.model] ?? null;
}

export function costOf(m: StageModel, inputTokens: number, outputTokens: number): number | null {
  const p = priceOf(m);
  return p ? (inputTokens * p.in + outputTokens * p.out) / 1e6 : null;
}

export function defaultSettings(): Settings {
  return {
    version: 1,
    providers: Object.fromEntries(
      PROVIDERS.map((p) => [p, { apiKey: "", baseUrl: DEFAULT_BASE_URL[p], useProxy: false }]),
    ) as Settings["providers"],
    // 번역과 Judge 는 기본적으로 다른 모델 (자기 평가 편향 방지)
    stages: {
      ocr: { provider: "anthropic", model: "claude-sonnet-5-5" },
      translate: { provider: "anthropic", model: "claude-sonnet-5-5" },
      judge: { provider: "anthropic", model: "claude-opus-5-5" },
    },
    detectorUrl: DEFAULT_DETECTOR_URL,
    rememberKeys: false,
    options: {
      direction: "ko-ja",
      readingDirection: "ltr",
      conf: 0.4,
      overlap: 0.25,
      tileRatio: 1.5,
      ocrBatchSize: 8,
      vlmOrderFix: true,
      contextN: 8,
      useImageInTranslation: true,
      useImageInJudge: true,
      useGlossary: true,
      sceneAnalysis: true,
      ocrCrossCheck: true,
      judgeRuns: 1,
      sfxPolicy: "translate",
      recoverMissedText: true,
      glossary: [],
      characterNotes: "",
      extraTranslationPrompt: "",
      prompts: {},
    },
  };
}

function merge(base: Settings, saved: Partial<Settings>): Settings {
  const out = { ...base, ...saved };
  out.providers = { ...base.providers };
  for (const p of PROVIDERS) out.providers[p] = { ...base.providers[p], ...saved.providers?.[p] };
  out.stages = { ...base.stages, ...saved.stages };
  out.options = { ...base.options, ...saved.options };
  return out;
}

export function loadSettings(): Settings {
  const base = defaultSettings();
  if (typeof window === "undefined") return base;
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
    const s = merge(base, saved);
    const keys = JSON.parse(
      (s.rememberKeys ? localStorage : sessionStorage).getItem(KEYS_KEY) ?? "{}",
    );
    for (const p of PROVIDERS) s.providers[p].apiKey = keys[p] ?? "";
    return s;
  } catch {
    return base;
  }
}

export function stripKeys(s: Settings): Settings {
  const copy: Settings = JSON.parse(JSON.stringify(s));
  for (const p of PROVIDERS) copy.providers[p].apiKey = "";
  return copy;
}

export function saveSettings(s: Settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(stripKeys(s)));
    const keys = Object.fromEntries(PROVIDERS.map((p) => [p, s.providers[p].apiKey]));
    const [keep, drop] = s.rememberKeys ? [localStorage, sessionStorage] : [sessionStorage, localStorage];
    keep.setItem(KEYS_KEY, JSON.stringify(keys));
    drop.removeItem(KEYS_KEY);
  } catch {
    /* 저장소 사용 불가(시크릿 모드 등) — 메모리 상태로만 동작 */
  }
}

export function clearKeys() {
  try {
    localStorage.removeItem(KEYS_KEY);
    sessionStorage.removeItem(KEYS_KEY);
  } catch {
    /* ignore */
  }
}

export function importSettings(text: string, current: Settings): Settings {
  const parsed = JSON.parse(text);
  if (parsed?.version !== 1) throw new Error("지원하지 않는 설정 파일입니다 (version 1 필요)");
  const s = merge(defaultSettings(), parsed);
  // 가져온 파일에 키가 없으면 현재 키를 유지
  for (const p of PROVIDERS) if (!s.providers[p].apiKey) s.providers[p].apiKey = current.providers[p].apiKey;
  return s;
}
