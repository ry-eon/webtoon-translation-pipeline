/**
 * 제공자 어댑터. 모든 제공자를 하나의 callLLM() 으로 통일한다.
 *
 * - 기본은 브라우저 → 제공자 직접 호출 (키가 우리 서버를 거치지 않음)
 * - CORS 가 막히는 경우에만 /api/proxy 로 중계 (키는 헤더로만 전달, 서버 저장·로깅 없음)
 * - temperature 등 샘플링 파라미터는 보내지 않는다: 최신 추론 모델 다수가 거부(400)한다.
 */
import type { ProviderConfig, ProviderId, Usage } from "./types";

export const PROVIDER_LABEL: Record<ProviderId, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  custom: "OpenAI 호환 (vLLM, Ollama 등)",
  "claude-cli": "Claude CLI (로컬 전용, 키 불필요)",
};

/** 키 없이 쓰는 제공자인가 */
export const keyless = (p: ProviderId) => p === "custom" || p === "claude-cli";
/** Claude CLI 로 고를 수 있는 모델 (전체 이름을 써야 내장 가격표로 비용이 환산된다) */
export const CLAUDE_CLI_MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"];

export const DEFAULT_BASE_URL: Record<ProviderId, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  openrouter: "https://openrouter.ai/api/v1",
  custom: "http://localhost:11434/v1",
  "claude-cli": "/api/claude-cli",
};

export interface LLMImage {
  mediaType: string; // image/jpeg
  base64: string; // data: 접두어 없는 순수 base64
}

export type LLMPart = { type: "text"; text: string } | { type: "image"; image: LLMImage };

export interface LLMRequest {
  provider: ProviderId;
  config: ProviderConfig;
  model: string;
  system: string;
  parts: LLMPart[];
  maxTokens?: number;
  /** JSON 출력 강제(지원하는 제공자만). 프롬프트에도 JSON 지시가 있어야 한다 */
  json?: boolean;
  signal?: AbortSignal;
}

export interface LLMResponse {
  text: string;
  usage: Usage;
  latencyMs: number;
}

export class LLMError extends Error {
  constructor(
    message: string,
    public status?: number,
    public retryable = false,
  ) {
    super(message);
  }
}

function baseUrl(provider: ProviderId, config: ProviderConfig): string {
  const url = (provider === "custom" ? config.baseUrl : "") || DEFAULT_BASE_URL[provider];
  return url.replace(/\/+$/, "");
}

