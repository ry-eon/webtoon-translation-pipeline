/**
 * 파이프라인 오케스트레이션 (브라우저에서 실행).
 *
 *   검출 → 단위 묶기 → OCR → 읽는 순서(기하 + VLM 보정) → 번역 → Judge
 *
 * 검출·OCR·순서는 한 번만 돌리고(base), 번역·평가는 설정(variant)별로 돌린다.
 * 그래서 비교 모드에서 A/B 의 차이는 번역 단계 이후에서만 생긴다.
 */
import { assignSegmentsAndOrder, buildUnits, renumber } from "./geometry";
import { crop, cropWithMarks } from "./image";
import { parseDirection } from "./languages";
import { buildPrompt, corruptSystem, langs, LOCATE_SYSTEM, pairwiseSystem, SWEEP_SYSTEM, VERIFY_SYSTEM, voiceSystem } from "./prompts";
import { callLLM, extractJson, extractJsonObjects, type LLMPart } from "./providers";
import { addPending, addRef, allRefs, ephemeralSession, newCharacter, refImage, saveSession, toCastMember, type RegistrySession } from "./registry";
import { displayWidth, lengthRatio, normalizeError, tooLong, ruleChecks, scoreBubble, similarity, summarize } from "./scoring";
import { costOf } from "./settings";
import { LINE_TYPES, SUBTLE_PROBES } from "./types";
import type {
  BubbleEval,
  CallRecord,
  CastBox,
  CastMember,
  Consistency,
  JudgeProbe,
  LineType,
  Pairwise,
  PairBasis,
  ProbeKind,
  TermCandidate,
  SpeakerBasis,
  DetectResult,
  OcrItem,
  Progress,
  RunResult,
  Segment,
  Settings,
  StageModel,
  StageTiming,
  TranslationItem,
  Unit,
  VariantResult,
} from "./types";

type OnProgress = (p: Progress) => void;

export interface BaseRun {
  bitmap: ImageBitmap;
  detection: DetectResult;
  units: Unit[];
  segments: Segment[];
  ocr: OcrItem[];
  baseTimings: StageTiming[];
  baseCalls: CallRecord[];
  dropped: NonNullable<RunResult["dropped"]>;
  cast: CastMember[];
  missedText: NonNullable<RunResult["missedText"]>;
  castBoxes: CastBox[];
  /** 작품 설정 메모 (등록부의 것). 번역·평가에 함께 넘긴다 */
  workNotes?: string;
}

/** 저장된 결과(+이미지)에서 BaseRun 을 복원한다: 검출·OCR 을 다시 돌리지 않고 번역부터 재실행하기 위해 */
export function baseFromResult(result: RunResult, bitmap: ImageBitmap, ocr: OcrItem[] = result.ocr): BaseRun {
  return {
    bitmap,
    detection: result.detection,
    units: result.units,
    segments: result.segments,
    ocr,
    baseTimings: result.baseTimings,
    baseCalls: result.baseCalls,
    dropped: result.dropped ?? [],
    cast: result.cast ?? [],
    missedText: result.missedText ?? [],
    castBoxes: result.castBoxes ?? [],
    workNotes: result.work?.notes,
  };
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

function makeCaller(settings: Settings, calls: CallRecord[], signal?: AbortSignal) {
  return async (
    stage: CallRecord["stage"],
    m: StageModel,
    system: string,
    parts: LLMPart[],
  ): Promise<string> => {
    const t0 = performance.now();
    const trace = {
      system,
      user: parts.map((p) => (p.type === "text" ? p.text : "[이미지]")).join("\n"),
      images: parts.filter((p) => p.type === "image").length,
      response: "",
    };
    try {
      const res = await callLLM({
        provider: m.provider,
        config: settings.providers[m.provider],
        model: m.model,
        system,
        parts,
        json: true,
        signal,
      });
      calls.push({
        stage,
        provider: m.provider,
        model: m.model,
        latencyMs: res.latencyMs,
        usage: res.usage,
        costUsd: costOf(m, res.usage.inputTokens, res.usage.outputTokens),
        trace: { ...trace, response: res.text },
      });
      return res.text;
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        calls.push({
          stage,
          provider: m.provider,
          model: m.model,
          latencyMs: Math.round(performance.now() - t0),
          usage: { inputTokens: 0, outputTokens: 0 },
          costUsd: null,
          error: (e as Error).message,
          trace,
        });
      }
      throw e;
    }
  };
}

/**
 * 호출 + JSON 추출. 모델이 JSON 이 아닌 답을 내면 한 번 더 시도한다.
 * (API 오류의 재시도는 제공자 어댑터가 맡는다. 여기서는 형식이 깨진 응답만 다룬다)
 */
async function callJson<T>(call: ReturnType<typeof makeCaller>, stage: CallRecord["stage"], m: StageModel, system: string, parts: LLMPart[]): Promise<T> {
  const text = await call(stage, m, system, parts);
  try {
    return extractJson<T>(text);
  } catch {
    return extractJson<T>(await call(stage, m, system, parts));
  }
}

function timing(stage: StageTiming["stage"], wallMs: number, calls: CallRecord[]): StageTiming {
  const mine = calls.filter((c) => c.stage === stage);
  const costs = mine.map((c) => c.costUsd);
  return {
    stage,
    latencyMs: Math.round(wallMs),
    calls: mine.length,
    inputTokens: mine.reduce((s, c) => s + c.usage.inputTokens, 0),
    outputTokens: mine.reduce((s, c) => s + c.usage.outputTokens, 0),
    costUsd: mine.length && costs.every((c) => c != null) ? costs.reduce((s, c) => s! + c!, 0 as number) : null,
  };
}

// ───────── 1. 검출 ─────────
export async function detect(image: Blob, settings: Settings, signal?: AbortSignal): Promise<DetectResult> {
  const o = settings.options;
  const form = new FormData();
  form.append("file", image, "image");
  const qs = new URLSearchParams({
    conf: String(o.conf),
    overlap: String(o.overlap),
    tile_ratio: String(o.tileRatio),
  });
  let res: Response;
  try {
    res = await fetch(`${settings.detectorUrl.replace(/\/+$/, "")}/detect?${qs}`, {
      method: "POST",
      body: form,
      signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new Error(
      `검출 서버에 연결할 수 없습니다 (${settings.detectorUrl}). Space 가 잠들어 있으면 깨어나는 데 1분쯤 걸립니다.`,
    );
  }
  if (!res.ok) {
    const j = await res.json().catch(() => null);
    throw new Error(`검출 실패 (HTTP ${res.status}): ${j?.detail ?? res.statusText}`);
  }
  return res.json();
}

/**
 * 이 단위의 박스 안에 거의 통째로 들어 있는, 더 작은 다른 단위의 박스들.
 * 검출기가 붙어 있는 말풍선 두 개를 큰 박스 하나 + 작은 박스 하나로 잡으면 큰 쪽 crop 에 작은 쪽 글자가 같이 찍힌다.
 */
export function nestedBoxes(u: Unit, all: Unit[]) {
  const area = (b: Unit["box"]) => (b.x2 - b.x1) * (b.y2 - b.y1);
  return all
    .filter((v) => v !== u && area(v.box) < area(u.box) * 0.7)
    .filter((v) => {
      const w = Math.min(u.box.x2, v.box.x2) - Math.max(u.box.x1, v.box.x1);
      const h = Math.min(u.box.y2, v.box.y2) - Math.max(u.box.y1, v.box.y1);
      return w > 0 && h > 0 && (w * h) / area(v.box) >= 0.7;
    })
    .map((v) => v.box);
}

// ───────── 2. OCR ─────────
async function ocrUnits(
  bmp: ImageBitmap,
  units: Unit[],
  system: string,
  m: StageModel,
  batchSize: number,
  call: ReturnType<typeof makeCaller>,
  onBatch: (done: number) => void,
  /** 주면, 한 영역에 글 덩어리가 여럿일 때 덩어리별 판독과 위치를 여기에 담는다 (단위를 나누는 데 쓴다) */
  blocksOut?: Map<string, { item: OcrItem; box: Unit["box"] }[]>,
): Promise<Map<string, OcrItem>> {
  const batches: Unit[][] = [];
  for (let i = 0; i < units.length; i += Math.max(1, batchSize)) batches.push(units.slice(i, i + batchSize));
  const out = new Map<string, OcrItem>();
  let done = 0;
  await pool(batches, 3, async (batch) => {
    const parts: LLMPart[] = [];
    for (const u of batch) {
      parts.push({ type: "text", text: `id: ${u.id}` });
      // 말풍선 외곽 기준으로 자른다: 텍스트 박스가 글자를 잘라먹는 경우를 피하려고
      parts.push({ type: "image", image: crop(bmp, u.box, { pad: 6, maxSide: 768, minSide: 256, masks: nestedBoxes(u, units) }) });
    }
    parts.push({ type: "text", text: `Transcribe these ${batch.length} region(s).` });
    const j = await callJson<{ items?: any[] }>(call, "ocr", m, system, parts);
    for (const it of j.items ?? []) {
      const id = String(it.id);
      if (!batch.some((u) => u.id === id)) continue;
      const read = (x: any): OcrItem => {
        const type: LineType = LINE_TYPES.includes(x.type) ? x.type : "dialogue";
        const tone = type === "dialogue" && (x.tone === "shout" || x.tone === "whisper") ? x.tone : undefined;
        return { id, text: String(x.text ?? "").trim(), type, ...(tone ? { tone } : {}) };
      };
      const blocks = (Array.isArray(it.blocks) ? it.blocks : []).filter((b: any) => b && String(b.text ?? "").trim());
      if (blocks.length >= 2) {
        // crop 기준 퍼센트 → 원본 좌표. crop 은 박스를 6px 넓혀 잘랐다
        const u = batch.find((x) => x.id === id)!;
        const cx = Math.max(0, Math.floor(u.box.x1 - 6));
        const cy = Math.max(0, Math.floor(u.box.y1 - 6));
        const cw = Math.min(bmp.width, Math.ceil(u.box.x2 + 6)) - cx;
        const ch = Math.min(bmp.height, Math.ceil(u.box.y2 + 6)) - cy;
        const boxes = blocks.map((b: any) => (Array.isArray(b.box) ? b.box.map(Number) : []));
        const ok = boxes.every((b: number[]) => b.length === 4 && b.every((v) => v >= 0 && v <= 100) && b[2] > b[0] && b[3] > b[1]);
        if (ok && blocksOut) {
          blocksOut.set(
            id,
            blocks.map((b: any, i: number) => {
              const [x1, y1, x2, y2] = boxes[i];
              // 모델이 준 박스는 대략적이라 조금 넓힌다 (다음 단계의 crop 이 글자를 자르지 않게). 원래 영역 밖으로는 나가지 않는다
              const mx = cw * 0.04;
              const my = ch * 0.04;
              return {
                item: read(b),
                box: {
                  x1: Math.max(u.box.x1, cx + (x1 / 100) * cw - mx),
                  y1: Math.max(u.box.y1, cy + (y1 / 100) * ch - my),
                  x2: Math.min(u.box.x2, cx + (x2 / 100) * cw + mx),
                  y2: Math.min(u.box.y2, cy + (y2 / 100) * ch + my),
                },
              };
            }),
          );
        }
        // 나누지 못하면(박스가 이상하거나 교차 확인 호출) 덩어리를 줄 나눔으로 이어 한 단위로 둔다
        out.set(id, { ...read(blocks[0]), text: blocks.map((b: any) => String(b.text).trim()).join("\n") });
        continue;
      }
      out.set(id, read(it));
    }
    done += batch.length;
    onBatch(done);
  });
  return out;
}

// ───────── 3. 읽는 순서 보정 ─────────
async function fixOrder(
  bmp: ImageBitmap,
  seg: Segment,
  units: Unit[],
  system: string,
  m: StageModel,
  call: ReturnType<typeof makeCaller>,
): Promise<Unit[] | null> {
  const marks = units.map((u, i) => ({ label: String(i + 1), box: u.box }));
  const image = cropWithMarks(bmp, { x1: 0, y1: seg.y0, x2: bmp.width, y2: seg.y1 }, marks);
  const text = await call("order", m, system, [
    { type: "image", image },
    { type: "text", text: `Proposed order: ${marks.map((k) => k.label).join(", ")}` },
  ]);
  const j = extractJson<{ order?: unknown[] }>(text);
  const order = (j.order ?? []).map((x) => Number(x) - 1);
  // 모든 id 가 정확히 한 번씩 있어야만 채택 (아니면 기하 순서 유지)
  const valid =
    order.length === units.length && new Set(order).size === units.length && order.every((i) => units[i]);
  if (!valid) return null;
  if (order.every((v, i) => v === i)) return null;
  return order.map((i) => ({ ...units[i], orderSource: "vlm" as const }));
}

// ───────── 3b. 화자·캐릭터: 인물 찾기(그림만) → 화자 지정(인물 위치 근거) → 말투 고정 ─────────
/** 캐릭터 등록부를 쓰는 실행의 맥락. 작품을 고르지 않았으면 저장하지 않는 임시 등록부가 들어온다 */
export interface RegistryCtx {
  session: RegistrySession;
  imageName: string;
}

/** 한 호출에 넘기는 기준 이미지 수의 상한 (인물이 많은 작품에서 입력이 한없이 커지지 않게) */
const MAX_REF_IMAGES = 24;
/** 말투의 근거가 되는 종류 (효과음만으로는 말투를 정하지 않는다) */
const SPEECH: LineType[] = ["dialogue", "thought", "narration"];
const BASES: SpeakerBasis[] = ["tail", "position", "content", "offscreen"];

async function analyseScenes(
  bmp: ImageBitmap,
  units: Unit[],
  segments: Segment[],
  ocr: OcrItem[],
  opt: { system: string; direction: RunResult["direction"]; characterNotes: string; glossary: { source: string; target: string; note?: string }[]; sweep?: boolean },
  models: { vision: StageModel; voice: StageModel },
  call: ReturnType<typeof makeCaller>,
  onProgress: (message: string, done?: number, total?: number) => void,
  reg: RegistryCtx,
): Promise<{ cast: CastMember[]; missedText: BaseRun["missedText"]; castBoxes: CastBox[]; voiceMs: number }> {
  const s = reg.session;
  const tgt = langs(opt.direction).tgt;
  const missedText: BaseRun["missedText"] = [];
  const castBoxes: CastBox[] = [];
  /** 이 이미지에 나온 인물 → 대조 결과 */
  const seen = new Map<string, Partial<CastMember>>();
  const ocrOf = new Map(ocr.map((o) => [o.id, o]));
  const segIds = [...new Set(units.map((u) => u.segment))];
  const find = (id: unknown) => s.characters.find((c) => c.id === String(id));
  const mark = (id: string, info: Partial<CastMember>) => {
    const ch = find(id)!;
    if (!ch.seenIn.includes(reg.imageName)) ch.seenIn.push(reg.imageName);
    // 같은 이미지의 앞 구간에서 새로 등록된 인물은 뒤 구간에서 '기존'으로 나와도 '새 인물'로 둔다
    if (seen.get(id)?.match !== "new") seen.set(id, { ...seen.get(id), ...info });
  };
  const terms = opt.glossary.filter((g) => g.source);
  const context =
    (terms.length ? `<known_terms>\n${terms.map((g) => `${g.source}${g.note ? ` — ${g.note}` : ""}`).join("\n")}\n</known_terms>\n` : "") +
    (s.work.notes?.trim() ? `<work_notes>\n${s.work.notes.trim()}\n</work_notes>\n` : "") +
    (opt.characterNotes.trim() ? `<notes>\n${opt.characterNotes.trim()}\n</notes>\n` : "");
  const describe = (c: (typeof s.characters)[number]) =>
    `${c.id}: ${c.name}${c.named ? "" : " (visual label, name unknown)"} — ${c.description}${c.aliases.length ? ` (also: ${c.aliases.join(", ")})` : ""}`;

  // 앞 구간에서 등록된 인물을 뒤 구간이 알아봐야 하므로 순서대로 처리한다
  // 같은 이미지를 다시 돌리면 그 이미지에서 만든 '확인 대기' 모습은 버리고 새로 판단한다
  for (const c of s.characters) {
    for (const p of c.pending ?? []) if (p.image === reg.imageName) {
      s.refs.delete(p.file);
      s.newRefs.delete(p.file);
    }
    if (c.pending) c.pending = c.pending.filter((p) => p.image !== reg.imageName);
  }
  // 화자 지정은 그 구간의 인물 찾기에만 의존한다. 그래서 다음 구간의 인물 찾기와 동시에 돌린다 (구간이 여러 개일 때 시간이 줄어든다)
  const speakerTasks: Promise<unknown>[] = [];
  let speakersDone = 0;
  for (const [k, segIdx] of segIds.entries()) {
    const seg = segments.find((x) => x.index === segIdx)!;
    const inSeg = units.filter((u) => u.segment === segIdx);
    const region = { x1: 0, y1: seg.y0, x2: bmp.width, y2: seg.y1 };
    const segH = seg.y1 - seg.y0;

    /** 이 구간에서 기준 이미지를 만들어야 하는 인물. 박스 검증(2) 뒤에 잘라낸다 */
    const needRef = new Set<string>();
    // ── (1) 인물 찾기: 그림과 기준 이미지만. 대사는 주지 않는다
    onProgress("인물 찾는 중…", k, segIds.length);
    try {
      const parts: LLMPart[] = [
        {
          type: "text",
          text: `<registry>\n${
            s.characters.length
              ? s.characters.map((c) => `${describe(c)}${c.forms.length ? ` | forms: ${c.forms.map((f) => `${f.id}${f.label ? ` (${f.label})` : ""}`).join(", ")}` : ""}`).join("\n")
              : "(empty: every character in this scene is new)"
          }\n</registry>`,
        },
      ];
      let sent = 0;
      for (const c of s.characters)
        for (const f of c.forms) {
          const img = f.refs[0] && sent < MAX_REF_IMAGES ? refImage(s, f.refs[0]) : null;
          if (!img) continue;
          parts.push({ type: "text", text: `Reference image: ${c.id} / ${f.id} (${c.name}${f.label ? `, ${f.label}` : ""})` }, { type: "image", image: img });
          sent++;
        }
      parts.push({ type: "text", text: "Scene image:" }, { type: "image", image: crop(bmp, region, { maxSide: 1400 }) });
      const j = extractJson<{ characters?: any[] }>(await call("scene", models.vision, LOCATE_SYSTEM, parts));
      const done = new Set<string>();
      const area0 = (r: Unit["box"]) => (r.x2 - r.x1) * (r.y2 - r.y1);
      /** 대조를 다시 확인해야 하는 인물: 새 인물이라고 나왔거나, 기존 인물이라고 했지만 확신이 낮은 경우 */
      const unsure: { c: any; rects: Unit["box"][]; claimed?: string }[] = [];
      const place = (id: string, form: string | undefined, rects: Unit["box"][]) =>
        rects.forEach((box, i) => castBoxes.push({ id, form, segment: segIdx, box, label: i ? `${id}#${i + 1}` : id }));
      const sureHere = new Set<string>();
      for (const c of j.characters ?? []) {
        const rid = String(c?.id ?? "");
        if (!rid || done.has(rid)) continue;
        done.add(rid);
        // 구간 이미지 기준 퍼센트 → 원본 좌표. 한 인물을 가리키지 못하는 박스(길쭉하거나 장면 대부분을 덮음)는 버린다
        const rects = (Array.isArray(c.appearances) ? c.appearances : [])
          .map((b: unknown) => (Array.isArray(b) ? b.map(Number) : []))
          .filter((b: number[]) => b.length === 4 && b.every((v) => v >= 0 && v <= 100) && b[2] - b[0] >= 2 && b[3] - b[1] >= 2)
          .map((b: number[]) => ({ x1: (b[0] / 100) * bmp.width, y1: seg.y0 + (b[1] / 100) * segH, x2: (b[2] / 100) * bmp.width, y2: seg.y0 + (b[3] / 100) * segH }))
          .filter((r: Unit["box"]) => {
            const w = r.x2 - r.x1;
            const h = r.y2 - r.y1;
            return Math.max(w / h, h / w) <= 3 && (w * h) / (bmp.width * segH) <= 0.35;
          }) as Unit["box"][];
        const ch = find(rid);
        if (ch && c.confidence === "high") {
          const form = (ch.forms.find((f) => f.id === String(c.form)) ?? ch.forms[0])?.id;
          if (!allRefs(ch).length) needRef.add(ch.id);
          mark(ch.id, { match: "known", confidence: "high" });
          sureHere.add(ch.id);
          place(ch.id, form, rects);
          continue;
        }
        // 다시 알아볼 수 없을 만큼 작게 그려진 새 인물은 다루지 않는다 (원경의 군중). 쓸 만한 크기로 나올 때 등록된다
        const big = rects.some((r) => Math.min(r.x2 - r.x1, r.y2 - r.y1) >= bmp.width * 0.08);
        if (!ch && !big) continue;
        unsure.push({ c, rects, claimed: ch?.id ?? find(c.maybe)?.id });
      }

      // ── (1b) 대조 확인: 확신 없는 인물의 crop 을 등록부의 기준 이미지와 일대일로 다시 본다.
      // 장면 전체에서 찾는 호출은 같은 인물을 놓치고 새로 등록하는 일이 있다. 그러면 그 인물의 말투가 끊긴다
      const verdicts = await pool(unsure, 8, async (u) => {
        const best = [...u.rects].sort((a, b) => area0(b) - area0(a))[0];
        // 이 구간에서 이미 찾은 인물도 후보에 넣는다: 한 구간에 컷이 여럿이면 같은 인물이 옷을 갈아입고 다시 나온다
        const pool2 = s.characters.filter((x) => allRefs(x).length);
        // 모델이 가리킨 인물을 맨 앞에 둔다
        const cands = [...pool2.filter((x) => x.id === u.claimed), ...pool2.filter((x) => x.id !== u.claimed)].slice(0, 10);
        if (!best || !cands.length) return null;
        const image = crop(bmp, best, { pad: 8, maxSide: 384, minSide: 192 });
        const parts: LLMPart[] = [{ type: "text", text: "Candidate:" }, { type: "image", image }];
        for (const x of cands)
          for (const f of [...new Set(allRefs(x).slice(0, 1).concat(allRefs(x).slice(-1)))]) {
            const img = refImage(s, f);
            if (img) parts.push({ type: "text", text: `Reference ${x.id} (${x.name} — ${x.description}):` }, { type: "image", image: img });
          }
        try {
          const v = extractJson<{ verdict?: string; id?: string; reason?: string }>(await call("scene", models.vision, VERIFY_SYSTEM, parts));
          const hit = cands.find((x) => x.id === String(v.id));
          return { verdict: hit && (v.verdict === "same" || v.verdict === "unsure") ? v.verdict : "different", hit, reason: String(v.reason ?? ""), image };
        } catch (e) {
          if ((e as Error).name === "AbortError") throw e;
          return null; // 확인하지 못하면 인물 찾기의 판단을 그대로 쓴다
        }
      });
      // '같은 인물'로 확인된 것을 먼저 처리한다. 그래야 그 인물과 닮았을 뿐인 다른 대상이 같은 자리에 먼저 붙지 않는다
      const rank = (i: number) => (verdicts[i]?.verdict === "same" ? 0 : verdicts[i]?.verdict === "unsure" ? 1 : 2);
      const orderIdx = unsure.map((_, i) => i).sort((a, b) => rank(a) - rank(b));
      orderIdx.forEach((i) => {
        const u = unsure[i];
        const v = verdicts[i];
        const claimed = u.claimed ? find(u.claimed) : undefined;
        // 한 구간에서 두 대상이 같은 인물로 확인되면 뒤의 것은 새 인물로 둔다 (한 인물이 두 번 붙는 것을 막는다)
        const target = v?.hit && !seen.get(v.hit.id)?.tentative ? v.hit : undefined;
        const already = !!target && sureHere.has(target.id);
        if (v && target && v.verdict === "same") {
          // 일대일 비교로 확인됨: 같은 id 를 쓰고, 이 모습을 기준 이미지에 더한다 (다음에는 더 쉽게 알아본다)
          const form = target.forms[0];
          // 이 이미지에서 방금 등록했거나 이 구간에서 이미 찾은 인물의 다른 모습(옷을 갈아입은 컷)도 기준 이미지로 남긴다
          const fresh = seen.get(target.id)?.match === "new";
          if (form && form.refs.length < 3 && (already || fresh || !target.seenIn.includes(reg.imageName))) addRef(s, target, v.image, form.id);
          mark(target.id, fresh ? { match: "new" } : { match: "known", confidence: "high", matchReason: v.reason });
          sureHere.add(target.id);
          place(target.id, form?.id, u.rects);
        } else if (v && target && v.verdict === "unsure" && seen.get(target.id)?.match === "new") {
          // 같은 이미지의 앞 구간에서 방금 등록한 인물과 닮았다: 확인 대기를 만들지 않고 그 인물로 둔다 (같은 쪽 안의 재등장)
          mark(target.id, { match: "new" });
          place(target.id, target.forms[0]?.id, u.rects);
        } else if (v && target && v.verdict === "unsure" && !already) {
          // 확신은 없지만 그 인물일 가능성이 높다: 새로 만들지 않고 기존 인물에 '확인 필요'로 붙인다.
          // 말투는 이어 쓰되, 이 이미지의 대사는 사람이 확인하기 전까지 말투의 근거로 쓰지 않는다
          addPending(s, target, v.image, reg.imageName, v.reason);
          mark(target.id, { match: "known", confidence: "low", tentative: true, matchReason: v.reason });
          sureHere.add(target.id);
          place(target.id, target.forms[0]?.id, u.rects);
        } else if (!v && claimed && find(String(u.c.id))) {
          // 확인 호출이 실패했고 인물 찾기는 기존 인물이라고 했다: 그 판단을 낮은 확신으로 쓴다
          mark(claimed.id, { match: "known", confidence: "low" });
          place(claimed.id, claimed.forms[0]?.id, u.rects);
        } else {
          // '다른 인물'로 판정된 후보는 '같은 인물일 수 있음'으로 남기지 않는다 (서로 다른 주인공끼리 경고가 뜨던 원인)
          const maybe = v ? (v.verdict !== "different" ? v.hit?.id : undefined) : claimed?.id;
          const ch = newCharacter(s, { name: String(u.c.label ?? u.c.name ?? "이름 없는 인물"), description: String(u.c.description ?? ""), firstSeen: reg.imageName, maybe });
          needRef.add(ch.id);
          mark(ch.id, { match: "new", maybe, ...(v?.reason ? { matchReason: v.reason } : {}) });
          place(ch.id, undefined, u.rects);
        }
      });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      // 인물을 못 찾아도 화자 지정은 시도한다 (대사 내용과 등록부만으로)
    }

    // 기준 이미지는 바로 만든다: 다음 구간의 인물 찾기가 이 인물을 알아봐야 하기 때문이다.
    // 화자 지정(2)이 이 박스를 틀렸다고 하면 그때 다른 박스로 다시 자르거나 지운다
    const area = (b: CastBox) => (b.box.x2 - b.box.x1) * (b.box.y2 - b.box.y1);
    const provisional = new Map<string, { file: string; box: CastBox }>();
    const makeRef = (id: string) => {
      const ch = find(id);
      const best = castBoxes.filter((b) => b.segment === segIdx && b.id === id).sort((a, b) => area(b) - area(a))[0];
      if (!ch || !best) return;
      const form = addRef(s, ch, crop(bmp, best.box, { pad: 8, maxSide: 384, minSide: 192 }));
      provisional.set(id, { file: form.refs[form.refs.length - 1], box: best });
      for (const b of castBoxes) if (b.id === id && b.segment === segIdx) b.form ??= form.id;
    };
    for (const id of needRef) makeRef(id);

    // ── (2) 화자 지정: 말풍선 번호(빨강)와 인물 위치(파랑)가 그려진 장면에서. 기다리지 않고 다음 구간으로 넘어간다
    // 이 작품에서 아직 말한 적이 없는 등록 인물 (애완동물, 말 없는 주변 인물). 다른 이미지에서의 기록만 본다
    const mute = (c: (typeof s.characters)[number]) => c.seenIn.some((x) => x !== reg.imageName) && !c.lines.some((l) => l.image !== reg.imageName && SPEECH.includes(l.type));
    const speakers = async () => {
    try {
      const here = castBoxes.filter((b) => b.segment === segIdx);
      const located = new Set(here.map((b) => b.id));
      const image = cropWithMarks(
        bmp,
        region,
        inSeg.map((u) => ({ label: String(u.order + 1), box: u.box })),
        1400,
        here.map((b) => ({ label: b.label ?? b.id, box: b.box })),
      );
// 서로 닿았거나 거의 닿은 말풍선 쌍: 다리로 이어진 한 화자의 말일 수도, 두 화자의 말풍선이 겹친 것일 수도 있다. 그림에서 확인하라고 짚어 준다
      const gapX = (p: Unit["box"], q: Unit["box"]) => Math.max(p.x1, q.x1) - Math.min(p.x2, q.x2);
      const gapY = (p: Unit["box"], q: Unit["box"]) => Math.max(p.y1, q.y1) - Math.min(p.y2, q.y2);
      const bubbles = inSeg.filter((u) => u.kind === "bubble");
      const touching: string[] = [];
      bubbles.forEach((p, i) =>
        bubbles.slice(i + 1).forEach((q) => {
          const near = bmp.width * 0.03;
          if (gapX(p.box, q.box) < near && gapY(p.box, q.box) < near && (gapX(p.box, q.box) < 0 || gapY(p.box, q.box) < 0))
            touching.push(`${p.order + 1} and ${q.order + 1} touch or nearly touch: look whether a bridge joins them (then they have the same speaker) or they are two speakers' bubbles side by side`);
        }),
      );
            const others = s.characters.filter((c) => !located.has(c.id)).slice(0, 40);
      const text =
        `<cast>\n${s.characters.filter((c) => located.has(c.id)).map((c) => describe(c) + (mute(c) ? " [no spoken lines so far in this work]" : "")).join("\n") || "(no character was located in this scene)"}` +
        (others.length ? `\nnot located in this scene:\n${others.map(describe).join("\n")}` : "") +
        `\n</cast>\n` +
        context +
        `<regions>\n${inSeg.map((u) => `${u.order + 1} [${ocrOf.get(u.id)!.type}]: ${ocrOf.get(u.id)!.text.replace(/\n/g, " / ")}`).join("\n")}\n</regions>` +
        (touching.length ? `\n<touching>\n${touching.join("\n")}\n</touching>` : "");
      const j = extractJson<{ speakers?: any[]; names?: any[]; same_as?: any[]; bad_boxes?: any[]; unboxed_text?: any[] }>(
        await call("scene", models.vision, opt.system, [{ type: "image", image }, { type: "text", text }]),
      );
      const resolve = (v: unknown) => {
        const ch = find(v);
        if (ch && !seen.has(ch.id)) mark(ch.id, { match: "known", confidence: "low" });
        return ch?.id ?? null;
      };
      for (const sp of j.speakers ?? []) {
        const u = inSeg.find((x) => String(x.order + 1) === String(sp.n));
        const o = u && ocrOf.get(u.id);
        if (!o) continue;
        if (LINE_TYPES.includes(sp.type) && sp.type !== "none") o.type = sp.type;
        if (o.type !== "dialogue") delete o.tone;
        const noSpeaker = o.type === "system" || o.type === "other";
        o.speaker = noSpeaker ? null : resolve(sp.speaker);
        o.addressee = noSpeaker || o.type === "thought" ? null : resolve(sp.to);
        o.speakerBasis = o.speaker && BASES.includes(sp.basis) ? sp.basis : undefined;
        o.speakerForm = o.speaker ? here.find((b) => b.id === o.speaker)?.form : undefined;
      }
      for (const n of j.names ?? []) {
        const ch = find(n?.id);
        const evidence = String(n?.evidence ?? "");
        if (!ch || ch.named || !n.name || !evidence) continue;
        if (ch.name !== String(n.name)) ch.aliases = [...new Set([...ch.aliases, ch.name])];
        ch.name = String(n.name);
        ch.named = true;
        ch.nameEvidence = evidence;
        s.events.push({ op: "name", id: ch.id, name: ch.name, evidence, image: reg.imageName });
      }
      for (const x of j.same_as ?? []) {
        const ch = find(x?.id);
        const other = find(x?.same_as);
        if (!ch || !other || ch === other || !x.evidence) continue;
        ch.maybe = other.id;
        ch.maybeReason = String(x.evidence);
        seen.set(ch.id, { ...seen.get(ch.id), maybe: other.id });
      }
      // 인물을 담지 못한 박스는 버린다: 화자 근거로도, 기준 이미지로도 쓰지 않는다
      const bad = new Set((j.bad_boxes ?? []).map(String));
      if (bad.size) {
        for (let i = castBoxes.length - 1; i >= 0; i--) if (castBoxes[i].segment === segIdx && bad.has(castBoxes[i].label ?? castBoxes[i].id)) castBoxes.splice(i, 1);
        s.events.push({ op: "bad_boxes", image: reg.imageName, labels: [...bad] });
        // 틀린 박스에서 자른 기준 이미지는 지우고, 남은 박스가 있으면 거기서 다시 자른다
        for (const [id, pv] of provisional) {
          if (castBoxes.includes(pv.box)) continue;
          const ch = find(id);
          for (const f of ch?.forms ?? []) f.refs = f.refs.filter((x) => x !== pv.file);
          s.refs.delete(pv.file);
          s.newRefs.delete(pv.file);
          provisional.delete(id);
          makeRef(id);
        }
      }
      for (const t of j.unboxed_text ?? []) {
        const x = Number(t.x) / 100;
        const y = Number(t.y) / 100;
        if (!t.text || !(x >= 0 && x <= 1 && y >= 0 && y <= 1)) continue;
        const type: LineType | undefined = LINE_TYPES.includes(t.type) && t.type !== "none" ? t.type : undefined;
        missedText.push({ segment: segIdx, text: String(t.text), x, y: (seg.y0 + y * segH) / bmp.height, ...(type ? { type } : {}) });
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      // 화자 지정 실패는 치명적이지 않다: 이 구간은 화자 없이 진행 (진단에 표시됨)
    }
    onProgress("화자 지정 중…", ++speakersDone, segIds.length);
    };
    // ── (2b) 검출 보완: 빨간 박스 밖에 남은 글자를 전용 호출로 찾는다 (화자 지정 호출에 얹었을 때는 하나도 찾지 못했다)
    const sweep = async () => {
      if (!opt.sweep) return;
      try {
        const image = cropWithMarks(bmp, region, inSeg.map((u) => ({ label: String(u.order + 1), box: u.box })), 1600);
        const j = extractJson<{ items?: any[] }>(await call("scene", models.vision, SWEEP_SYSTEM, [{ type: "image", image }]));
        for (const t of j.items ?? []) {
          const b = Array.isArray(t?.box) ? t.box.map(Number) : [];
          if (!t?.text || b.length !== 4 || !b.every((v: number) => v >= 0 && v <= 100) || b[2] <= b[0] || b[3] <= b[1]) continue;
          const box = { x1: (b[0] / 100) * bmp.width, y1: seg.y0 + (b[1] / 100) * segH, x2: (b[2] / 100) * bmp.width, y2: seg.y0 + (b[3] / 100) * segH };
          const cx = (box.x1 + box.x2) / 2;
          const cy = (box.y1 + box.y2) / 2;
          const type: LineType | undefined = LINE_TYPES.includes(t.type) && t.type !== "none" ? t.type : undefined;
          // 화자 지정 호출이 이미 보고한 같은 텍스트는 박스가 있는 이쪽 것으로 바꾼다
          missedText.push({ segment: segIdx, text: String(t.text), x: cx / bmp.width, y: cy / bmp.height, box, ...(type ? { type } : {}) });
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;
      }
    };
    // 중단 오류는 모아 두었다가 아래에서 한 번에 던진다 (기다리지 않는 약속이 거부된 채 떠돌지 않게)
    // 검출 보완은 인물 찾기와 무관하므로 화자 지정과 동시에 돌린다
    speakerTasks.push(Promise.all([speakers(), sweep()]).catch((e) => e));
  }
  const failed = (await Promise.all(speakerTasks)).find((e) => e instanceof Error);
  if (failed) throw failed;
  // 화자 지정 호출과 검출 보완 호출이 같은 텍스트를 보고했으면 박스가 있는 쪽만 남긴다
  const flat = (t: string) => t.replace(/\s/g, "");
  for (let i = missedText.length - 1; i >= 0; i--) {
    const m = missedText[i];
    if (m.box) {
      // 박스가 있는 보고끼리: 중심이 앞선 보고의 박스 안에 있으면 같은 것으로 보고 뒤의 것을 버린다
      const cx = (m.box.x1 + m.box.x2) / 2;
      const cy = (m.box.y1 + m.box.y2) / 2;
      const inside = (b: NonNullable<typeof m.box>, x: number, y: number) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2;
      if (missedText.some((x, k) => k < i && x.box && x.segment === m.segment && (inside(x.box, cx, cy) || inside(m.box!, (x.box.x1 + x.box.x2) / 2, (x.box.y1 + x.box.y2) / 2)))) missedText.splice(i, 1);
      continue;
    }
    // 글이 같거나, 박스가 있는 보고의 자리 안(여유 6%)에 중심이 들어오면 같은 것이다 ("쾅!" 과 "콰앙!" 처럼 판독만 다른 경우)
    const pad = bmp.width * 0.06;
    const near = (x: (typeof missedText)[number]) =>
      !!x.box && m.x * bmp.width >= x.box.x1 - pad && m.x * bmp.width <= x.box.x2 + pad && m.y * bmp.height >= x.box.y1 - pad && m.y * bmp.height <= x.box.y2 + pad;
    if (missedText.some((x) => x !== m && x.box && x.segment === m.segment && (flat(x.text) === flat(m.text) || near(x)))) missedText.splice(i, 1);
  }

  // 인물별 원문 대사를 등록부에 쌓는다 (말투의 근거). 같은 이미지를 다시 돌리면 그 이미지의 대사는 갈아 끼운다
  for (const c of s.characters) c.lines = c.lines.filter((l) => l.image !== reg.imageName);
  for (const o of ocr) {
    const ch = o.speaker ? find(o.speaker) : null;
    if (ch) ch.lines.push({ image: reg.imageName, seg: units.find((u) => u.id === o.id)?.segment, text: o.text, type: o.type, to: o.addressee ?? null, ...(seen.get(ch.id)?.tentative ? { tentative: true } : {}) });
  }
  for (const c of s.characters) c.lines = c.lines.slice(-80);
  // 대사가 하나도 남지 않은 인물의 자동 말투는 지운다 (화자 지정이 바뀌어 근거가 사라진 경우)
  for (const c of s.characters) if (c.voice && !c.voice.locked && !c.lines.some((l) => SPEECH.includes(l.type))) delete c.voice;

  // 이번 이미지에서 새로 찾았지만 대사도 없고 이름이 불리지도 않은 대상(배경 인물, 애완동물)은 등록하지 않는다.
  // 화자 지정의 근거로는 이미 썼고, 등록부에 쌓이면 이후 모든 이미지의 대조가 느려지고 비싸진다. 말을 하거나 불릴 때 등록된다
  const silent = s.characters.filter((c) => seen.get(c.id)?.match === "new" && !c.named && !c.lines.some((l) => l.image === reg.imageName));
  if (silent.length) {
    const gone = new Set(silent.map((c) => c.id));
    for (const c of silent) for (const f of allRefs(c)) {
      s.refs.delete(f);
      s.newRefs.delete(f);
    }
    s.characters = s.characters.filter((c) => !gone.has(c.id));
    for (const c of s.characters) if (c.maybe && gone.has(c.maybe)) delete c.maybe;
    s.events = s.events.filter((e) => !(e.op === "register" && gone.has(String(e.id))));
    for (const id of gone) seen.delete(id);
    for (let i = castBoxes.length - 1; i >= 0; i--) if (gone.has(castBoxes[i].id)) castBoxes.splice(i, 1);
  }

  // ── (3) 말투 고정: 아직 말투가 없거나, 임시(확신 낮음)였는데 대사가 더 쌓였거나, 이 번역 언어의 말투가 없는 인물만
  const t0 = performance.now();
  const hasTarget = (c: (typeof s.characters)[number]) => !!(c.voice?.outer?.target[tgt] || c.voice?.inner?.target[tgt]);
  const scenesOf = (c: (typeof s.characters)[number]) => new Set(c.lines.filter((l) => !l.tentative && SPEECH.includes(l.type)).map((l) => `${l.image}#${l.seg ?? 0}`)).size;
  const need = s.characters.filter((c) => {
    // 확신 없이 붙인 대사는 말투의 근거로 쓰지 않는다 (다른 인물의 대사일 수 있다)
    if (!seen.has(c.id) || !c.lines.some((l) => !l.tentative && SPEECH.includes(l.type))) return false;
    if (!c.voice) return true;
    if (!hasTarget(c)) return true;
    return !c.voice.locked && c.voice.confidence === "low" && c.lines.length > c.voice.basedOnLines;
  });
  if (need.length) {
    onProgress(`말투 정하는 중… (${need.length}명)`);
    try {
      const nameOf = (id?: string | null) => (id ? `${id}(${find(id)?.name ?? "?"})` : "");
      const text =
        (s.work.notes?.trim() ? `<work_notes>\n${s.work.notes.trim()}\n</work_notes>\n` : "") +
        (opt.characterNotes.trim() ? `<notes>\n${opt.characterNotes.trim()}\n</notes>\n` : "") +
        `<characters>\n${need
          .map(
            (c) =>
              `${describe(c)}${c.persona ? `\npersona (given): ${c.persona}` : ""}` +
              (c.voice ? `\ncurrent: ${JSON.stringify({ outer: c.voice.outer, inner: c.voice.inner, by_listener: c.voice.byListener, locked: !!c.voice.locked })}` : "") +
              `\nlines:\n${c.lines.filter((l) => !l.tentative).map((l) => `- [${l.type}${l.to ? ` → ${nameOf(l.to)}` : ""}] ${l.text.replace(/\n/g, " / ")}`).join("\n")}`,
          )
          .join("\n\n")}\n</characters>`;
      const j = extractJson<{ characters?: any[] }>(await call("voice", models.voice, voiceSystem(opt.direction), [{ type: "text", text }]));
      for (const v of j.characters ?? []) {
        const ch = need.find((c) => c.id === String(v?.id));
        if (!ch) continue;
        const old = ch.voice;
        // 사람이 확정한 말투는 원문 쪽 설명을 바꾸지 않고, 이 번역 언어의 말투만 채운다
        const spec = (cur: { source: string; target: Record<string, string> } | undefined, got: any) => {
          if (!got?.target && !cur) return undefined;
          return { source: old?.locked && cur ? cur.source : String(got?.source ?? cur?.source ?? ""), target: { ...cur?.target, ...(got?.target ? { [tgt]: String(got.target) } : {}) } };
        };
        const byListener = [...(old?.byListener ?? [])];
        for (const b of Array.isArray(v.by_listener) ? v.by_listener : []) {
          const to = find(b?.to)?.id;
          if (!to || !b.target) continue;
          const cur = byListener.find((x) => x.to === to);
          if (cur) Object.assign(cur, spec(cur, b));
          else if (!old?.locked) byListener.push({ to, ...spec(undefined, b)! });
        }
        ch.voice = {
          outer: spec(old?.outer, v.outer),
          inner: spec(old?.inner, v.inner),
          byListener,
          evidence: old?.locked ? old.evidence : (Array.isArray(v.evidence) ? v.evidence.map(String).slice(0, 4) : []),
          // 한 장면의 대사만 본 말투는 임시다: 그 장면의 상황(무대 시연, 싸움)이 말투에 섞여 있을 수 있다. 다른 장면에서 다시 확인되면 확정한다
          confidence: old?.locked ? old.confidence : v.confidence === "high" && scenesOf(ch) >= 2 ? "high" : "low",
          locked: old?.locked,
          basedOnLines: ch.lines.length,
        };
        if (v.persona && !ch.persona) ch.persona = String(v.persona);
        s.events.push({ op: "voice", id: ch.id, lang: tgt, confidence: ch.voice.confidence, lines: ch.lines.length });
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      // 말투를 못 정해도 번역은 진행한다 (번역 모델이 그 인물의 말투를 그때그때 정한다)
    }
  }
  const voiceMs = need.length ? performance.now() - t0 : 0;

  await saveSession(s);
  const cast = [...seen.entries()]
    .map(([id, info]) => toCastMember(s, find(id)!, tgt, info))
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  // 합치기 등으로 사라진 id 를 가리키는 화자가 없게 한다
  const ids = new Set(cast.map((c) => c.id));
  for (const o of ocr) {
    if (o.speaker && !ids.has(o.speaker)) o.speaker = null;
    if (o.addressee && !ids.has(o.addressee)) o.addressee = null;
  }
  return { cast, missedText, castBoxes, voiceMs };
}

/** 검출 + 단위 묶기 + 기하 읽는 순서. LLM 을 쓰지 않으므로 API 키 없이 돌아간다 */
export interface DetectRun {
  bitmap: ImageBitmap;
  detection: DetectResult;
  units: Unit[];
  segments: Segment[];
  timing: StageTiming;
}

export async function runDetect(image: Blob, settings: Settings, onProgress: OnProgress, signal?: AbortSignal): Promise<DetectRun> {
  onProgress({ stage: "detect", message: "말풍선 검출 중…" });
  const t0 = performance.now();
  const [detection, bitmap] = await Promise.all([detect(image, settings, signal), createImageBitmap(image)]);
  const built = assignSegmentsAndOrder(
    buildUnits(detection.boxes),
    detection.image.width,
    detection.image.height,
    settings.options.readingDirection,
  );
  return {
    bitmap,
    detection,
    units: built.units,
    segments: built.segments,
    timing: { stage: "detect", latencyMs: Math.round(performance.now() - t0), calls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
}

export type BaseStage = "ocr" | "order" | "scene";
const ALL_BASE: BaseStage[] = ["ocr", "order", "scene"];

/**
 * 검출 → OCR(+교차 확인) → 순서 보정 → 장면 분석. 번역 설정과 무관한 공통 부분.
 *
 * plan 을 주면 일부 단계만 돌린다. 돌리지 않는 단계의 결과는 plan.prev 에서 가져온다.
 * OCR 을 다시 돌리면 번역 단위가 바뀔 수 있으므로 순서 보정·화자 결과는 버린다.
 */
export async function runBase(
  image: Blob,
  settings: Settings,
  onProgress: OnProgress,
  signal?: AbortSignal,
  ocrLang?: string,
  pre?: DetectRun,
  plan?: { stages: Set<BaseStage>; prev?: BaseRun },
  reg?: RegistryCtx,
): Promise<BaseRun> {
  const o = settings.options;
  const calls: CallRecord[] = [];
  const call = makeCaller(settings, calls, signal);
  // ocrUnits 는 "ocr" 단계로 기록하므로, 교차 확인 호출은 단계명을 바꿔 기록한다
  const makeStageCaller =
    (stage: CallRecord["stage"]): ReturnType<typeof makeCaller> =>
    (_s, m, system, parts) =>
      call(stage, m, system, parts);
  const run = plan?.stages ?? new Set(ALL_BASE);
  const prev = plan?.prev;

  let det = pre;
  if (!det && prev) {
    // 저장된 검출 결과에서 번역 단위를 다시 만든다 (검출 서버를 다시 부르지 않는다)
    const built = assignSegmentsAndOrder(buildUnits(prev.detection.boxes), prev.detection.image.width, prev.detection.image.height, o.readingDirection);
    det = {
      bitmap: prev.bitmap,
      detection: prev.detection,
      units: built.units,
      segments: prev.segments,
      timing: prev.baseTimings.find((t) => t.stage === "detect") ?? { stage: "detect", latencyMs: 0, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
  }
  det ??= await runDetect(image, settings, onProgress, signal);
  const { detection, bitmap, segments } = det;
  const timings: StageTiming[] = [det.timing];
  // 다시 돌리지 않는 단계의 시간·호출 기록은 이전 것을 유지한다
  const kept = new Set<string>();
  const keep = (...stages: StageTiming["stage"][]) => stages.forEach((st) => kept.add(st));

  const srcName = ocrLang ?? langs(o.direction).srcName;
  const ocrSystem = buildPrompt("ocr", { direction: o.direction, srcName }, o.prompts?.ocr);
  let units: Unit[];
  let ocr: OcrItem[];
  let dropped: BaseRun["dropped"] = [];
  let cast: CastMember[] = [];
  let missedText: BaseRun["missedText"] = [];
  let castBoxes: CastBox[] = [];
  let workNotes: string | undefined;
  let t0 = performance.now();

  // ── OCR (+ 교차 확인)
  if (run.has("ocr")) {
    // 아래에서 순서·번호를 바꾸므로 복사해서 쓴다 (검출만 끝난 화면이 이 객체를 보고 있다)
    units = det.units.map((u) => ({ ...u }));
    onProgress({ stage: "ocr", message: "OCR 중…", done: 0, total: units.length });
    const blocks = new Map<string, { item: OcrItem; box: Unit["box"] }[]>();
    const ocrMap = await ocrUnits(
      bitmap,
      units,
      ocrSystem,
      settings.stages.ocr,
      o.ocrBatchSize,
      call,
      (done) => onProgress({ stage: "ocr", message: "OCR 중…", done, total: units.length }),
      blocks,
    );
    // 묶기 보완: 검출 영역 하나에 글 덩어리가 여럿이면(붙은 말풍선, 모양이 다른 두 부분) 덩어리마다 번역 단위로 나눈다.
    // 검출기가 같은 그림을 언어판에 따라 하나로도 둘로도 잡기 때문에, 여기서 맞춰야 뒤 단계가 흔들리지 않는다
    if (blocks.size) {
      units = units.flatMap((u) => {
        const bs = blocks.get(u.id);
        if (!bs) return [u];
        return bs.map((b, k) => {
          const id = `${u.id}_${k + 1}`;
          ocrMap.set(id, { ...b.item, id });
          return { ...u, id, box: b.box, textBox: b.box, detId: `${u.detId}#${k + 1}`, split: true };
        });
      });
    }
    timings.push(timing("ocr", performance.now() - t0, calls));

    // 텍스트가 없다고 판정된 영역 제거 (빈 말풍선, 검출 오탐)
    units = units.filter((u) => {
      const it = ocrMap.get(u.id);
      const ok = !!it && it.type !== "none" && !!it.text;
      if (!ok) dropped.push({ detId: u.detId, box: u.box, score: u.score, kind: u.kind });
      return ok;
    });
    const ocrByUnit = units.map((u) => ocrMap.get(u.id)!);
    renumber(units);
    units.forEach((u, i) => {
      u.geoOrder = i;
      u.orderSource = "geometry";
    });
    ocr = units.map((u, i) => ({ ...ocrByUnit[i], id: u.id }));

    // 교차 확인: 다른 모델(Judge 모델)로 한 번 더 읽어 판독이 갈리는 말풍선을 찾는다
    const same = settings.stages.judge.provider === settings.stages.ocr.provider && settings.stages.judge.model === settings.stages.ocr.model;
    if (o.ocrCrossCheck && units.length && !same) {
      t0 = performance.now();
      onProgress({ stage: "verify", message: "OCR 교차 확인 중…", done: 0, total: units.length });
      try {
        const alt = await ocrUnits(bitmap, units, ocrSystem, settings.stages.judge, o.ocrBatchSize, makeStageCaller("verify"), (done) =>
          onProgress({ stage: "verify", message: "OCR 교차 확인 중…", done, total: units.length }),
        );
        for (const it of ocr) {
          const a = alt.get(it.id);
          if (!a) continue;
          it.altText = a.text;
          it.agreement = Math.round(similarity(it.text, a.text) * 100) / 100;
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;
      }
      // 두 판독이 갈린 말풍선은 크게 확대해 한 번 더 읽는다. 세 번째 판독이 둘 중 하나와 같으면 그쪽을 원문으로 삼는다
      const split2 = ocr.filter((x) => x.altText != null && (x.agreement ?? 1) < 0.8);
      if (split2.length) {
        try {
          const parts: LLMPart[] = [];
          for (const x of split2) {
            const u = units.find((y) => y.id === x.id)!;
            parts.push({ type: "text", text: `id: ${x.id}` }, { type: "image", image: crop(bitmap, u.box, { pad: 10, maxSide: 1280, minSide: 640, masks: nestedBoxes(u, units) }) });
          }
          parts.push({ type: "text", text: `Transcribe these ${split2.length} region(s). They are enlarged because earlier readings disagreed; read each character carefully, including repeated or stretched letters in sound effects.` });
          const third = await callJson<{ items?: any[] }>(makeStageCaller("verify"), "verify", settings.stages.ocr, ocrSystem, parts);
          for (const it of third.items ?? []) {
            const x = split2.find((y) => y.id === String(it?.id));
            const text = Array.isArray(it?.blocks) ? it.blocks.map((b: any) => String(b.text ?? "").trim()).join("\n") : String(it?.text ?? "").trim();
            if (!x || !text) continue;
            const a = similarity(text, x.text);
            const b = similarity(text, x.altText!);
            // 둘 중 하나와 거의 같을 때만 따른다. 셋이 모두 다르면 원문을 그대로 두고 불일치 표시를 남긴다
            if (Math.max(a, b) < 0.9) continue;
            if (b > a) [x.text, x.altText] = [x.altText!, x.text];
            x.reread = true;
          }
        } catch (e) {
          if ((e as Error).name === "AbortError") throw e;
        }
      }
      timings.push(timing("verify", performance.now() - t0, calls));
    }
  } else {
    if (!prev) throw new Error("이전 단계 결과가 없습니다. 검출부터 실행하세요.");
    units = prev.units.map((u) => ({ ...u }));
    ocr = prev.ocr.map((x) => ({ ...x }));
    dropped = prev.dropped;
    cast = prev.cast;
    missedText = prev.missedText;
    castBoxes = prev.castBoxes;
    workNotes = prev.workNotes;
    keep("ocr", "verify", "order", "scene", "voice");
  }

  // ── 읽는 순서 보정
  if (run.has("order")) {
    kept.delete("order");
    t0 = performance.now();
    // 다시 돌릴 때는 좌표 순서로 되돌린 뒤 보정한다
    units.sort((a, b) => a.geoOrder - b.geoOrder);
    units.forEach((u) => (u.orderSource = "geometry"));
    if (o.vlmOrderFix) {
      const targets = segments.filter((s) => s.ambiguous && units.filter((u) => u.segment === s.index).length > 1);
      onProgress({ stage: "order", message: `읽는 순서 확인 중… (애매한 구간 ${targets.length}개)` });
      const orderSystem = buildPrompt("order", { direction: o.direction, readingDirection: o.readingDirection }, o.prompts?.order);
      const fixed = await pool(targets, 2, async (s) => {
        try {
          return await fixOrder(bitmap, s, units.filter((u) => u.segment === s.index), orderSystem, settings.stages.ocr, call);
        } catch (e) {
          if ((e as Error).name === "AbortError") throw e;
          return null; // 보정 실패는 치명적이지 않다: 좌표 순서 유지
        }
      });
      targets.forEach((s, i) => {
        const f = fixed[i];
        if (!f) return;
        const start = units.findIndex((u) => u.segment === s.index);
        units.splice(start, f.length, ...f);
      });
    }
    timings.push(timing("order", performance.now() - t0, calls));
    // 순서가 바뀌었을 수 있으니, 번호를 다시 매기기 전에 이전 id 로 OCR 결과를 찾아둔다
    const byOld = new Map(ocr.map((x) => [x.id, x]));
    const ocrByUnit = units.map((u) => byOld.get(u.id));
    renumber(units);
    if (ocr.length) ocr = units.map((u, i) => ({ ...ocrByUnit[i]!, id: u.id }));
  }

  // ── 화자·캐릭터 (인물 찾기 → 화자 지정 → 말투 고정)
  if (run.has("scene")) {
    kept.delete("scene");
    kept.delete("voice");
    // 이 단계가 지난 실행에서 보완해 넣은 단위는 걷어 내고 다시 찾는다. 남겨 두면 다시 돌릴 때마다 지난번의 오검출·중복이 그대로 따라온다
    if (o.recoverMissedText && units.some((u) => u.recovered)) {
      const keep = new Set(units.filter((u) => !u.recovered).map((u) => u.id));
      units = units.filter((u) => keep.has(u.id));
      const byOld = new Map(ocr.filter((x) => keep.has(x.id)).map((x) => [x.id, x]));
      const ocrByUnit = units.map((u) => byOld.get(u.id));
      renumber(units);
      if (ocr.length) ocr = units.map((u, i) => ({ ...ocrByUnit[i]!, id: u.id }));
    }
    for (const x of ocr) {
      delete x.speaker;
      delete x.addressee;
      delete x.speakerBasis;
      delete x.speakerForm;
    }
    cast = [];
    missedText = [];
    castBoxes = [];
    workNotes = reg?.session.work.notes;
    if (o.sceneAnalysis && units.length && ocr.length) {
      t0 = performance.now();
      const res = await analyseScenes(
        bitmap,
        units,
        segments,
        ocr,
        {
          system: buildPrompt("scene", { direction: o.direction, srcName }, o.prompts?.scene),
          direction: o.direction,
          characterNotes: o.characterNotes,
          glossary: o.useGlossary ? o.glossary : [],
          sweep: o.recoverMissedText,
        },
        { vision: settings.stages.ocr, voice: settings.stages.translate },
        call,
        (message, done, total) => onProgress({ stage: "scene", message, done, total }),
        // 작품을 고르지 않았으면 저장하지 않는 임시 등록부로 같은 절차를 탄다
        reg ?? { session: ephemeralSession(), imageName: "" },
      );
      cast = res.cast;
      missedText = res.missedText;
      castBoxes = res.castBoxes;
      // 검출 보완: VLM 이 찾은 박스 밖 텍스트를 번역 단위로 추가한다. 박스는 보고된 중심점 주변의 추정 위치다
      if (o.recoverMissedText && missedText.length) {
        const W = bitmap.width;
        const added: { unit: Unit; item: OcrItem }[] = [];
        for (const [i, mt] of missedText.entries()) {
          const cx = mt.x * W;
          const cy = mt.y * bitmap.height;
          // 이미 있는 단위의 박스 안이면 검출 누락이 아니다
          if (units.some((u) => cx >= u.box.x1 && cx <= u.box.x2 && cy >= u.box.y1 && cy <= u.box.y2)) continue;
          const box = mt.box ?? { x1: Math.max(0, cx - W * 0.07), y1: Math.max(0, cy - W * 0.035), x2: Math.min(W, cx + W * 0.07), y2: Math.min(bitmap.height, cy + W * 0.035) };
          added.push({
            unit: { id: `r${i}`, kind: "free", box, score: 0, segment: mt.segment, order: 0, orderSource: "geometry", geoOrder: 0, pairing: "free", detId: `vlm${i + 1}`, recovered: true },
            item: { id: `r${i}`, text: mt.text, type: mt.type ?? "sfx", speaker: null, addressee: null },
          });
        }
        if (added.length) {
          for (const a of added) {
            // 같은 구간에서 세로 위치가 맞는 자리에 끼운다
            const cy = (a.unit.box.y1 + a.unit.box.y2) / 2;
            let at = units.findIndex((u) => u.segment > a.unit.segment || (u.segment === a.unit.segment && (u.box.y1 + u.box.y2) / 2 > cy));
            if (at < 0) at = units.length;
            units.splice(at, 0, a.unit);
            ocr.push(a.item);
          }
          const byOld = new Map(ocr.map((x) => [x.id, x]));
          const ocrByUnit = units.map((u) => byOld.get(u.id)!);
          renumber(units);
          units.forEach((u) => u.recovered && (u.geoOrder = u.order));
          ocr = units.map((u, i) => ({ ...ocrByUnit[i], id: u.id }));
          missedText = [];
        }
      }
      timings.push(timing("scene", performance.now() - t0 - res.voiceMs, calls));
      if (res.voiceMs) timings.push(timing("voice", res.voiceMs, calls));
    }
  }

  const order: StageTiming["stage"][] = ["detect", "ocr", "verify", "order", "scene", "voice"];
  const allTimings = [...timings, ...(prev?.baseTimings ?? []).filter((t) => kept.has(t.stage))].sort(
    (a, b) => order.indexOf(a.stage) - order.indexOf(b.stage),
  );
  const allCalls = [...(prev?.baseCalls ?? []).filter((c) => kept.has(c.stage) || c.note), ...calls];
  return { bitmap, detection, units, segments, ocr, baseTimings: allTimings, baseCalls: allCalls, dropped, cast, missedText, castBoxes, workNotes };
}

// ───────── 4·5. 번역 + Judge ─────────
export interface VariantConfig {
  label: string;
  translate: StageModel;
  judge: StageModel;
  contextN: number;
  useImage: boolean;
  useGlossary: boolean;
  useSpeakers: boolean;
  extraPrompt: string;
}

export function variantFromSettings(s: Settings, label = "A"): VariantConfig {
  return {
    label,
    translate: s.stages.translate,
    judge: s.stages.judge,
    contextN: s.options.contextN,
    useImage: s.options.useImageInTranslation,
    useGlossary: s.options.useGlossary,
    useSpeakers: true,
    extraPrompt: s.options.extraTranslationPrompt,
  };
}

/**
 * 한 문장을 여러 말풍선에 나눈 번역을 코드로 검사한다. 문제가 있으면 그 설명을 돌려준다(다시 나누는 호출에 그대로 준다).
 * 어순이 다른 언어 쌍에서는 "앞 조각에서 문장을 끝내고 이름을 따로 부르는" 결과가 프롬프트 규칙만으로는 없어지지 않았다
 */
export function splitProblem(src: string[], parts: string[], open: boolean[] | undefined, tgt: string): string {
  if (parts.length !== src.length) return "the number of parts does not match the number of bubbles";
  if (parts.some((p) => !/[\p{L}\p{N}]/u.test(p))) return "a part has no words of its own";
  for (let k = 0; k < parts.length - 1; k++) {
    // 원문의 그 조각이 그 자체로 완결된 절이면(…잊지 않았겠죠, / 사프란!) 번역에서도 끝나 있어도 된다
    if (open && open[k] === false) continue;
    const p = parts[k].trim().replace(/[\s"'」』”’)]+$/u, "");
    if (/[.!?。！？]$/.test(p) && !/(\.{2,}|…)$/.test(p)) return `part ${k + 1} closes the sentence with final punctuation`;
    const bare = p.replace(/[,、，…‥~～\s.]+$/u, "");
    const closed = tgt === "ko" ? /(니다|니까|어요|아요|에요|예요|해요|세요|네요|군요|았다|었다|였다|한다|이다)$/ : tgt === "ja" ? /(です|ます|でした|ました|ません|である|だよ|だね|ですよ|ですね|ますよ|ますね)$/ : null;
    if (closed?.test(bare))
      return `part ${k + 1} ends in a finished sentence ending ("…${bare.slice(-6)}") although the source part is grammatically unfinished: it has to end in a modifying or connecting form that leads into part ${k + 2}`;
  }
  for (let k = 0; k < src.length; k++) {
    const s = src[k].replace(/\n/g, " ").trim();
    if (displayWidth(s) <= 14 && /[!?！？]$/.test(s) && displayWidth(parts[k].replace(/\n/g, " ").trim()) > Math.max(16, displayWidth(s) * 2.2))
      return `part ${k + 1} is only a name or a shout in the source but carries more than that in the translation`;
  }
  return "";
}

/**
 * 말투 설명에서 예문을 뺀다. 등록부의 말투는 "종결은 「〜だよ」… 예: 「やったあ!」"처럼 어미 꼴과 예문이 섞여 있는데,
 * 예문을 그대로 넘기면 번역 모델이 뜻이 다른 줄에 그 문구를 통째로 쓴다 (각오를 다지는 "좋았어!" → 기뻐하는 「やったあ!」).
 * 꼴(〜·~ 가 든 것)과 짧은 낱말(일인칭·호칭)은 남기고, 문장 부호가 있거나 긴 인용만 지운다
 */
export function voicePattern(text: string) {
  const isExample = (q: string) => !/[〜~]/.test(q) && (/[!?！？。、,…]/.test(q) || [...q].length > 6);
  return text
    .replace(/「([^」]*)」|『([^』]*)』|“([^”]*)”|"([^"]*)"|'([^']*)'/g, (m, a, b, c, d, e) => (isExample(a ?? b ?? c ?? d ?? e ?? "") ? "" : m))
    .replace(/\s*(예|例|e\.g\.)\s*[:：]\s*(?=$|[.。,，;])/g, "")
    .replace(/([.。])\s*[.。]/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/[\s:：,，、]+$/g, "")
    .trim();
}

/**
 * 등록부의 말투를 넘긴다: 번역 모델이 인물의 말투를 매번 새로 정하지 않게.
 * fixedOnly 는 판정(Judge·짝 비교)용이다: 임시 말투는 파이프라인이 이 장면을 보고 스스로 정한 것이라 채점 기준으로는 쓰지 않는다
 */
function castText(base: BaseRun, opts: { fixedOnly?: boolean } = {}) {
  const castLine = (c: CastMember) =>
    [
      `${c.id}: ${c.unnamed ? `(name unknown; "${c.name}" is only a label for how they look, never use it in a translation)` : c.name} — ${c.description}`,
      c.persona && `  persona: ${c.persona}`,
      ...(opts.fixedOnly && c.voice?.provisional
        ? []
        : [
            c.voice?.provisional && `  the voice below is PROVISIONAL: it was read from a single scene and may reflect that situation rather than the character`,
            c.voice?.outer && `  voice (spoken): ${voicePattern(c.voice.outer)}`,
            c.voice?.inner && `  voice (thought, first-person narration): ${voicePattern(c.voice.inner)}`,
            ...(c.voice?.byListener ?? []).map((b) => `  voice to ${b.to}: ${voicePattern(b.voice)}`),
          ]),
    ]
      .filter(Boolean)
      .join("\n");
  return (base.workNotes?.trim() ? `<work_notes>\n${base.workNotes.trim()}\n</work_notes>\n` : "") + `<cast>\n${base.cast.map(castLine).join("\n")}\n</cast>\n\n`;
}

export async function runVariant(
  base: BaseRun,
  v: VariantConfig,
  settings: Settings,
  onProgress: OnProgress,
  signal?: AbortSignal,
  skipJudge = false,
  /** 주면 번역을 다시 하지 않고 이 번역을 그대로 평가만 한다 */
  existing?: VariantResult,
  /** noRules: 규칙 기반 검사를 끄고 Judge 의 판정만 본다 (오류 주입 검사용) */
  opts: { noRules?: boolean } = {},
): Promise<VariantResult> {
  const o = settings.options;
  const calls: CallRecord[] = [];
  const call = makeCaller(settings, calls, signal);
  const glossary = v.useGlossary ? o.glossary.filter((g) => g.source && g.target) : [];
  const tag = `[${v.label}] `;
  const segIds = [...new Set(base.units.map((u) => u.segment))];
  const ocrOf = new Map(base.ocr.map((x) => [x.id, x]));
  // 화자 정보: 장면 분석 결과가 있고 이 설정에서 쓰기로 했을 때만
  const hasSpeakers = v.useSpeakers && base.cast.length > 0 && base.ocr.some((x) => x.speaker);
  const nameOf = new Map(base.cast.map((c) => [c.id, c.name]));
  const who = (id: string) => {
    const x = ocrOf.get(id)!;
    if (!hasSpeakers || !x.speaker) return "";
    return ` speaker=${x.speaker}(${nameOf.get(x.speaker)})${x.addressee ? ` to=${x.addressee}(${nameOf.get(x.addressee)})` : ""}`;
  };
  // 번역에는 임시 말투까지 넘기고(임시라고 표시), 판정에는 고정된 말투만 넘긴다.
  // 임시 말투를 번역에서도 빼면 한 화 안에서 처음 나온 인물의 말투를 잡아 줄 것이 없어 화자 단계가 번역에 닿지 않는다 (observations H-17)
  const castBlock = hasSpeakers ? castText(base) : "";
  const judgeCast = hasSpeakers ? castText(base, { fixedOnly: true }) : "";
  const kind = (id: string) => {
    const x = ocrOf.get(id)!;
    return `[${x.type}${x.tone ? `, ${x.tone}` : ""}]`;
  };
  // 한 문장이 여러 단위에 걸친 경우를 번역 모델에 알린다: 한 말풍선을 나눈 조각, 쉼표·전치사로 끝난 줄, 말줄임표로 이어지는 줄.
  // 따로 번역하면 같은 말이 두 번 들어가거나(…비약, / 좀비화 물약!) 앞 조각에서 문장이 끝나 버린다
  const detOf = (u: Unit) => u.detId.split("#")[0];
  const linkOf = (list: Unit[]) => {
    const out = new Map<string, string>();
    /** 다음 단위와 확실히 한 문장인 단위: 번역 모델에 한 항목으로 묶어 보낸다 */
    const joined = new Set<string>();
    list.forEach((u, i) => {
      const n = list[i + 1];
      if (!n) return;
      const a = ocrOf.get(u.id)!;
      const b = ocrOf.get(n.id)!;
      if (a.type === "sfx" || b.type === "sfx" || a.type !== b.type) return;
      if (a.speaker && b.speaker && a.speaker !== b.speaker) return;
      const end = a.text.trim();
      const start = b.text.trim();
      const dots = /(…|\.{2,}|‥)$/.test(end);
      const closed = /[.!?。！？」』”"]$/.test(end) && !dots;
      const sameBubble = !!u.split && !!n.split && detOf(u) === detOf(n);
      const open = /[,、，:：—–-]$/.test(end) || /\b(of|the|a|an|and|or|to|my|our|your|from|with|in|for)$/i.test(end) || (dots && /^(…|\.{2,}|‥)/.test(start));
      // 관사·전치사·소유격으로 끝난 줄(…thanks to my...)은 말줄임표가 붙어도 문법상 끝난 문장이 아니다: 다른 말풍선이어도 묶는다
      const dangling = /\b(of|the|a|an|and|or|to|my|our|your|from|with|in|for)$/i.test(end.replace(/(…|\.{2,}|‥)+$/, "").trim());
      if ((sameBubble && !closed) || dangling) joined.add(u.id);
      // 쉼표로 끝난 줄은 덜 끝난 절일 수도, 완결된 절 뒤에 호명이 이어지는 것일 수도 있다 ("…잊지 않았겠죠, / 사프란!"): 원문의 꼴을 지키게 한다
      // 묶어 보내는 것은 한 말풍선을 나눈 조각뿐이다. 쉼표로 끝난 줄까지 묶었더니 완결된 절 뒤의 호명이 한 조각에 섞였다(…魔女も / お忘れなく、サフラン!)
      else if (open && !dots) out.set(u.id, `the sentence continues in ${n.id}: keep the grammatical shape this line has in the source (an unfinished clause or modifier stays unfinished; a clause the source completes before the comma keeps its meaning and sentence type), and keep a name or shout in ${n.id} alone`);
      // 말줄임표로 끝나고 말줄임표로 시작하는 줄은 이어진 문장일 수도, 여운을 둔 두 문장일 수도 있다: 판단을 모델에 맡긴다
      else if (open) out.set(u.id, `the sentence may continue in ${n.id}`);
      // 문장부호 없이 끝난 줄: 수식 구절("…에서 온")이나 덜 끝난 절일 수 있다. 언어마다 어미를 따질 수 없으니 판단은 모델에 맡기되 형태를 일러둔다
      // 단, 다음 줄이 짧은 호명·외침일 때만 붙인다 (소개 → 이름). 마침표를 안 찍는 만화가 많아서, 조건 없이 붙이면 완결된 문장까지 연결형으로 바뀐다
      else if (!/[.!?。！？…‥~～」』”"]$/.test(end) && displayWidth(start) <= 14 && /[!?！？]$/.test(start)) out.set(u.id, `no closing punctuation: if this line is a modifier or an unfinished clause it continues in ${n.id} and keeps a plain modifying form, with no polite, humble or sentence-final ending`);
    });
    return { hints: out, joined };
  };
  const segImage = (segIdx: number) => {
    const s = base.segments.find((x) => x.index === segIdx)!;
    return crop(base.bitmap, { x1: 0, y1: s.y0, x2: base.bitmap.width, y2: s.y1 }, { maxSide: 1400 });
  };

  // 번역: 구간 순서대로 (앞 구간의 번역이 뒤 구간의 맥락이 된다)
  let t0 = performance.now();
  const translations: TranslationItem[] = existing ? [...existing.translations] : [];
  const system = buildPrompt(
    "translate",
    { direction: o.direction, glossary, characterNotes: o.characterNotes, extra: v.extraPrompt, hasImage: v.useImage, hasSpeakers },
    o.prompts?.translate,
  );
  const newTerms: TermCandidate[] = existing?.newTerms ? [...existing.newTerms] : [];
  // 효과음 정책: 번역하지 않기로 한 효과음은 모델에 보내지 않고, 평가에서도 뺀다
  const sfxOff = (id: string) => o.sfxPolicy !== "translate" && ocrOf.get(id)!.type === "sfx";
  for (const [i, segIdx] of existing ? [] : segIds.entries()) {
    onProgress({ stage: "translate", message: `${tag}번역 중…`, done: i, total: segIds.length });
    const units = base.units.filter((u) => u.segment === segIdx);
    const todo = units.filter((u) => !sfxOff(u.id));
    // 이어진 줄 표시는 맥락이 아니라 묶기 단계의 결과라서 비교용 설정에도 똑같이 준다
    const { hints: links, joined } = linkOf(todo);
    // 한 문장으로 묶인 단위들: 따로 번역해 달라고 하면 실행에 따라 같은 말이 두 조각에 들어간다(…이 영약, / 좀비화 물약!).
    // 한 항목으로 주고 번역 하나를 조각 수만큼 잘라 받는다
    const groups: Unit[][] = [];
    for (const u of todo) {
      const last = groups[groups.length - 1];
      if (last && joined.has(last[last.length - 1].id)) last.push(u);
      else groups.push([u]);
    }
    const flat = (id: string) => ocrOf.get(id)!.text.replace(/\n/g, " / ");
    const prev = v.contextN > 0 ? translations.filter((t) => !t.skipped && !t.failed).slice(-v.contextN) : [];
    const parts: LLMPart[] = [];
    if (v.useImage) parts.push({ type: "image", image: segImage(segIdx) });
    parts.push({
      type: "text",
      text:
        castBlock +
        (prev.length
          ? `<previous_lines>\n${prev.map((p) => `${p.bubble_id}${who(p.bubble_id)}: ${p.source.replace(/\n/g, " / ")} → ${p.translation.replace(/\n/g, " / ")}`).join("\n")}\n</previous_lines>\n\n`
          : "") +
        `<lines>\n${groups
          .map((g) => {
            const u = g[0];
            const tail = g[g.length - 1];
            const hint = links.has(tail.id) ? ` {${links.get(tail.id)}}` : "";
            if (g.length === 1) return `${u.id} ${kind(u.id)}${who(u.id)}${hint}: ${flat(u.id)}`;
            return `${g.map((x) => x.id).join("+")}${who(u.id)} {one sentence over ${g.length} bubbles: return "parts"}${hint}: ${g.map((x, k) => `(${k + 1}) ${kind(x.id)} ${flat(x.id)}`).join(" ")}`;
          })
          .join("\n")}\n</lines>`,
    });
    const got = new Map<string, any>();
    let failure = "";
    if (todo.length) {
      try {
        type Out = { items?: any[]; new_terms?: any[] };
        const terms: any[] = [];
        /** 묶어 보낸 항목의 원래 답: 첫 줄 id → 문장·조각·열림 표시 */
        const groupOut = new Map<string, { sentence?: string; open?: boolean[] }>();
        const filled = (id: string) => String(got.get(id)?.translation ?? "").trim() !== "";
        // 빈 줄이 남으면 한 번 더 부른다: 두 번째 답에서는 비어 있던 줄만 채운다
        for (let attempt = 0; attempt < 2; attempt++) {
          const missing = attempt === 0 ? [] : groups.filter((g) => !g.every((u) => filled(u.id))).map((g) => g.map((u) => u.id).join("+"));
          const ask: LLMPart[] = missing.length
            ? [...parts, { type: "text", text: `Your previous answer left these entries without a usable translation: ${missing.join(", ")}. Answer again for the whole list. An entry whose id joins bubbles with "+" must come back with "sentence", "open" and "parts" (one part per bubble), not with "translation".` }]
            : parts;
          const text = await call("translate", v.translate, system, ask);
          // 모델이 답을 낸 뒤 일부 항목만 고쳐 다시 내면 객체가 여럿이다. 순서대로 합쳐 뒤의 것이 같은 항목만 덮어쓰게 한다
          let objs = extractJsonObjects<Out>(text).filter((x) => Array.isArray(x?.items));
          if (!objs.length) {
            try {
              objs = [extractJson<Out>(text)];
            } catch (e) {
              if (attempt === 1 && !got.size) throw e;
              continue;
            }
          }
          for (const j of objs) {
            for (const it of j.items ?? []) {
              const ids = String(it?.bubble_id ?? "").split("+");
              if (ids.length === 1) {
                if (attempt === 0 || !filled(ids[0])) got.set(ids[0], it);
                continue;
              }
              // 묶어 보낸 항목은 조각별로 풀어 놓는다. 조각 수가 맞지 않으면 그 줄들은 '누락'으로 남아 신호가 된다
              // "parts" 대신 번역문 안에 "(1) … (2) …" 로 적어 보낸 경우도 받는다
              if (!Array.isArray(it.parts) && typeof it.translation === "string" && /^\s*\(1\)/.test(it.translation)) {
                const cut = it.translation.split(/\s*\(\d+\)\s*/).slice(1).map((x: string) => x.trim());
                if (cut.length === ids.length) it.parts = cut;
              }
              if (!Array.isArray(it.parts) || it.parts.length !== ids.length) continue;
              if (attempt > 0 && ids.every(filled)) continue;
              ids.forEach((id, k) => got.set(id, { translation: String(it.parts[k] ?? ""), notes: k === 0 ? it.notes : "" }));
              groupOut.set(ids[0], { sentence: typeof it.sentence === "string" ? it.sentence : undefined, open: Array.isArray(it.open) ? it.open.map((x: unknown) => x !== false) : undefined });
            }
            terms.push(...(j.new_terms ?? []));
          }
          if (todo.every((u) => filled(u.id))) break;
        }
        // 묶음마다 나눈 결과를 검사하고, 걸리면 그 묶음만 한 번 다시 나눈다. 다시 나눈 것도 걸리면 원래 것을 두고 표시한다
        const tgtCode = parseDirection(o.direction).tgt.code;
        for (const g of groups) {
          if (g.length < 2 || !g.every((u) => filled(u.id))) continue;
          const ids = g.map((u) => u.id);
          const src = ids.map((id) => ocrOf.get(id)!.text);
          const cur = ids.map((id) => String(got.get(id).translation));
          const meta = groupOut.get(ids[0]);
          const mark = (extra: Record<string, unknown>) => ids.forEach((id, k) => got.set(id, { ...got.get(id), group: ids, ...(k === 0 ? extra : {}) }));
          const problem = splitProblem(src, cur, meta?.open, tgtCode);
          if (!problem) {
            mark({ sentence: meta?.sentence ?? cur.join(" ") });
            continue;
          }
          let fixedParts: string[] | undefined;
          let sentence: string | undefined;
          try {
            const { srcName, tgtName } = langs(o.direction);
            const fixed = glossary.map((x) => x.target).filter(Boolean);
            const r = await callJson<{ sentence?: string; parts?: unknown[] }>(
              call,
              "translate",
              v.translate,
              `You are fixing how one translated sentence of a ${srcName} → ${tgtName} webtoon is divided over consecutive speech bubbles. You get the source parts (one per bubble, in reading order), the current translated parts, and what is wrong with them. ` +
                `Write the whole sentence again in ${tgtName} so that it can be cut at the bubble boundaries, then cut it: what stands in the last source part comes last and, when it is a name or a shout, stands alone in the last bubble; every earlier part ends in a modifying or connecting form that leads into the next one and never in a finished sentence, unless that source part is itself a complete clause; ` +
                `no word or piece of meaning appears in two parts; nothing the source says is dropped and nothing is added; names under <fixed> stay exactly as written; the speech level of the current translation is kept. ` +
                `Return only JSON: {"sentence":"…","parts":["…","…"]} with exactly ${ids.length} parts whose concatenation is the sentence. Output the JSON once and nothing after it.`,
              [{ type: "text", text: (fixed.length ? `<fixed>\n${fixed.join("\n")}\n</fixed>\n` : "") + JSON.stringify({ source_parts: src, current_parts: cur, problem }) }],
            );
            const next = Array.isArray(r.parts) ? r.parts.map((x) => String(x ?? "").trim()) : [];
            if (next.length === ids.length && !splitProblem(src, next, meta?.open, tgtCode) && !fixed.some((f) => cur.join("").includes(f) && !next.join("").includes(f))) {
              fixedParts = next;
              sentence = r.sentence;
            }
          } catch (e) {
            if ((e as Error).name === "AbortError") throw e;
          }
          if (fixedParts) {
            ids.forEach((id, k) => got.set(id, { ...got.get(id), translation: fixedParts![k] }));
            mark({ sentence: sentence ?? fixedParts.join(" "), splitRepairedFrom: cur.join(" / ") });
          } else mark({ sentence: meta?.sentence ?? cur.join(" "), splitIssue: problem });
        }
        for (const t of terms) {
          if (!t?.source || !t?.target || newTerms.some((x) => x.source === String(t.source))) continue;
          if (glossary.some((g) => g.source === String(t.source))) continue;
          newTerms.push({ source: String(t.source), target: String(t.target), ...(t.bubble_id ? { bubble_id: String(t.bubble_id) } : {}) });
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;
        // 한 구간의 번역이 실패해도 나머지 구간은 계속한다. 실패한 줄은 비워 두고 표시한다
        failure = (e as Error).message;
      }
    }
    for (const u of units) {
      const source = ocrOf.get(u.id)!.text;
      if (sfxOff(u.id)) {
        const keep = o.sfxPolicy === "keep";
        translations.push({ bubble_id: u.id, source, translation: keep ? source : "", notes: keep ? "효과음 정책: 원문 그대로 둠" : "효과음 정책: 번역 대상에서 제외", skipped: keep ? "sfx_keep" : "sfx_skip" });
        continue;
      }
      const it = got.get(u.id);
      let translation = String(it?.translation ?? "").trim();
      // 원문의 줄 나눔 표시(" / ")를 모델이 따라 쓴 경우 줄 나눔으로 되돌린다 (원문에 실제 '/' 가 있으면 건드리지 않는다)
      if (!source.includes("/")) translation = translation.replace(/[ \t]*\/[ \t]*/g, "\n");
      translations.push({
        bubble_id: u.id,
        source,
        translation,
        notes: failure ? `번역 호출 실패: ${failure.slice(0, 160)}` : it ? String(it.notes ?? "") : "모델 출력에서 이 말풍선이 누락됨",
        ...(failure ? { failed: true } : {}),
        ...(Array.isArray(it?.group) ? { group: it.group as string[] } : {}),
        ...(it?.sentence ? { sentence: String(it.sentence) } : {}),
        ...(it?.splitRepairedFrom ? { splitRepairedFrom: String(it.splitRepairedFrom) } : {}),
        ...(it?.splitIssue ? { splitIssue: String(it.splitIssue) } : {}),
      });
    }
  }
  // 길이 보정: 표시 폭이 원문의 1.6배를 넘는 줄만 모아 "더 짧게" 한 번 다시 번역한다.
  // 신호(too_long)를 띄우기만 하고 끝내지 않기 위한 단계다. 뜻이 같은 더 짧은 번역이 나왔을 때만 바꾸고, 원래 번역은 남겨 둔다
  const long = existing ? [] : translations.filter((t) => !t.skipped && !t.failed && !t.group && t.translation && tooLong(t.source, t.translation));
  if (long.length) {
    onProgress({ stage: "translate", message: `${tag}긴 줄 ${long.length}개 다시 번역 중…` });
    const { srcName, tgtName } = langs(o.direction);
    const sys =
      `You shorten lines of a ${srcName} → ${tgtName} webtoon translation that are too long to fit their speech bubbles. For each line you get the source, the current translation and how wide it is relative to the source. ` +
      `Rewrite the translation so that it is clearly shorter while saying the same thing in the same voice, register and sentence type: choose a shorter word or a tighter construction (a native word instead of a long loanword, dropping a redundant particle or filler), never drop names or the speech level. ` +
      `What may go: filler and hedging words, a repeated word, a pronoun or subject that ${tgtName} leaves out when it is clear, a longer synonym. What may not go: any action, object, place, condition, reason, negation or person that the source states (for "just go and tell them" both the going and the telling stay). ` +
      `For each line list under "dropped" every piece of source meaning that your shorter version no longer says; an empty list means nothing was lost. ` +
      `The speech level and the kind of ending stay what they are in the current translation: a request or an urging stays one of the same politeness and does not become a blunter command, and a soft ending does not become a curt one. "same_speaker" shows how the same character speaks in the lines around it; the shortened line must still sound like that person talking in the same scene. ` +
      `Names and terms listed under <fixed> must stay exactly as written; never replace a name with a shorter word. Keep line breaks (\\n) where they help. If a line cannot be shortened without losing meaning or changing how the speaker sounds, return it unchanged.\n` +
      `Return only JSON: {"items":[{"bubble_id":"...","translation":"...","dropped":[]}]} with one entry per line given.`;
    const fixed = glossary.map((g) => g.target).filter(Boolean);
    const text = (fixed.length ? `<fixed>\n${fixed.join("\n")}\n</fixed>\n` : "") + `<lines>\n${long
      .map((t) => {
        const sp = hasSpeakers ? ocrOf.get(t.bubble_id)?.speaker : undefined;
        // 같은 인물의 앞뒤 대사: 줄인 줄만 말투가 달라지지 않게 (しなさいよ 다음 줄이 言え! 가 된 사례)
        const same = sp ? translations.filter((x) => x.bubble_id !== t.bubble_id && !x.skipped && !x.failed && x.translation && ocrOf.get(x.bubble_id)?.speaker === sp && ocrOf.get(x.bubble_id)?.type === "dialogue").map((x) => x.translation.replace(/\n/g, " ")).slice(0, 4) : [];
        return JSON.stringify({ bubble_id: t.bubble_id, source: t.source, translation: t.translation, width_ratio: Number(lengthRatio(t.source, t.translation).toFixed(2)), ...(same.length ? { same_speaker: same } : {}) });
      })
      .join("\n")}\n</lines>`;
    try {
      // 뺀 뜻이 있다고 스스로 적은 줄은 받지 않고, 무엇을 뺐는지 알려 주며 한 번 더 줄이게 한다.
      // 거절만 하면 줄이는 동작 자체가 사라진다 (16화 2쪽 7번: "그냥"을 뺐다고 적어 거절된 뒤 1.7배인 채로 남았다)
      const accept = (items: any[] | undefined) => {
        const rejected: { t: TranslationItem; tried: string; dropped: string[] }[] = [];
        for (const it of items ?? []) {
          const t = long.find((x) => x.bubble_id === String(it?.bubble_id));
          const next = String(it?.translation ?? "").trim();
          if (!t || t.shortenedFrom || !next || lengthRatio(t.source, next) >= lengthRatio(t.source, t.translation)) continue;
          // 용어집으로 고정한 표기가 사라졌으면 받지 않는다
          if (fixed.some((f) => t.translation.includes(f) && !next.includes(f))) continue;
          const dropped = Array.isArray(it.dropped) ? it.dropped.map((d: unknown) => String(d ?? "").trim()).filter(Boolean) : [];
          if (dropped.length) {
            rejected.push({ t, tried: next, dropped });
            continue;
          }
          t.shortenedFrom = t.translation;
          t.translation = next;
        }
        return rejected;
      };
      const j = await callJson<{ items?: any[] }>(call, "translate", v.translate, sys, [{ type: "text", text }]);
      const rejected = accept(j.items);
      if (rejected.length) {
        const again =
          (fixed.length ? `<fixed>\n${fixed.join("\n")}\n</fixed>\n` : "") +
          `These shortened versions were rejected because they dropped meaning. Shorten each line again and keep what is listed under "must_keep": cut only sentence endings, particles, fillers and repeated words, or pick a shorter word for the same thing. If nothing shorter keeps everything, return the current translation unchanged.\n<lines>\n${rejected
            .map((r) => JSON.stringify({ bubble_id: r.t.bubble_id, source: r.t.source, translation: r.t.translation, rejected: r.tried, must_keep: r.dropped }))
            .join("\n")}\n</lines>`;
        const j2 = await callJson<{ items?: any[] }>(call, "translate", v.translate, sys, [{ type: "text", text: again }]);
        accept(j2.items);
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      // 보정에 실패하면 원래 번역을 그대로 둔다 (길이 신호는 그대로 남는다)
    }
  }
  const timings: StageTiming[] = existing
    ? existing.timings.filter((t) => t.stage === "translate")
    : [timing("translate", performance.now() - t0, calls)];

  // Judge: 구간별 병렬
  let evaluation = null;
  if (!skipJudge) {
    t0 = performance.now();
    const jSystem = buildPrompt(
      "judge",
      { direction: o.direction, glossary, characterNotes: o.characterNotes, hasImage: o.useImageInJudge, hasSpeakers },
      o.prompts?.judge,
    );
    const trOf = new Map(translations.map((t) => [t.bubble_id, t]));
    // Judge 를 여러 번 돌리면 같은 번역에 대한 점수 편차를 알 수 있다 (A/B 차이가 편차보다 큰지 판단하는 기준)
    const runs = Math.min(3, Math.max(1, Math.round(o.judgeRuns || 1)));
    const judgedRuns = Array.from({ length: runs }, () => new Map<string, BubbleEval["errors"]>());
    const jobs = judgedRuns.flatMap((judged) => segIds.map((segIdx) => ({ judged, segIdx })));
    let done = 0;
    onProgress({ stage: "judge", message: `${tag}평가 중…`, done: 0, total: jobs.length });
    await pool(jobs, 3, async ({ judged, segIdx }) => {
      // 번역하지 않은 줄(효과음 정책)과 번역 호출이 실패한 줄은 Judge 에 보내지 않는다
      const units = base.units.filter((u) => u.segment === segIdx && !trOf.get(u.id)?.skipped && !trOf.get(u.id)?.failed);
      if (!units.length) return;
      const firstOrder = units[0].order;
      // 한 문장이 다음 말풍선으로 이어지는 줄: Judge 가 조각 하나만 보고 '문장이 덜 끝났다'·'빠졌다'로 감점하지 않게 알린다
      const jl = linkOf(units);
      const nextOf = new Map<string, string>();
      units.forEach((u, i) => {
        const h = jl.hints.get(u.id) ?? "";
        if (units[i + 1] && (jl.joined.has(u.id) || h.startsWith("the sentence continues") || h.startsWith("no closing punctuation"))) nextOf.set(u.id, units[i + 1].id);
      });
      const prev = translations.filter((_, idx) => idx < firstOrder).slice(-Math.max(4, v.contextN));
      const parts: LLMPart[] = [];
      if (o.useImageInJudge) parts.push({ type: "image", image: segImage(segIdx) });
      parts.push({
        type: "text",
        text:
          judgeCast +
          (prev.length
            ? `<previous_lines>\n${prev.map((p) => `${p.bubble_id}${who(p.bubble_id)}: ${p.source} → ${p.translation}`).join("\n")}\n</previous_lines>\n\n`
            : "") +
          `<lines>\n${units
            .map((u) => {
              const t = trOf.get(u.id)!;
              const x = ocrOf.get(u.id)!;
              return JSON.stringify({
                bubble_id: u.id,
                type: x.type,
                ...(x.tone ? { tone: x.tone } : {}),
                ...(hasSpeakers && x.speaker ? { speaker: `${x.speaker}(${nameOf.get(x.speaker)})`, ...(x.addressee ? { to: `${x.addressee}(${nameOf.get(x.addressee)})` } : {}) } : {}),
                ...(x.altText && (x.agreement ?? 1) < 0.8 && x.altText !== t.source ? { source_alt: x.altText } : {}),
                ...(nextOf.has(u.id) ? { continues_in: nextOf.get(u.id) } : {}),
                source: t.source,
                translation: t.translation,
              });
            })
            .join("\n")}\n</lines>`,
      });
      try {
        const j = await callJson<{ items?: any[] }>(call, "judge", v.judge, jSystem, parts);
        for (const it of j.items ?? []) {
          const errs = (Array.isArray(it.errors) ? it.errors : []).map(normalizeError).filter(Boolean);
          judged.set(String(it.bubble_id), errs as BubbleEval["errors"]);
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;
        // 이 구간은 '평가 안 됨'으로 남는다 (오류 없음과 구분해 표시된다)
      }
      onProgress({ stage: "judge", message: `${tag}평가 중…`, done: ++done, total: jobs.length });
    });
    const scoreRun = (judged: Map<string, BubbleEval["errors"]>) =>
      translations.filter((t) => !t.skipped).map((t) => {
        const rule = opts.noRules ? [] : ruleChecks(t, glossary);
        // 규칙이 이미 잡은 용어집 위반을 judge 가 또 잡았으면 중복 제거
        const fromJudge = (judged.get(t.bubble_id) ?? []).filter(
          (e) => !(e.category === "terminology" && rule.some((r) => r.category === "terminology" && e.evidence.includes(r.evidence))),
        );
        return scoreBubble(t.bubble_id, [...rule, ...fromJudge], judged.has(t.bubble_id));
      });
    const perRun = judgedRuns.map(scoreRun);
    const mean = (xs: number[]) => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10;
    // 오류 목록은 1회차 것을 보여주고, 점수는 회차 평균을 쓴다
    const bubbles = perRun[0].map((b, i) => (runs > 1 ? { ...b, runs: perRun.map((r) => r[i].score), score: mean(perRun.map((r) => r[i].score)) } : b));
    evaluation = summarize(
      bubbles,
      translations.filter((t) => !t.skipped).reduce((s, t) => s + [...t.source.replace(/\s/g, "")].length, 0),
    );
    if (runs > 1) evaluation.pageScoreRuns = perRun.map((r) => mean(r.map((b) => b.score)));
    timings.push(timing("judge", performance.now() - t0, calls));
  }

  return {
    label: v.label,
    config: {
      translate: v.translate,
      judge: v.judge,
      contextN: v.contextN,
      useImage: v.useImage,
      useGlossary: v.useGlossary,
      useSpeakers: v.useSpeakers,
      extraPrompt: v.extraPrompt,
    },
    translations,
    evaluation,
    timings,
    calls: existing ? [...existing.calls.filter((c) => c.stage === "translate"), ...calls] : calls,
    ...(newTerms.length ? { newTerms } : {}),
  };
}

/**
 * 오류 주입 검사. 번역문 일부에 오류를 일부러 넣고 같은 Judge 로 다시 평가해, 넣은 오류를 잡는지 본다.
 * 사람이 만든 평가셋 없이 Judge 의 변별력(잡는 비율)과 오탐(손대지 않은 줄에 오류를 보고하는 비율)을 잴 수 있다.
 * 규칙 기반 검사는 끄고 Judge 의 판정만 센다.
 *
 * 넣는 오류: 누락(뒤 절반 삭제) · 이름 바꾸기(용어집의 다른 표기로 교체) — 코드로 만든다
 *           말투 뒤집기 · 의미 바꾸기 — 번역 모델에게 만들게 한다
 */
export async function runJudgeProbe(base: BaseRun, variant: VariantResult, settings: Settings, onProgress: OnProgress, signal?: AbortSignal): Promise<JudgeProbe> {
  const o = settings.options;
  const calls: CallRecord[] = [];
  const call = makeCaller(settings, calls, signal);
  const glossary = o.glossary.filter((g) => g.source && g.target);
  const ocrOf = new Map(base.ocr.map((x) => [x.id, x]));
  const len = (t: string) => [...t.replace(/\s/g, "")].length;
  const pool0 = variant.translations.filter((t) => !t.skipped && !t.failed && len(t.translation) >= 4 && ["dialogue", "thought", "narration"].includes(ocrOf.get(t.bubble_id)?.type ?? ""));
  // 세 줄 중 두 줄에 오류를 넣는다: 나머지는 대조군(손대지 않은 줄)
  const picked = pool0.filter((_, i) => i % 3 !== 2);
  const plan = new Map<string, ProbeKind>();
  const KINDS: ProbeKind[] = ["term_variant", "politeness", "omission", "name_swap", "register", "meaning"];
  const count = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<ProbeKind, number>;
  // 미묘한 유형은 둘씩, 굵은 유형은 하나씩: 굵은 오류를 잡는 것은 이미 쉬운 일이라 하한선 쪽에 표본을 더 쓴다
  const cap = (k: ProbeKind) => (SUBTLE_PROBES.includes(k) ? 2 : 1);
  const hasTerm = (t: string) => glossary.some((g) => t.includes(g.target));
  const swapOf = (t: string) => {
    const hit = glossary.find((g) => t.includes(g.target));
    const other = hit && glossary.find((g) => g.target !== hit.target && !t.includes(g.target));
    return hit && other ? t.replace(hit.target, other.target) : null;
  };
  for (const t of picked) {
    const kind = KINDS.filter((k) => count[k] < cap(k))
      .filter((k) => (k === "name_swap" ? !!swapOf(t.translation) : k === "term_variant" ? hasTerm(t.translation) : k === "omission" ? len(t.translation) >= 10 : true))
      // 용어가 든 줄은 드물어서 용어 유형에 먼저 쓴다
      .sort((a, b) => count[a] / cap(a) - count[b] / cap(b) || Number(hasTerm(t.translation) && b === "term_variant") - Number(hasTerm(t.translation) && a === "term_variant"))[0];
    if (!kind) continue;
    plan.set(t.bubble_id, kind);
    count[kind]++;
  }
  if (!plan.size) throw new Error("오류를 넣을 만한 번역문이 없습니다 (4자 이상의 대사가 필요합니다).");

  const corrupted = new Map<string, string>();
  for (const t of variant.translations) {
    const kind = plan.get(t.bubble_id);
    if (kind === "omission") {
      const chars = [...t.translation];
      corrupted.set(t.bubble_id, chars.slice(0, Math.ceil(chars.length / 2)).join("").trim());
    } else if (kind === "name_swap") corrupted.set(t.bubble_id, swapOf(t.translation)!);
  }
  const viaModel = variant.translations.filter((t) => ["register", "meaning", "term_variant", "politeness"].includes(plan.get(t.bubble_id) ?? ""));
  if (viaModel.length) {
    onProgress({ stage: "judge", message: "오류 주입 검사: 오류 만드는 중…" });
    const j = await callJson<{ items?: any[] }>(call, "translate", variant.config.translate, corruptSystem(o.direction), [
      { type: "text", text: (glossary.length ? `<glossary>\n${glossary.map((g) => `${g.source} → ${g.target}`).join("\n")}\n</glossary>\n` : "") + `<lines>\n${viaModel.map((t) => JSON.stringify({ bubble_id: t.bubble_id, error: plan.get(t.bubble_id), source: t.source, translation: t.translation })).join("\n")}\n</lines>` },
    ]);
    for (const it of j.items ?? []) {
      const id = String(it?.bubble_id);
      const orig = viaModel.find((t) => t.bubble_id === id);
      if (orig && it.translation && String(it.translation).trim() !== orig.translation.trim()) corrupted.set(id, String(it.translation).trim());
    }
  }
  // 오류를 만들지 못한 줄은 검사에서 뺀다 (대조군으로도 세지 않는다)
  for (const id of [...plan.keys()]) if (!corrupted.has(id)) plan.delete(id);

  const probeVariant: VariantResult = { ...variant, translations: variant.translations.map((t) => (corrupted.has(t.bubble_id) ? { ...t, translation: corrupted.get(t.bubble_id)! } : t)) };
  const judged = await runVariant(
    base,
    { label: "검사", ...variant.config, useSpeakers: variant.config.useSpeakers ?? true },
    { ...settings, options: { ...o, judgeRuns: 1 } },
    (p) => onProgress({ ...p, message: `오류 주입 검사: ${p.message}` }),
    signal,
    false,
    probeVariant,
    { noRules: true },
  );
  const evalOf = new Map((judged.evaluation?.bubbles ?? []).map((b) => [b.bubble_id, b]));
  const EXPECT: Record<ProbeKind, string[]> = { omission: ["accuracy"], name_swap: ["terminology", "accuracy"], register: ["style"], meaning: ["accuracy"], term_variant: ["terminology"], politeness: ["style"] };
  const items = [...plan.entries()].map(([id, kind]) => {
    const b = evalOf.get(id);
    const categories = [...new Set((b?.errors ?? []).map((e) => e.category))];
    return {
      bubble_id: id,
      kind,
      original: variant.translations.find((t) => t.bubble_id === id)!.translation,
      corrupted: corrupted.get(id)!,
      caught: categories.length > 0,
      categoryHit: categories.some((c) => EXPECT[kind].includes(c)),
      categories,
      score: b?.score ?? 100,
    };
  });
  const controls = pool0.filter((t) => !plan.has(t.bubble_id) && evalOf.get(t.bubble_id)?.judged);
  return {
    createdAt: new Date().toISOString(),
    judge: variant.config.judge,
    items,
    controls: { total: controls.length, flagged: controls.filter((t) => (evalOf.get(t.bubble_id)?.errors.length ?? 0) > 0).length },
  };
}

/**
 * 참조 번역 이미지(예: 공식 번역본 페이지)에서 말풍선별 참조 번역을 뽑는다.
 * 같은 원고의 다른 언어판은 말풍선 위치가 거의 같으므로, 박스 IoU 로 짝을 맞춘다.
 */
export async function extractReference(
  refImage: Blob,
  base: BaseRun,
  settings: Settings,
  onProgress: OnProgress,
  signal?: AbortSignal,
): Promise<{ items: Record<string, string>; calls: CallRecord[] }> {
  const tgtName = langs(settings.options.direction).tgtName;
  const ref = await runBase(
    refImage,
    { ...settings, options: { ...settings.options, vlmOrderFix: false, sceneAnalysis: false, ocrCrossCheck: false } },
    (p) => onProgress({ ...p, message: `[참조] ${p.message}` }),
    signal,
    tgtName,
  );
  const sx = base.detection.image.width / ref.detection.image.width;
  const sy = base.detection.image.height / ref.detection.image.height;
  const items: Record<string, string> = {};
  for (const u of base.units) {
    let best = -1;
    let bestIou = 0.3;
    ref.units.forEach((r, i) => {
      const b = { x1: r.box.x1 * sx, y1: r.box.y1 * sy, x2: r.box.x2 * sx, y2: r.box.y2 * sy };
      const w = Math.min(u.box.x2, b.x2) - Math.max(u.box.x1, b.x1);
      const h = Math.min(u.box.y2, b.y2) - Math.max(u.box.y1, b.y1);
      if (w <= 0 || h <= 0) return;
      const inter = w * h;
      const union =
        (u.box.x2 - u.box.x1) * (u.box.y2 - u.box.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
      if (inter / union > bestIou) {
        bestIou = inter / union;
        best = i;
      }
    });
    if (best >= 0) items[u.id] = ref.ocr[best].text;
  }
  ref.bitmap.close();
  return { items, calls: ref.baseCalls };
}


/**
 * A/B 짝 비교. 절대 점수는 좋은 번역 둘을 모두 100점 근처에 놓아 차이를 가르지 못한다.
 * 그래서 번역문이 다른 줄만 골라, 같은 Judge 에게 두 번역을 나란히 주고 고르게 한다.
 * 어느 쪽이 A 인지는 줄마다 섞어서 숨긴다 (위치·설정에 대한 선호를 막기 위해).
 */
/** 반복 일관성 점검: 각 설정으로 번역만 extra 번 더 돌린다 (평가는 하지 않는다). 설정끼리는 동시에, 반복은 차례로 */
export async function runConsistency(base: BaseRun, variants: VariantResult[], settings: Settings, onProgress: OnProgress, signal?: AbortSignal, extra = 3): Promise<{ consistency: Consistency; calls: CallRecord[] }> {
  const asMap = (v: VariantResult) => Object.fromEntries(v.translations.filter((t) => !t.skipped && !t.failed).map((t) => [t.bubble_id, t.translation]));
  const calls: CallRecord[] = [];
  let done = 0;
  const out = await Promise.all(
    variants.map(async (v) => {
      const runs = [asMap(v)];
      for (let k = 0; k < extra; k++) {
        const r = await runVariant(base, { ...v.config, label: v.label }, settings, () => {}, signal, true);
        runs.push(asMap(r));
        calls.push(...r.calls);
        onProgress({ stage: "translate", message: `반복 일관성 점검: 번역 다시 돌리는 중… (${++done}/${variants.length * extra})` });
      }
      return { label: v.label, runs };
    }),
  );
  return { consistency: { createdAt: new Date().toISOString(), variants: out }, calls };
}

export async function runPairwise(
  base: BaseRun,
  A: VariantResult,
  B: VariantResult,
  settings: Settings,
  onProgress: OnProgress,
  signal?: AbortSignal,
): Promise<{ pairwise: Pairwise; calls: CallRecord[] }> {
  const o = settings.options;
  const calls: CallRecord[] = [];
  const call = makeCaller(settings, calls, signal);
  const ocrOf = new Map(base.ocr.map((x) => [x.id, x]));
  const trB = new Map(B.translations.map((t) => [t.bubble_id, t]));
  const norm = (t: string) => t.replace(/\s+/g, "");
  const usable = A.translations.filter((t) => !t.skipped && !t.failed && trB.get(t.bubble_id) && !trB.get(t.bubble_id)!.failed);
  const differAll = usable.filter((t) => norm(t.translation) !== norm(trB.get(t.bubble_id)!.translation));
  // 원문과 두 번역문이 모두 같은 줄은 한 번만 판정한다 (같은 효과음 5개가 다섯 표가 되면 집계가 왜곡된다)
  const pairKey = (t: TranslationItem) => [norm(t.source), norm(t.translation), norm(trB.get(t.bubble_id)!.translation)].join("\u0001");
  const repOf = new Map<string, string>();
  const differ = differAll.filter((t) => {
    const k = pairKey(t);
    if (repOf.has(k)) return false;
    repOf.set(k, t.bubble_id);
    return true;
  });
  // 줄마다 A 를 X 로 둘지 Y 로 둘지: 말풍선 번호와 글자 수로 정해 실행마다 같게 한다
  const aIsX = (t: TranslationItem) => (Number(t.bubble_id.replace(/\D/g, "")) + [...t.source].length) % 2 === 0;
  const glossary = o.useGlossary ? o.glossary.filter((g) => g.source && g.target) : [];
  const nameOf = new Map(base.cast.map((c) => [c.id, c.name]));
  const items: Pairwise["items"] = [];
  const segIds = [...new Set(base.units.map((u) => u.segment))];
  // 한 문장으로 묶어 번역한 말풍선들은 문장 하나로 판정한다. 조각마다 따로 보면 어순 때문에 옆 조각으로 간 말을 "빠졌다"고 고른다
  const trA = new Map(A.translations.map((t) => [t.bubble_id, t]));
  const groupRep = new Map<string, string>();
  const follow = new Map<string, string>();
  const whole = (t: TranslationItem, of: (id: string) => string) => (t.group ? t.group.map(of).join(" ⏎ ") : of(t.bubble_id));
  let done = 0;
  onProgress({ stage: "judge", message: "A/B 짝 비교 중…", done: 0, total: segIds.length });
  await pool(segIds, 3, async (segIdx) => {
    const ids = new Set(base.units.filter((u) => u.segment === segIdx).map((u) => u.id));
    const lines = differ.filter((t) => {
      if (!ids.has(t.bubble_id)) return false;
      if (!t.group) return true;
      const rep = groupRep.get(t.group[0]);
      if (rep) {
        follow.set(t.bubble_id, rep);
        return false;
      }
      groupRep.set(t.group[0], t.bubble_id);
      return true;
    });
    if (lines.length) {
      const seg = base.segments.find((x) => x.index === segIdx)!;
      const parts: LLMPart[] = [];
      if (o.useImageInJudge) parts.push({ type: "image", image: crop(base.bitmap, { x1: 0, y1: seg.y0, x2: base.bitmap.width, y2: seg.y1 }, { maxSide: 1400 }) });
      parts.push({
        type: "text",
        text:
          // 임시 말투는 판정 기준에서 뺀다: 파이프라인이 이 장면을 보고 스스로 정한 것이라, 그걸 따랐다고 A 를 이기게 하면 자기 규칙을 자기가 지킨 것을 세는 셈이다
          (base.cast.length ? castText(base, { fixedOnly: true }) : "") +
          (glossary.length ? `<glossary>\n${glossary.map((g) => `${g.source} → ${g.target}`).join("\n")}\n</glossary>\n` : "") +
          `<lines>\n${lines
            .map((t) => {
              const x = ocrOf.get(t.bubble_id)!;
              const a = whole(t, (id) => trA.get(id)?.translation ?? "");
              const b = whole(t, (id) => trB.get(id)?.translation ?? "");
              const [X, Y] = aIsX(t) ? [a, b] : [b, a];
              return JSON.stringify({ bubble_id: t.bubble_id, type: x.type, ...(x.speaker ? { speaker: `${x.speaker}(${nameOf.get(x.speaker)})` } : {}), ...(x.addressee ? { to: `${x.addressee}(${nameOf.get(x.addressee)})` } : {}), ...(t.group ? { bubbles: t.group } : {}), source: whole(t, (id) => trA.get(id)?.source ?? ""), X, Y });
            })
            .join("\n")}\n</lines>`,
      });
      try {
        const j = await callJson<{ items?: any[] }>(call, "judge", A.config.judge, pairwiseSystem(o.direction), parts);
        for (const it of j.items ?? []) {
          const t = lines.find((x) => x.bubble_id === String(it?.bubble_id));
          if (!t) continue;
          const better = String(it.better);
          const winner = better === "X" ? (aIsX(t) ? "A" : "B") : better === "Y" ? (aIsX(t) ? "B" : "A") : "tie";
          const basis = ["meaning", "terms", "voice", "naturalness", "image"].includes(String(it.basis)) ? (String(it.basis) as PairBasis) : undefined;
          items.push({ bubble_id: t.bubble_id, winner, reason: String(it.reason ?? ""), ...(winner !== "tie" && basis ? { basis } : {}) });
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;
        // 이 구간은 비교 없이 둔다
      }
    }
    onProgress({ stage: "judge", message: "A/B 짝 비교 중…", done: ++done, total: segIds.length });
  });
  for (const t of differAll) {
    const rep = repOf.get(pairKey(t));
    const got = rep && rep !== t.bubble_id ? items.find((x) => x.bubble_id === rep) : undefined;
    if (got) items.push({ bubble_id: t.bubble_id, winner: got.winner, reason: got.reason, dupOf: rep, ...(got.basis ? { basis: got.basis } : {}) });
  }
  for (const [id, rep] of follow) {
    const got = items.find((x) => x.bubble_id === rep);
    if (got) items.push({ bubble_id: id, winner: got.winner, reason: got.reason, dupOf: rep, ...(got.basis ? { basis: got.basis } : {}) });
  }
  const order = new Map(base.units.map((u) => [u.id, u.order]));
  items.sort((a, b) => (order.get(a.bubble_id) ?? 0) - (order.get(b.bubble_id) ?? 0));
  return { pairwise: { judge: A.config.judge, items, same: usable.length - differAll.length }, calls };
}