/** 직접 호출 또는 프록시 경유 fetch */
async function send(
  config: ProviderConfig,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<Response> {
  try {
    if (config.useProxy) {
      return await fetch("/api/proxy", {
        method: init.method === "GET" ? "POST" : init.method,
        headers: { ...init.headers, "x-proxy-target": url, "x-proxy-method": init.method },
        body: init.body,
        signal: init.signal,
      });
    }
    return await fetch(url, init);
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new LLMError(
      `네트워크 오류: ${(e as Error).message}. CORS 문제일 수 있습니다 — 설정에서 '프록시 경유'를 켜거나 서버의 CORS 설정을 확인하세요.`,
      undefined,
      true,
    );
  }
}

async function readError(res: Response): Promise<LLMError> {
  let detail = "";
  try {
    const body = await res.text();
    try {
      const j = JSON.parse(body);
      detail = j?.error?.message ?? j?.error ?? j?.message ?? body;
      if (typeof detail !== "string") detail = JSON.stringify(detail);
    } catch {
      detail = body;
    }
  } catch {
    /* ignore */
  }
  const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
  return new LLMError(`HTTP ${res.status}: ${detail.slice(0, 400)}`, res.status, retryable);
}

function authHeaders(provider: ProviderId, config: ProviderConfig): Record<string, string> {
  switch (provider) {
    case "anthropic":
      return {
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
        // 브라우저에서 직접 호출하려면 필요. 키가 사용자 브라우저에만 있다는 전제의 BYOK 구조.
        "anthropic-dangerous-direct-browser-access": "true",
      };
    case "gemini":
      return { "x-goog-api-key": config.apiKey };
    default:
      return config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {};
  }
}

// ───────── 제공자별 요청/응답 변환 ─────────

function anthropicBody(req: LLMRequest) {
  return {
    model: req.model,
    max_tokens: req.maxTokens ?? 16000,
    system: req.system,
    messages: [
      {
        role: "user",
        content: req.parts.map((p) =>
          p.type === "text"
            ? { type: "text", text: p.text }
            : {
                type: "image",
                source: { type: "base64", media_type: p.image.mediaType, data: p.image.base64 },
              },
        ),
      },
    ],
  };
}

function parseAnthropic(j: any): { text: string; usage: Usage } {
  if (j.stop_reason === "refusal") {
    throw new LLMError(`모델이 요청을 거절했습니다 (${j.stop_details?.category ?? "refusal"})`);
  }
  const text = (j.content ?? [])
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("");
  if (j.stop_reason === "max_tokens") {
    throw new LLMError("출력이 max_tokens 에서 잘렸습니다");
  }
  const u = j.usage ?? {};
  return {
    text,
    usage: {
      inputTokens:
        (u.input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0),
      outputTokens: u.output_tokens ?? 0,
    },
  };
}

function openaiBody(req: LLMRequest) {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: [
      { role: "system", content: req.system },
      {
        role: "user",
        content: req.parts.map((p) =>
          p.type === "text"
            ? { type: "text", text: p.text }
            : {
                type: "image_url",
                image_url: { url: `data:${p.image.mediaType};base64,${p.image.base64}` },
              },
        ),
      },
    ],
  };
  // json_object 모드는 OpenAI/OpenRouter 는 지원, 자체 호스팅 서버는 제각각이라 생략
  if (req.json && req.provider !== "custom") body.response_format = { type: "json_object" };
  return body;
}

function parseOpenAI(j: any): { text: string; usage: Usage } {
  const choice = j.choices?.[0];
  const content = choice?.message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((c: any) => c.text ?? "").join("")
        : "";
  if (!text && choice?.message?.refusal) throw new LLMError(`거절: ${choice.message.refusal}`);
  if (choice?.finish_reason === "length") throw new LLMError("출력이 토큰 한도에서 잘렸습니다");
  return {
    text,
    usage: {
      inputTokens: j.usage?.prompt_tokens ?? 0,
      outputTokens: j.usage?.completion_tokens ?? 0,
    },
  };
}

function geminiBody(req: LLMRequest) {
  return {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: [
      {
        role: "user",
        parts: req.parts.map((p) =>
          p.type === "text"
            ? { text: p.text }
            : { inlineData: { mimeType: p.image.mediaType, data: p.image.base64 } },
        ),
      },
    ],
    generationConfig: req.json ? { responseMimeType: "application/json" } : {},
  };
}

function parseGemini(j: any): { text: string; usage: Usage } {
  const cand = j.candidates?.[0];
  if (!cand) {
    throw new LLMError(`응답 없음 (${j.promptFeedback?.blockReason ?? "no candidates"})`);
  }
  const text = (cand.content?.parts ?? [])
    .filter((p: any) => !p.thought)
    .map((p: any) => p.text ?? "")
    .join("");
  if (cand.finishReason === "MAX_TOKENS") throw new LLMError("출력이 토큰 한도에서 잘렸습니다");
  const u = j.usageMetadata ?? {};
  return {
    text,
    usage: {
      inputTokens: u.promptTokenCount ?? 0,
      // 추론(thinking) 토큰도 출력 요금으로 과금된다
      outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    },
  };
}

// ───────── 공개 API ─────────

export async function callLLM(req: LLMRequest): Promise<LLMResponse> {
  if (!req.model) throw new LLMError("모델이 지정되지 않았습니다 (설정 → 단계별 모델)");
  if (req.provider === "claude-cli") return callClaudeCli(req);
  if (!req.config.apiKey && !keyless(req.provider)) {
    throw new LLMError(`${PROVIDER_LABEL[req.provider]} API 키가 없습니다 (설정 → 제공자)`);
  }
  const base = baseUrl(req.provider, req.config);
  let url: string;
  let body: unknown;
  let parse: (j: any) => { text: string; usage: Usage };
  if (req.provider === "anthropic") {
    url = `${base}/v1/messages`;
    body = anthropicBody(req);
    parse = parseAnthropic;
  } else if (req.provider === "gemini") {
    url = `${base}/models/${encodeURIComponent(req.model)}:generateContent`;
    body = geminiBody(req);
    parse = parseGemini;
  } else {
    url = `${base}/chat/completions`;
    body = openaiBody(req);
    parse = parseOpenAI;
  }

  const maxAttempts = 3;
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const t0 = performance.now();
    try {
      const res = await send(req.config, url, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(req.provider, req.config) },
        body: JSON.stringify(body),
        signal: req.signal,
      });
      if (!res.ok) throw await readError(res);
      const parsed = parse(await res.json());
      return { ...parsed, latencyMs: Math.round(performance.now() - t0) };
    } catch (e) {
      lastErr = e;
      if (!(e instanceof LLMError) || !e.retryable || attempt === maxAttempts - 1) throw e;
      await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt + Math.random() * 500));
    }
  }
  throw lastErr;
}

/** 로컬 Claude Code CLI 경유 (이 앱의 /api/claude-cli route 가 `claude -p` 를 실행한다) */
async function callClaudeCli(req: LLMRequest): Promise<LLMResponse> {
  const maxAttempts = 2;
  for (let attempt = 0; ; attempt++) {
    const t0 = performance.now();
    try {
      const res = await fetch("/api/claude-cli", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: req.model, system: req.system, parts: req.parts }),
        signal: req.signal,
      });
      if (!res.ok) throw await readError(res);
      const j = await res.json();
      return { text: j.text, usage: j.usage, latencyMs: Math.round(performance.now() - t0) };
    } catch (e) {
      if (!(e instanceof LLMError) || !e.retryable || attempt === maxAttempts - 1) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

export interface ModelInfo {
  id: string;
  priceIn?: number; // $/1M
  priceOut?: number;
  vision?: boolean;
}

/** 연결 테스트 겸 모델 목록 조회. 과금되지 않는 목록 API 를 쓴다. */
export async function listModels(
  provider: ProviderId,
  config: ProviderConfig,
): Promise<ModelInfo[]> {
  if (provider === "claude-cli") {
    const j = await fetch("/api/claude-cli").then((r) => r.json());
    if (!j.available) throw new LLMError(j.reason ?? "Claude CLI 를 사용할 수 없습니다");
    return CLAUDE_CLI_MODELS.map((id) => ({ id, vision: true }));
  }
  const base = baseUrl(provider, config);
  const url =
    provider === "anthropic"
      ? `${base}/v1/models?limit=100`
      : provider === "gemini"
        ? `${base}/models?pageSize=200`
        : `${base}/models`;
  const res = await send(config, url, { method: "GET", headers: authHeaders(provider, config) });
  if (!res.ok) throw await readError(res);
  const j = await res.json();

  if (provider === "openrouter") {
    // OpenRouter 의 /models 는 인증 없이도 200 을 주므로 키는 별도로 확인한다
    const keyRes = await send(config, `${base}/key`, {
      method: "GET",
      headers: authHeaders(provider, config),
    });
    if (!keyRes.ok) throw await readError(keyRes);
    return (j.data ?? []).map((m: any) => ({
      id: m.id,
      priceIn: m.pricing?.prompt ? Number(m.pricing.prompt) * 1e6 : undefined,
      priceOut: m.pricing?.completion ? Number(m.pricing.completion) * 1e6 : undefined,
      vision: m.architecture?.input_modalities?.includes("image"),
    }));
  }
  if (provider === "gemini") {
    return (j.models ?? [])
      .filter((m: any) => m.supportedGenerationMethods?.includes("generateContent"))
      .map((m: any) => ({ id: String(m.name).replace(/^models\//, "") }));
  }
  return (j.data ?? []).map((m: any) => ({ id: m.id }));
}

/** 모델 응답에서 JSON 을 꺼낸다. 코드펜스·앞뒤 설명이 섞여도 견디도록. */
/** JSON 문자열 값 안의 날것 줄바꿈·탭을 이스케이프한다 (문자열 밖은 건드리지 않는다) */
function escapeControlInStrings(src: string): string {
  let out = "";
  let inStr = false;
  let esc = false;
  for (const ch of src) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else out += ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

/** 텍스트에서 괄호가 맞는 최상위 JSON 객체·배열 덩어리를 순서대로 뽑는다 (문자열 안의 괄호는 세지 않는다) */
function balancedSegments(src: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"' && depth > 0) inStr = true;
    else if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth++;
    } else if ((ch === "}" || ch === "]") && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) out.push(src.slice(start, i + 1));
    }
  }
  return out;
}

/**
 * 응답에 든 최상위 JSON 객체를 나온 순서대로 모두 돌려준다.
 * 모델이 전체 답을 낸 뒤 "정정: …" 하고 일부 항목만 든 JSON 을 한 번 더 내는 경우가 있다.
 * 마지막 것만 읽으면 앞의 온전한 답이 통째로 사라지므로(번역 16줄 중 13줄이 빈 줄로 나온 실행), 부르는 쪽이 순서대로 합친다
 */
export function extractJsonObjects<T = unknown>(text: string): T[] {
  const out: T[] = [];
  for (const c of balancedSegments(text.trim())) {
    if (!c.startsWith("{")) continue;
    try {
      out.push(JSON.parse(c) as T);
    } catch {
      try {
        out.push(JSON.parse(escapeControlInStrings(c)) as T);
      } catch {
        /* 객체가 아닌 조각 */
      }
    }
  }
  return out;
}

export function extractJson<T = unknown>(text: string): T {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) candidates.push(fence[1].trim());
  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  const starts = [firstObj, firstArr].filter((i) => i >= 0).sort((a, b) => a - b);
  for (const s of starts) {
    const close = trimmed[s] === "{" ? "}" : "]";
    const e = trimmed.lastIndexOf(close);
    if (e > s) candidates.push(trimmed.slice(s, e + 1));
  }
  for (const c of candidates) {
    try {
      return JSON.parse(c) as T;
    } catch {
      /* try next */
    }
  }
  // 모델이 JSON 뒤에 말을 덧붙이거나("Wait — I must correct that…") 고친 JSON 을 한 번 더 내는 경우:
  // 괄호가 맞는 최상위 덩어리를 따로 떼어, 마지막 것부터 읽는다 (고쳐 쓴 쪽이 모델의 최종 답이다)
  const segs = balancedSegments(trimmed).reverse();
  // 객체를 먼저 본다: 덧붙인 말 속의 "[참고]" 같은 조각이 배열로 읽혀 답을 가로채지 않게
  for (const c of [...segs.filter((x) => x.startsWith("{")), ...segs.filter((x) => x.startsWith("["))]) {
    try {
      return JSON.parse(c) as T;
    } catch {
      try {
        return JSON.parse(escapeControlInStrings(c)) as T;
      } catch {
        /* try next */
      }
    }
  }
  // 흔한 깨짐: 문자열 값 안에 줄바꿈·탭이 이스케이프 없이 들어간 경우 (여러 줄 번역문에서 생긴다). 그것만 고쳐 다시 읽는다
  for (const c of candidates) {
    try {
      return JSON.parse(escapeControlInStrings(c)) as T;
    } catch {
      /* try next */
    }
  }
  throw new LLMError(`JSON 파싱 실패: ${trimmed.slice(0, 200)}`);
}
