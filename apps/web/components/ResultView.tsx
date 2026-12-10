"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { annotationsMarkdown, diagnose, DIAG_STAGES, probeTooSmall, STAGE_KO as DIAG_KO } from "@/lib/diagnostics";
import { PROVIDER_LABEL } from "@/lib/providers";
import { CATEGORIES, CATEGORY_KO, chrF, diffChars, lengthRatio, SEVERITY_WEIGHT, type DiffPart } from "@/lib/scoring";
import type { Annotation, BubbleEval, DiagStage, RunResult, Severity, StageTiming, VariantResult, ProbeKind } from "@/lib/types";
import { LINE_TYPE_KO, SUBTLE_PROBES } from "@/lib/types";
import { castLabel } from "@/lib/registry";
import { parseDirection } from "@/lib/languages";
import { countVoiceForms, voiceFormsSupported, type VoiceCount } from "@/lib/voiceForms";
import { voicePattern } from "@/lib/pipeline";
import LetterLayer from "./LetterLayer";

// 결과가 뜨기 전에 페이지가 주소의 매개변수를 정리하므로, 모듈을 읽는 시점에 미리 읽어 둔다
const INITIAL_LETTER = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("letter") : null;

export type Tab = "diag" | "detect" | "ocr" | "cast" | "translate" | "judge" | "compare" | "trace" | "cost";
export type Edits = Record<string, { text?: string; speaker?: string | null }>;
const PAIRING_KO = { paired: "외곽+텍스트", bubble_only: "외곽만", text_only: "텍스트만", free: "말풍선 밖" } as const;

/** 검출 박스 영역만 잘라 보여준다 = OCR 에 실제로 들어간 입력 */
function Crop({ src, box, W }: { src: string; box: { x1: number; y1: number; x2: number; y2: number }; W: number }) {
  const bw = box.x2 - box.x1;
  const bh = box.y2 - box.y1;
  const scale = Math.min(240 / bw, 150 / bh, 2);
  return (
    <div className="crop" style={{ width: bw * scale, height: bh * scale }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="OCR 입력 crop" style={{ width: W * scale, marginLeft: -box.x1 * scale, marginTop: -box.y1 * scale }} />
    </div>
  );
}
const BASIS_KO = { tail: "말풍선 꼬리", position: "위치", content: "대사 내용", offscreen: "화면 밖" } as const;
const PROBE_KO: Record<ProbeKind, string> = { omission: "누락 (뒤 절반 삭제)", name_swap: "이름 바꾸기", register: "말투 뒤집기", meaning: "의미 바꾸기", term_variant: "용어집과 다른 표기 (미묘)", politeness: "존대 수준 한 단계 (미묘)" };
const SEV_KO: Record<Severity, string> = { minor: "minor", major: "major", critical: "critical" };
const STAGE_KO: Record<StageTiming["stage"], string> = {
  detect: "검출",
  ocr: "OCR",
  order: "읽는 순서",
  scene: "인물 찾기 · 화자 지정",
  voice: "말투 고정",
  verify: "OCR 교차 확인",
  translate: "번역",
  judge: "평가",
};

const scoreClass = (s: number | undefined) => (s == null ? "" : s >= 90 ? "good" : s >= 50 ? "mid" : "bad");
const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);
const fmtUsd = (c: number | null) => (c == null ? "—" : c === 0 ? "$0" : `$${c.toFixed(c < 0.01 ? 4 : 3)}`);

function Diff({ parts }: { parts: DiffPart[] }) {
  return (
    <>
      {parts.map((p, i) => (p.changed ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </>
  );
}

function Errors({ ev }: { ev?: BubbleEval }) {
  if (!ev) return <span className="muted">평가 없음</span>;
  if (!ev.errors.length) return <span className="ok">오류 없음</span>;
  return (
    <ul className="errors">
      {ev.errors.map((e, i) => (
        <li key={i}>
          <span className={`sev ${e.severity}`}>{SEV_KO[e.severity]}</span>
          <span className="cat">
            {CATEGORY_KO[e.category]}
            {e.subtype ? `/${e.subtype}` : ""}
          </span>
          {e.origin === "rule" && <span className="tag">규칙</span>}
          {e.evidence && <q>{e.evidence}</q>}
          <div>{e.explanation}</div>
        </li>
      ))}
    </ul>
  );
}

function ScoreCard({ v, refItems }: { v: VariantResult; refItems?: Record<string, string> }) {
  const e = v.evaluation;
  const chrf = useMemo(() => {
    if (!refItems) return null;
    const pairs = v.translations.filter((t) => refItems[t.bubble_id]);
    if (!pairs.length) return null;
    return {
      n: pairs.length,
      score: Math.round((pairs.reduce((s, t) => s + chrF(t.translation, refItems[t.bubble_id]), 0) / pairs.length) * 10) / 10,
    };
  }, [v, refItems]);
  return (
    <div className="card">
      <div className="card-head">
        <strong>설정 {v.label}</strong>
        <span className="muted mono">
          {PROVIDER_LABEL[v.config.translate.provider]} · {v.config.translate.model}
        </span>
      </div>
      <div className="muted small">
        맥락 {v.config.contextN}개 · 이미지 {v.config.useImage ? "사용" : "미사용"} · 용어집 {v.config.useGlossary ? "사용" : "미사용"} · 화자{" "}
        {v.config.useSpeakers === false ? "미사용" : "사용"}
        {v.config.extraPrompt ? " · 추가 지시 있음" : ""} · Judge: {v.config.judge.model}
      </div>
      {e ? (
        <>
          <div className="stats">
            <div>
              <div className={`big ${scoreClass(e.pageScore)}`}>{e.pageScore}</div>
              <div className="muted small">
                컷 전체 점수 (말풍선 평균)
                {e.pageScoreRuns && ` · Judge ${e.pageScoreRuns.length}회: ${e.pageScoreRuns.join(" / ")}`}
              </div>
            </div>
            <div>
              <div className="big">{e.penaltyPer100Chars}</div>
              <div className="muted small">원문 100자당 감점</div>
            </div>
            {chrf && (
              <div>
                <div className="big">{chrf.score}</div>
                <div className="muted small">chrF vs 공식 번역 ({chrf.n}개)</div>
              </div>
            )}
          </div>
          <table className="mini">
            <tbody>
              <tr>
                <th>유형</th>
                {CATEGORIES.map((c) => (
                  <th key={c}>{CATEGORY_KO[c]}</th>
                ))}
              </tr>
              <tr>
                <td>개수</td>
                {CATEGORIES.map((c) => (
                  <td key={c} className={e.byCategory[c] ? "" : "muted"}>
                    {e.byCategory[c]}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
          <div className="row small">
            {(Object.keys(SEVERITY_WEIGHT) as Severity[]).map((s) => (
              <span key={s}>
                <span className={`sev ${s}`}>{s}</span> {e.bySeverity[s]}개 × {SEVERITY_WEIGHT[s]}점
              </span>
            ))}
            <span className="muted">= 총 감점 {e.totalPenalty}</span>
          </div>
        </>
      ) : (
        <p className="muted">평가 대기 중…</p>
      )}
    </div>
  );
}

export default function ResultView({
  result,
  imageUrl,
  busy,
  onAnnotate,
  onRerun,
  tab: tabProp,
  setTab,
  simple = false,
  onProbe,
  onPairwise,
  currentWorkId,
  onAddGlossary,
  glossary = [],
}: {
  /** 오류 주입 검사 실행. 없으면 버튼을 숨긴다 */
  onProbe?: () => void;
  /** A/B 짝 비교 실행 */
  onPairwise?: () => void;
  /** 지금 왼쪽에서 선택된 작품 id ("" = 없음). 저장된 결과의 작품과 다르면 그 사실을 표시한다 */
  currentWorkId?: string;
  onAddGlossary?: (source: string, target: string) => void;
  glossary?: { source: string; target: string }[];
  result: RunResult;
  imageUrl: string;
  busy: boolean;
  onAnnotate: (id: string, a: Annotation | null) => void;
  /** 고친 OCR 원문으로 번역·평가만 다시 실행 */
  onRerun: (edits: Edits) => void;
  tab: Tab;
  setTab: (t: Tab) => void;
  /** 간단히 보기: 원문·번역·평가만 보여주고 진단·호출 기록·검출 원본은 숨긴다 */
  simple?: boolean;
}) {
  const SIMPLE_TABS: Tab[] = ["ocr", "translate", "judge", "compare"];
  const tab: Tab =
    simple && !SIMPLE_TABS.includes(tabProp) ? (result.variants.length > 1 ? "compare" : result.variants.length ? "translate" : "ocr") : tabProp;
  const [edits, setEdits] = useState<Edits>({});
  const cast = result.cast ?? [];
  const castName = (id?: string | null) => (id ? ((cast.find((c) => c.id === id) && castLabel(cast.find((c) => c.id === id)!)) ?? id) : null);
  const setEdit = (id: string, patch: Edits[string]) => {
    const o = result.ocr.find((x) => x.id === id);
    const merged = { ...edits[id], ...patch };
    if (merged.text === o?.text) delete merged.text;
    if (merged.speaker === (o?.speaker ?? null)) delete merged.speaker;
    const next = { ...edits, [id]: merged };
    if (!Object.keys(merged).length) delete next[id];
    setEdits(next);
  };
  const [copied, setCopied] = useState(false);
  const findings = useMemo(() => diagnose(result), [result]);
  const flagged = useMemo(() => new Set(findings.filter((f) => f.level === "warn" && f.unitId).map((f) => f.unitId!)), [findings]);
  const ann = result.annotations ?? {};
  const dirty = Object.keys(edits).length > 0;
  useEffect(() => setEdits({}), [result.createdAt, result.ocr]);
  const [selected, setSelected] = useState<string | null>(null);
  const [layer, setLayer] = useState<"units" | "raw">("units");
  const [showCast, setShowCast] = useState(false);
  const [showTiles, setShowTiles] = useState(false);
  // 식자 미리보기: 번역문을 말풍선 자리에 얹어 본다 (원문은 말풍선 안쪽에서 바탕색으로 지운다. 그림 위 글은 지우지 못한다)
  const [lettered, setLettered] = useState<"" | "A" | "B">("");
  // 주소에 ?letter=A 가 있으면 번역을 넣어 본 화면으로 바로 연다 (결과를 링크로 보여 줄 때)
  useEffect(() => {
    if (INITIAL_LETTER === "A" || INITIAL_LETTER === "B") setLettered(INITIAL_LETTER);
  }, []);
  const rowRefs = useRef<Record<string, HTMLElement | null>>({});
  const { width: W, height: H } = result.image;
  const [A, B] = result.variants;
  const ocrOf = useMemo(() => new Map(result.ocr.map((o) => [o.id, o])), [result.ocr]);
  const evalOf = (v?: VariantResult) => new Map((v?.evaluation?.bubbles ?? []).map((b) => [b.bubble_id, b]));
  const evA = useMemo(() => evalOf(A), [A]);
  const evB = useMemo(() => evalOf(B), [B]);
  const trA = useMemo(() => new Map((A?.translations ?? []).map((t) => [t.bubble_id, t])), [A]);
  const trB = useMemo(() => new Map((B?.translations ?? []).map((t) => [t.bubble_id, t])), [B]);
  const ref = result.reference?.items;

  useEffect(() => {
    if (selected) rowRefs.current[selected]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected, tab]);
  useEffect(() => {
    if (B && tab === "translate") setTab("compare");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!B]);

  const pct = (b: { x1: number; y1: number; x2: number; y2: number }) => ({
    left: `${(b.x1 / W) * 100}%`,
    top: `${(b.y1 / H) * 100}%`,
    width: `${((b.x2 - b.x1) / W) * 100}%`,
    height: `${((b.y2 - b.y1) / H) * 100}%`,
  });

  const warnCount = findings.filter((f) => f.level === "warn").length;
  const BASIS: [string, string][] = [["meaning", "뜻"], ["terms", "용어"], ["naturalness", "자연스러움"], ["image", "그림과 맞음"], ["voice", "말투 준수"]];
  // 인물별 말투 표지: 두 번역이 같은 인물에게 쓴 일인칭·호칭·어미를 센다 (판정이 아니라 세기)
  const tgtCode = parseDirection(result.direction).tgt.code;
  const voiceRows = useMemo(() => {
    if (!A || !B || !voiceFormsSupported(tgtCode)) return [];
    const linesOf = (v: VariantResult, id: string) =>
      v.translations.filter((t) => !t.skipped && !t.failed && t.translation && ocrOf.get(t.bubble_id)?.speaker === id && ocrOf.get(t.bubble_id)?.type === "dialogue").map((t) => t.translation);
    return (result.cast ?? [])
      .map((c) => ({ c, a: countVoiceForms(tgtCode, linesOf(A, c.id))!, b: countVoiceForms(tgtCode, linesOf(B, c.id))! }))
      .filter((r) => r.a.lines >= 2);
  }, [A, B, result.cast, ocrOf, tgtCode]);
  // 반복 일관성 점검: 실행마다 인물별 말투 표지를 다시 세고, 가장 흔한 꼴이 몇 번 나왔는지 본다
  const consistencyRows = useMemo(() => {
    const cons = result.consistency;
    if (!cons) return null;
    const dialogue = result.ocr.filter((x) => x.type === "dialogue");
    const lineStats = cons.variants.map((v) => {
      const ids = dialogue.map((x) => x.id).filter((id) => v.runs.every((r) => r[id] != null));
      return { label: v.label, runs: v.runs.length, lines: ids.length, same: ids.filter((id) => new Set(v.runs.map((r) => r[id].replace(/\s+/g, ""))).size === 1).length };
    });
    const sig = (c: VoiceCount) => [Object.keys(c.first).sort().join("/"), Object.keys(c.second).sort().join("/"), Object.keys(c.endings).sort().join("/")].join(" · ");
    const chars = !voiceFormsSupported(tgtCode)
      ? []
      : (result.cast ?? [])
          .map((c) => {
            const ids = dialogue.filter((x) => x.speaker === c.id).map((x) => x.id);
            return {
              c,
              lines: ids.length,
              per: cons.variants.map((v) => {
                const counts = v.runs.map((r) => countVoiceForms(tgtCode, ids.map((id) => r[id]).filter(Boolean))!);
                const sigs = counts.map(sig);
                const top = Math.max(...sigs.map((s) => sigs.filter((x) => x === s).length));
                return { label: v.label, counts, top, mixedRuns: counts.filter((x) => x.mixed).length };
              }),
            };
          })
          .filter((r) => r.lines >= 2);
    return { lineStats, chars };
  }, [result.consistency, result.ocr, result.cast, tgtCode]);
  const formsText = (v: VoiceCount) => {
    const part = (label: string, o: Record<string, number>) => (Object.keys(o).length ? `${label} ${Object.entries(o).map(([k, n]) => `${k}×${n}`).join(" ")}` : "");
    return [part("일인칭", v.first), part("호칭", v.second), part("어미", v.endings)].filter(Boolean).join(" · ") || "표지 없음";
  };
  const basisText = (w: "A" | "B") => {
    const won = result.pairwise?.items.filter((x) => x.winner === w && !x.dupOf) ?? [];
    const out = BASIS.map(([k, label]) => [label, won.filter((x) => x.basis === k).length] as const).filter(([, n]) => n > 0);
    const rest = won.filter((x) => !x.basis).length;
    return won.length ? [...out.map(([l, n]) => `${l} ${n}`), ...(rest ? [`표시 없음 ${rest}`] : [])].join(" · ") : "없음";
  };
  const pw = (w: "A" | "B" | "tie") => result.pairwise?.items.filter((x) => x.winner === w && !x.dupOf).length ?? 0;
  const allCalls = [
    ...result.baseCalls.map((c) => ({ label: "공통", c })),
    ...result.variants.flatMap((v) => v.calls.map((c) => ({ label: `설정 ${v.label}`, c }))),
  ];
  const tabs: { id: Tab; label: string; show: boolean }[] = [
    { id: "diag", label: `진단${warnCount ? ` (경고 ${warnCount})` : ""}`, show: true },
    { id: "detect", label: `검출 (${result.detection.boxes.length})`, show: true },
    { id: "ocr", label: simple ? (result.ocr.length ? "원문" : "말풍선 순서") : result.ocr.length ? `순서 · OCR (${result.ocr.length})` : `순서 (${result.units.length})`, show: true },
    { id: "cast", label: `캐릭터 (${cast.length})`, show: cast.length > 0 },
    { id: "translate", label: "번역", show: !!A },
    { id: "judge", label: "평가", show: !!A },
    { id: "compare", label: "A/B 비교", show: !!B },
    { id: "trace", label: `호출 기록 (${allCalls.length})`, show: true },
    { id: "cost", label: "지연 · 비용", show: true },
  ];

  const allTimings: { label: string; t: StageTiming }[] = [
    ...result.baseTimings.map((t) => ({ label: "공통", t })),
    ...result.variants.flatMap((v) => v.timings.map((t) => ({ label: `설정 ${v.label}`, t }))),
  ];
  const sel = selected ? result.units.find((u) => u.id === selected) : null;

  const rowProps = (id: string) => ({
    ref: (el: HTMLElement | null) => {
      rowRefs.current[id] = el;
    },
    className: selected === id ? "selected" : "",
    onClick: () => setSelected(id),
  });

  return (
    <div className="result">
      <div className="viewer">
        {result.variants.length > 0 && (
          <div className="viewer-bar letter-bar">
            <span className="small">이미지에 보기:</span>
            <div className="seg" role="group" aria-label="이미지에 표시할 내용">
              <button className={!lettered ? "active" : ""} aria-pressed={!lettered} onClick={() => setLettered("")}>
                원문
              </button>
              {result.variants.map((v) => (
                <button key={v.label} className={lettered === v.label ? "active" : ""} aria-pressed={lettered === v.label} onClick={() => setLettered(v.label as "A" | "B")}>
                  번역{result.variants.length > 1 ? ` ${v.label}` : ""} 넣어 보기
                </button>
              ))}
            </div>
            {lettered && <span className="muted small">미리보기입니다. 말풍선 안의 원문을 바탕색으로 지우고 번역문을 얹었을 뿐, 글꼴과 배치는 실제 식자가 아닙니다.</span>}
          </div>
        )}
        <div className="viewer-bar" hidden={simple}>
          <label className="check">
            <input type="radio" checked={layer === "units"} onChange={() => setLayer("units")} /> 번역 단위
          </label>
          <label className="check">
            <input type="radio" checked={layer === "raw"} onChange={() => setLayer("raw")} /> 검출 박스 원본
          </label>
          <label className="check">
            <input type="checkbox" checked={showTiles} onChange={(e) => setShowTiles(e.target.checked)} /> 타일 경계
          </label>
          {(result.castBoxes?.length ?? 0) > 0 && (
            <label className="check">
              <input type="checkbox" checked={showCast || tab === "cast"} onChange={(e) => setShowCast(e.target.checked)} /> 인물 위치
            </label>
          )}
        </div>
        <div className="canvas-scroll">
        <div className={`canvas ${lettered ? "lettering" : ""}`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={imageUrl} alt="입력 이미지" />
          {showTiles &&
            result.detection.tiles.map((t) => (
              <div key={t.index} className="tile" style={{ top: `${(t.y0 / H) * 100}%`, height: `${((t.y1 - t.y0) / H) * 100}%` }}>
                <span>tile {t.index}</span>
              </div>
            ))}
          {layer === "raw"
            ? result.detection.boxes.map((b) => (
                <div key={b.id} className={`box raw ${b.label}`} style={pct(b)} title={`${b.label} ${b.score}`} />
              ))
            : result.units.map((u) => (
                <button
                  key={u.id}
                  className={`box unit ${scoreClass(evA.get(u.id)?.score)} ${selected === u.id ? "selected" : ""} ${u.kind} ${u.recovered || u.split ? "recovered" : ""} ${flagged.has(u.id) ? "flagged" : ""} ${ann[u.id] ? "annotated" : ""}`}
                  style={pct(u.box)}
                  onClick={() => setSelected(u.id)}
                  aria-label={`말풍선 ${u.order + 1}`}
                >
                  <span className="badge">{u.order + 1}</span>
                </button>
              ))}
          {lettered && <LetterLayer lang={parseDirection(result.direction).tgt.code} width={W} height={H} units={result.units} translations={lettered === "B" ? trB : trA} ocr={ocrOf} imageUrl={imageUrl} />}
          {(showCast || tab === "cast") &&
            (result.castBoxes ?? []).map((b, i) => (
              <div key={`cast${i}`} className="box cast" style={pct(b.box)} title={`${castName(b.id)} (${b.id}${b.form ? ` / ${b.form}` : ""})`}>
                <span>{castName(b.id)}</span>
              </div>
            ))}
          {(result.missedText ?? []).map((m, i) => (
            <span key={i} className="missed" style={{ left: `${m.x * 100}%`, top: `${m.y * 100}%` }} title={`박스 없는 텍스트: ${m.text}`}>
              ?
            </span>
          ))}
        </div>
        </div>
        {layer === "raw" && (
          <div className="legend small">
            <span className="sw bubble" /> bubble <span className="sw text_bubble" /> text_bubble <span className="sw text_free" /> text_free
          </div>
        )}
      </div>

      <div className="panel">
        {sel && (
          <div className="detail">
            <div className="card-head">
              <strong>
                #{sel.order + 1} <span className="muted">{sel.kind === "free" ? "말풍선 밖 텍스트" : "말풍선"}</span>
              </strong>
              <button className="icon" onClick={() => setSelected(null)} aria-label="닫기">
                ✕
              </button>
            </div>
            <div className="row top">
              <Crop src={imageUrl} box={sel.box} W={W} />
              <dl className="meta small" hidden={simple}>
                <dt>검출</dt>
                <dd>
                  conf {sel.score.toFixed(2)} · {PAIRING_KO[sel.pairing]} · {Math.round(sel.box.x2 - sel.box.x1)}×{Math.round(sel.box.y2 - sel.box.y1)}px
                </dd>
                <dt>순서</dt>
                <dd>
                  구간 {sel.segment + 1} · {sel.recovered ? "검출이 놓친 텍스트 — VLM 이 추가 (박스는 추정 위치)" : sel.split ? `검출 영역 ${sel.detId.split("#")[0]} 에 글 덩어리가 여럿이라 OCR 이 나눔 (박스는 추정 위치)` : sel.orderSource !== "vlm" || sel.geoOrder === sel.order ? "좌표 정렬" : `VLM 보정 (좌표 ${sel.geoOrder + 1} → ${sel.order + 1})`}
                </dd>
                <dt>종류</dt>
                <dd>
                  {LINE_TYPE_KO[ocrOf.get(sel.id)?.type ?? "other"] ?? ocrOf.get(sel.id)?.type}
                  {ocrOf.get(sel.id)?.tone && ` · ${ocrOf.get(sel.id)?.tone === "shout" ? "외침" : "속삭임"}`}
                </dd>
                {cast.length > 0 && (
                  <>
                    <dt>화자</dt>
                    <dd>
                      <select
                        value={(edits[sel.id]?.speaker !== undefined ? edits[sel.id].speaker : ocrOf.get(sel.id)?.speaker) ?? ""}
                        onChange={(e) => setEdit(sel.id, { speaker: e.target.value || null })}
                        aria-label="화자"
                      >
                        <option value="">없음 / 모름</option>
                        {cast.map((c) => (
                          <option key={c.id} value={c.id}>
                            {castLabel(c)}
                          </option>
                        ))}
                      </select>
                      {ocrOf.get(sel.id)?.addressee && <span className="muted"> → {castName(ocrOf.get(sel.id)?.addressee)}</span>}
                      {ocrOf.get(sel.id)?.speakerBasis && (
                        <span className={["content", "offscreen"].includes(ocrOf.get(sel.id)!.speakerBasis!) ? "warn-text small" : "muted small"}>
                          {" "}
                          근거: {BASIS_KO[ocrOf.get(sel.id)!.speakerBasis!]}
                        </span>
                      )}
                    </dd>
                  </>
                )}
                {ocrOf.get(sel.id)?.altText != null && (
                  <>
                    <dt>다른 모델 판독</dt>
                    <dd className={(ocrOf.get(sel.id)?.agreement ?? 1) < 0.8 ? "warn-text" : ""}>
                      {ocrOf.get(sel.id)?.altText} (일치도 {ocrOf.get(sel.id)?.agreement})
                    </dd>
                  </>
                )}
                {ocrOf.get(sel.id)?.truth != null && (
                  <>
                    <dt>원본 텍스트</dt>
                    <dd>
                      {ocrOf.get(sel.id)?.truth} (오류율 {((ocrOf.get(sel.id)?.cer ?? 0) * 100).toFixed(0)}%)
                    </dd>
                  </>
                )}
              </dl>
            </div>
            {findings.filter((f) => f.unitId === sel.id).length > 0 && (
              <ul className="findings small">
                {findings
                  .filter((f) => f.unitId === sel.id)
                  .map((f, i) => (
                    <li key={i} className={f.level}>
                      <span className="tag">{DIAG_KO[f.stage]}</span> {f.message}
                    </li>
                  ))}
              </ul>
            )}
            <dl>
              <dt>원문 (OCR) — 틀렸으면 고쳐서 번역부터 다시 돌릴 수 있습니다</dt>
              <dd>
                <textarea
                  rows={2}
                  value={edits[sel.id]?.text ?? ocrOf.get(sel.id)?.text ?? ""}
                  onChange={(e) => setEdit(sel.id, { text: e.target.value })}
                />
              </dd>
              {result.variants.map((v) => {
                const t = (v === A ? trA : trB).get(sel.id);
                const ev = (v === A ? evA : evB).get(sel.id);
                return (
                  <div key={v.label}>
                    <dt>
                      번역 {result.variants.length > 1 ? v.label : ""}{" "}
                      {ev && <span className={`score ${scoreClass(ev.score)}`}>{ev.score}점</span>}
                    </dt>
                    <dd>
                      {t?.translation}
                      {t?.notes && <div className="muted small">역주: {t.notes}</div>}
                      <Errors ev={ev} />
                    </dd>
                  </div>
                );
              })}
              {ref?.[sel.id] && (
                <>
                  <dt>공식 번역</dt>
                  <dd>{ref[sel.id]}</dd>
                </>
              )}
            </dl>
            <div className="row annotate" hidden={simple}>
              <span className="muted small">사람 판정 — 문제가 생긴 단계:</span>
              <select
                value={ann[sel.id]?.stage ?? ""}
                onChange={(e) =>
                  onAnnotate(sel.id, e.target.value ? { stage: e.target.value as DiagStage, note: ann[sel.id]?.note ?? "" } : null)
                }
                aria-label="문제 단계"
              >
                <option value="">문제 없음</option>
                {DIAG_STAGES.map((s) => (
                  <option key={s} value={s}>
                    {DIAG_KO[s]}
                  </option>
                ))}
              </select>
              {ann[sel.id] && (
                <input
                  className="grow"
                  placeholder="무엇이 틀렸나 (관찰 로그에 들어갑니다)"
                  value={ann[sel.id].note}
                  onChange={(e) => onAnnotate(sel.id, { ...ann[sel.id], note: e.target.value })}
                />
              )}
            </div>
          </div>
        )}

        {dirty && (
          <div className="rerun">
            원문·화자 {Object.keys(edits).length}개 수정됨
            <button className="primary" disabled={busy} onClick={() => onRerun(edits)}>
              번역·평가만 다시 실행
            </button>
            <button disabled={busy} onClick={() => setEdits({})}>
              되돌리기
            </button>
          </div>
        )}
        <div className="tabs" role="tablist">
          {tabs
            .filter((t) => t.show && (!simple || SIMPLE_TABS.includes(t.id)))
            .map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
        </div>

        <div className="tab-body">
          {((tab === "translate" || tab === "judge") && !A) || (tab === "compare" && !B) || (tab === "cast" && !cast.length) ? (
            <p className="muted">이 단계는 아직 실행되지 않았습니다. 위 단계 표시줄에서 상태를 확인하세요.</p>
          ) : null}
          {tab === "diag" && (
            <>
              <p className="small muted">
                정답 없이 계산한 의심 신호입니다. 오류 확정이 아니라 먼저 볼 후보이며, 각 신호는 그 단계의 출력만으로 계산합니다. 말풍선을 눌러 입력 crop·
                프롬프트·응답을 확인하고, 실제 원인 단계를 &lsquo;사람 판정&rsquo;으로 표시하세요.
              </p>
              <p className="small muted">
                <strong>경고</strong>는 틀렸을 가능성이 있어 확인이 필요한 것, <strong>참고</strong>는 알아 두면 되는 것입니다. 탭 제목과 단계 표시줄의 숫자는 경고만 셉니다. 같은
                사유가 여러 줄에 붙으면 한 줄로 묶어 보여줍니다.
              </p>
              <table className="mini diag">
                <tbody>
                  <tr>
                    <th />
                    {DIAG_STAGES.map((s) => (
                      <th key={s}>{DIAG_KO[s]}</th>
                    ))}
                  </tr>
                  <tr>
                    <td>참고</td>
                    {DIAG_STAGES.map((s) => {
                      const c = findings.filter((f) => f.stage === s && f.level === "info").length;
                      return (
                        <td key={s} className="muted">
                          {c}
                        </td>
                      );
                    })}
                  </tr>
                  <tr>
                    <td>경고</td>
                    {DIAG_STAGES.map((s) => {
                      const c = findings.filter((f) => f.stage === s && f.level === "warn").length;
                      return (
                        <td key={s} className={c ? "warn-text" : "muted"}>
                          {c}
                        </td>
                      );
                    })}
                  </tr>
                  <tr>
                    <td>사람 판정</td>
                    {DIAG_STAGES.map((s) => {
                      const c = Object.values(ann).filter((a) => a.stage === s).length;
                      return (
                        <td key={s} className={c ? "" : "muted"}>
                          {c}
                        </td>
                      );
                    })}
                  </tr>
                </tbody>
              </table>
              <div className="row small">
                <button
                  disabled={!Object.keys(ann).length}
                  onClick={async () => {
                    await navigator.clipboard.writeText(annotationsMarkdown(result));
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  사람 판정을 관찰 로그용 Markdown 으로 복사
                </button>
                {copied && <span className="ok">복사됨</span>}
                <span className="muted">말풍선 {result.units.length}개 중 {Object.keys(ann).length}개 표시</span>
              </div>
              {DIAG_STAGES.map((s) => {
                const fs = findings.filter((f) => f.stage === s);
                return (
                  <section key={s} className="diag-stage">
                    <h4>
                      {DIAG_KO[s]}{" "}
                      <span className="muted small">
                        {fs.length ? `경고 ${fs.filter((f) => f.level === "warn").length} · 참고 ${fs.filter((f) => f.level === "info").length}` : "신호 없음"}
                      </span>
                    </h4>
                    <ul className="findings">
                      {fs.map((f, i) => (
                        <li key={i} className={`${f.level} ${f.unitId ? "click" : ""} ${f.unitId && f.unitId === selected ? "selected" : ""}`} onClick={() => f.unitId && setSelected(f.unitId)}>
                          {f.message}
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </>
          )}

          {tab === "trace" && (
            <>
              <p className="small muted">각 단계가 모델에 실제로 보낸 프롬프트와 받은 응답 원문입니다. 이미지는 자리표시로만 남깁니다.</p>
              {allCalls.map(({ label, c }, i) => (
                <details key={i} className="trace">
                  <summary>
                    <span className="tag">{label}</span> <strong>{STAGE_KO[c.stage]}</strong>{" "}
                    <span className="mono">{c.model}</span> · {fmtMs(c.latencyMs)} · 입력 {c.usage.inputTokens.toLocaleString()} / 출력{" "}
                    {c.usage.outputTokens.toLocaleString()} 토큰
                    {c.trace ? ` · 이미지 ${c.trace.images}장` : ""}
                    {c.error && <span className="err"> · 실패: {c.error}</span>}
                    {c.note && <span className="tag">{c.note}</span>}
                    {/* OCR·순서 호출의 id 는 순서 확정 전 임시 번호라 최종 번호와 다를 수 있어 표시하지 않는다 */}
                    {selected && c.trace && (c.stage === "translate" || c.stage === "judge") && new RegExp(`\\b${selected}\\b`).test(c.trace.user) && <span className="tag">선택한 말풍선 포함</span>}
                  </summary>
                  {c.trace ? (
                    <>
                      <h5>system</h5>
                      <pre>{c.trace.system}</pre>
                      <h5>user</h5>
                      <pre>{c.trace.user}</pre>
                      <h5>응답</h5>
                      <pre>{c.trace.response || "(없음)"}</pre>
                    </>
                  ) : (
                    <p className="muted small">기록 없음</p>
                  )}
                </details>
              ))}
            </>
          )}

          {tab === "detect" && (
            <>
              <p className="small muted">
                {result.detection.model.id} ({result.detection.model.license}) · {W}×{H}px · 타일 {result.detection.tiles.length}개 · 타일별 검출{" "}
                {result.detection.stats.raw_boxes}개 → 병합 후 {result.detection.stats.merged_boxes}개 → 번역 단위 {result.units.length}개
              </p>
              <table>
                <thead>
                  <tr>
                    <th>id</th>
                    <th>클래스</th>
                    <th>conf</th>
                    <th>위치 (x1, y1, x2, y2)</th>
                    <th>타일</th>
                  </tr>
                </thead>
                <tbody>
                  {result.detection.boxes.map((b) => (
                    <tr key={b.id}>
                      <td className="mono">{b.id}</td>
                      <td>
                        <span className={`sw ${b.label}`} /> {b.label}
                      </td>
                      <td className={b.score < 0.6 ? "warn-text" : ""}>{b.score.toFixed(2)}</td>
                      <td className="mono small">
                        {Math.round(b.x1)}, {Math.round(b.y1)}, {Math.round(b.x2)}, {Math.round(b.y2)}
                      </td>
                      <td className="mono small">{b.merged_from_tiles?.join("+")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}

          {tab === "ocr" && (
            <>
              {!result.ocr.length && (
                <p className="small muted">
                  아직 OCR 을 돌리지 않았습니다. 지금 보이는 것은 박스를 번역 단위로 묶고 좌표로 정한 읽는 순서입니다. 이미지의 번호와 비교해 순서가 맞는지
                  확인하세요.
                </p>
              )}
              {result.truth && (
                <p className="small">
                  <strong>원본 텍스트 대비</strong> — 문자 오류율 {(result.truth.cer * 100).toFixed(1)}%
                  {result.truth.cerRaw != null && <span className="muted"> (글자만 비교. 문장부호 포함 {(result.truth.cerRaw * 100).toFixed(1)}%)</span>} · 원본 블록{" "}
                  {result.truth.total}개 중 {result.truth.matched}개와 짝지음
                  {!!result.truth.absorbed && <span className="muted"> (+{result.truth.absorbed}개는 다른 말풍선 판독에 포함)</span>}
                  {result.truth.order && result.truth.order.pairs > 0 && (
                    <span className={result.truth.order.final < 1 ? "warn-text" : ""}>
                      {" "}
                      · 읽는 순서 일치: 좌표 규칙 {Math.round(result.truth.order.geo * 100)}% → 최종 {Math.round(result.truth.order.final * 100)}%
                    </span>
                  )}
                  {result.truth.unmatched.length > 0 && <span className="warn-text"> · 짝 없는 원본 {result.truth.unmatched.length}개 (진단 → 검출)</span>}
                  <span className="muted"> · 기준: {result.truth.source}</span>
                </p>
              )}
              <table>
                <thead>
                  <tr>
                    <th>순서</th>
                    <th>유형</th>
                    {cast.length > 0 && <th>화자</th>}
                    <th>원문</th>
                    {result.ocr.some((o) => o.agreement != null) && <th>교차 일치도</th>}
                    {result.truth && <th>오류율</th>}
                    <th>구간</th>
                    <th>순서 결정</th>
                  </tr>
                </thead>
                <tbody>
                  {result.units.map((u) => {
                    const o = ocrOf.get(u.id);
                    return (
                      <tr key={u.id} {...rowProps(u.id)}>
                        <td>{u.order + 1}</td>
                        <td>{o ? (LINE_TYPE_KO[o.type] ?? o.type) : ""}</td>
                        {cast.length > 0 && (
                          <td>
                            {castName(o?.speaker) ?? <span className="muted">—</span>}
                            {o?.speakerBasis && <div className={["content", "offscreen"].includes(o.speakerBasis) ? "warn-text small" : "muted small"}>{BASIS_KO[o.speakerBasis]}</div>}
                          </td>
                        )}
                        <td className="pre">
                          {o?.text}
                          {o?.altText != null && (o.agreement ?? 1) < 0.8 && <div className={`${o.reread ? "muted" : "warn-text"} small`}>다른 판독: {o.altText}{o.reread ? " (확대해 다시 읽어 위의 것으로 정함)" : ""}</div>}
                          {o?.truth != null && (o.cer ?? 0) > 0 && <div className="muted small">원본: {o.truth}</div>}
                        </td>
                        {result.ocr.some((x) => x.agreement != null) && (
                          <td className={(o?.agreement ?? 1) < 0.8 ? "warn-text" : "muted"}>{o?.agreement ?? "—"}</td>
                        )}
                        {result.truth && <td className={(o?.cer ?? 0) > 0.1 ? "warn-text" : "muted"}>{o?.cer != null ? `${(o.cer * 100).toFixed(0)}%` : "—"}</td>}
                        <td>{u.segment + 1}</td>
                        <td>
                          {u.recovered ? (
                            <span className="tag new">VLM 이 추가</span>
                          ) : u.split ? (
                            <span className="tag new">OCR 이 나눔</span>
                          ) : u.orderSource === "vlm" && u.geoOrder !== u.order ? (
                            <span className="tag">VLM 이동 {u.geoOrder + 1}→{u.order + 1}</span>
                          ) : (
                            <span className="muted">y→x</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}

          {tab === "cast" && (
            <>
              {result.work ? (
                <p className="small">
                  이 결과는 실행 당시 작품 <strong>{result.work.name}</strong> 의 캐릭터 등록부와 대조해 만든 것입니다. id(p1…)는 그 작품의 다른 이미지에서도 같은 인물을
                  가리킵니다.
                  {currentWorkId !== undefined && currentWorkId !== result.work.id && (
                    <span className="muted"> 지금 왼쪽에서 선택된 작품과는 다릅니다(저장된 결과를 보고 있음). 다시 실행하면 지금 선택된 설정으로 대조합니다.</span>
                  )}
                </p>
              ) : (
                <p className="small muted">
                  작품을 고르지 않고 실행한 결과입니다. 인물 id 는 이 이미지 안에서만 의미가 있습니다.
                  {currentWorkId ? " 왼쪽에 지금 선택된 작품 등록부와는 관계없는 결과입니다. 다시 실행하면 선택한 작품의 등록부와 대조합니다." : ""}
                </p>
              )}
              <p className="small muted">
                인물은 그림(기준 이미지와의 대조)으로 찾고, 그 위치를 근거로 말풍선의 화자를 정합니다. 이미지의 파란 점선이 찾은 인물의 위치입니다.
                인물마다 정해진 말투가 있으면 번역은 그것을 그대로 따릅니다. 한 인물의 번역문을 나란히 보면 어미·인칭·존대 수준이 흔들리는 곳이 보입니다.
                화자가 틀렸으면 말풍선을 눌러 고친 뒤 번역부터 다시 돌릴 수 있습니다.
              </p>
              {[...cast, { id: "", name: "화자 없음 / 모름", description: "내레이션·효과음, 또는 화자를 정하지 못한 대사" }].map((c) => {
                const lines = result.units.filter((u) => (ocrOf.get(u.id)?.speaker ?? "") === c.id);
                if (!lines.length && !c.id) return null;
                const scores = lines.map((u) => evA.get(u.id)?.score).filter((x): x is number => x != null);
                return (
                  <section key={c.id || "none"} className="diag-stage">
                    <h4>
                      {castLabel(c)} {c.id && <span className="tag mono">{c.id}</span>}{" "}
                      {"match" in c && c.match === "known" && !c.tentative && <span className="tag">등록부와 일치{c.confidence === "low" ? " (확신 낮음)" : ""}</span>}
                      {"tentative" in c && c.tentative && <span className="tag new">확인 필요 · 등록부의 이 인물로 보고 붙임</span>}
                      {"match" in c && c.match === "new" && <span className="tag new">새로 등록{c.maybe ? ` · ${castName(c.maybe) ?? c.maybe} 일 수도 있음` : ""}</span>}{" "}
                      <span className="muted small">
                        대사 {lines.length}개{scores.length ? ` · 평균 ${(scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(0)}점` : ""}
                      </span>
                    </h4>
                    <p className="small muted">{c.description}</p>
                    {"matchReason" in c && c.matchReason && <p className="small muted">대조 근거: {c.matchReason}</p>}
                    {"persona" in c && c.persona && <p className="small">설정: {c.persona}</p>}
                    {"voice" in c && c.voice && (
                      <dl className="kv small voice">
                        {c.voice.provisional && (
                          <>
                            <dt>상태</dt>
                            <dd>
                              <span className="tag">임시</span> 한 장면의 대사만 보고 정한 말투입니다. 같은 상황에서만 따르고, 다른 장면에서 확인되면 확정합니다.
                            </dd>
                          </>
                        )}
                        {c.voice.outer && (
                          <div>
                            <dt>겉말투</dt>
                            <dd>{c.voice.outer}</dd>
                          </div>
                        )}
                        {c.voice.inner && (
                          <div>
                            <dt>속말투</dt>
                            <dd>{c.voice.inner}</dd>
                          </div>
                        )}
                        {(c.voice.byListener ?? []).map((b) => (
                          <div key={b.to}>
                            <dt>{b.to} 에게</dt>
                            <dd>{b.voice}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {lines.length > 0 && (
                      <table>
                        <tbody>
                          {lines.map((u) => (
                            <tr key={u.id} {...rowProps(u.id)}>
                              <td>{u.order + 1}</td>
                              <td className="small muted">{LINE_TYPE_KO[ocrOf.get(u.id)?.type ?? "dialogue"]}</td>
                              <td className="pre muted">{ocrOf.get(u.id)?.text}</td>
                              {result.variants.map((v) => (
                                <td key={v.label} className="pre">
                                  {(v === A ? trA : trB).get(u.id)?.translation}
                                </td>
                              ))}
                              <td>
                                {(evA.get(u.id)?.errors ?? [])
                                  .filter((e) => e.category === "style")
                                  .map((e, i) => (
                                    <span key={i} className={`sev ${e.severity}`} title={e.explanation}>
                                      스타일
                                    </span>
                                  ))}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </section>
                );
              })}
            </>
          )}

          {tab === "translate" && A && (A.newTerms?.length ?? 0) > 0 && (
            <div className="notice-box small">
              <strong>용어집 추가 후보</strong> — 용어집에 없어서 번역 모델이 표기를 정한 이름·용어입니다. 확정하지 않으면 다음 실행에서 다르게 나올 수 있습니다.
              <ul>
                {A.newTerms!.map((c) => {
                  const have = glossary.some((g) => g.source === c.source);
                  return (
                    <li key={c.source}>
                      {c.source} → {c.target}{" "}
                      {onAddGlossary && (
                        <button className="link" disabled={have} onClick={() => onAddGlossary(c.source, c.target)}>
                          {have ? "용어집에 있음" : "용어집에 추가"}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {tab === "translate" && A && (
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>원문</th>
                  <th>번역{B ? " (A)" : ""}</th>
                  {ref && <th>공식 번역</th>}
                  <th>길이비</th>
                </tr>
              </thead>
              <tbody>
                {A.translations.map((t, i) => {
                  const r = lengthRatio(t.source, t.translation);
                  return (
                    <tr key={t.bubble_id} {...rowProps(t.bubble_id)}>
                      <td>{i + 1}</td>
                      <td className="pre">{t.source}</td>
                      <td className="pre">
                        {t.translation}
                        {t.notes && <div className="muted small">역주: {t.notes}</div>}
                      </td>
                      {ref && <td className="pre muted">{ref[t.bubble_id] ?? "—"}</td>}
                      <td className={r > 1.6 ? "warn-text" : "muted"}>{r.toFixed(2)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          {tab === "judge" && A && (
            <>
              <div className="cards">
                {result.variants.map((v) => (
                  <ScoreCard key={v.label} v={v} refItems={ref} />
                ))}
              </div>
              <div className="notice-box small">
                <strong>Judge 변별력 검사 (오류 주입)</strong> — 번역문 일부에 누락·이름 바꾸기·말투 뒤집기·의미 바꾸기를 일부러 넣고, 같은 Judge 가 잡는지 봅니다.
                사람이 만든 평가셋 없이 &ldquo;Judge 가 오류를 구분하는가&rdquo;를 확인하는 방법입니다. 규칙 기반 검사는 끄고 Judge 의 판정만 셉니다.{" "}
                {onProbe && (
                  <button disabled={busy} onClick={onProbe}>
                    {result.judgeProbe ? "다시 검사" : "검사 실행"}
                  </button>
                )}
                {result.judgeProbe ? (
                  <>
                    {(() => {
                      const it = result.judgeProbe!.items;
                      const part = (subtle: boolean) => it.filter((x) => SUBTLE_PROBES.includes(x.kind) === subtle);
                      const hit = (xs: typeof it) => xs.filter((x) => x.caught).length;
                      if (probeTooSmall(result.judgeProbe!))
                        return (
                          <p className="muted">
                            이 쪽은 줄 수가 적어 검사 결과를 집계하지 않습니다 (오류를 넣은 줄 {it.length}개, 손대지 않은 줄 {result.judgeProbe!.controls.total}개). 아래 표는 줄별 결과입니다.
                          </p>
                        );
                      return (
                        <p>
                          굵은 오류(누락·이름 바꾸기·말투 뒤집기·의미 바꾸기) {part(false).length}개 중 <strong>{hit(part(false))}개</strong>, 미묘한 오류(용어집과 다른 표기·존대
                          수준 한 단계) {part(true).length}개 중 <strong>{hit(part(true))}개</strong>를 잡았습니다. 손대지 않은 {result.judgeProbe!.controls.total}줄 중{" "}
                          <strong>{result.judgeProbe!.controls.flagged}줄</strong>에 오류를 보고했습니다. 미묘한 쪽이 Judge 가 잡는 한계선입니다.{" "}
                          <span className="muted">Judge: {result.judgeProbe!.judge.model}</span>
                        </p>
                      );
                    })()}
                    <table>
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>넣은 오류</th>
                          <th>원래 번역 → 오류를 넣은 번역</th>
                          <th>Judge</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.judgeProbe.items.map((x) => (
                          <tr key={x.bubble_id} {...rowProps(x.bubble_id)}>
                            <td>{(result.units.find((u) => u.id === x.bubble_id)?.order ?? 0) + 1}</td>
                            <td>{PROBE_KO[x.kind]}</td>
                            <td className="pre">
                              <span className="muted">{x.original}</span>
                              {"\n"}→ {x.corrupted}
                            </td>
                            <td className={x.caught ? "" : "warn-text"}>{x.caught ? `잡음 (${x.categories.join(", ")}) · ${x.score}점` : "놓침 · 100점"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </>
                ) : (
                  !onProbe && <span className="muted"> 이 결과에는 검사 기록이 없습니다.</span>
                )}
              </div>
              <p className="small muted">
                점수 = 100 − 10 × Σ심각도 가중치 (minor 1 · major 5 · critical 10), 말풍선별 0점 하한. &lsquo;규칙&rsquo; 표시는 LLM 이 아닌 결정적 검사
                결과입니다.
              </p>
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>원문 → 번역</th>
                    <th>점수</th>
                    <th>오류</th>
                  </tr>
                </thead>
                <tbody>
                  {A.translations.map((t, i) => {
                    const ev = evA.get(t.bubble_id);
                    return (
                      <tr key={t.bubble_id} {...rowProps(t.bubble_id)}>
                        <td>{i + 1}</td>
                        <td className="pre">
                          <div className="muted">{t.source}</div>
                          {t.translation}
                        </td>
                        <td>
                          <span className={`score ${scoreClass(ev?.score)}`}>{ev?.score ?? "—"}</span>
                        </td>
                        <td>
                          <Errors ev={ev} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}

          {tab === "compare" && A && B && (
            <>
              <div className="cards">
                <ScoreCard v={A} refItems={ref} />
                <ScoreCard v={B} refItems={ref} />
              </div>
              {result.pairwise ? (
                <div className="notice-box small">
                  <strong>짝 비교</strong> — 절대 점수는 괜찮은 번역 둘을 모두 100점 근처에 놓아 차이를 가르지 못합니다. 그래서 번역문이 다른 줄만 골라, 같은 Judge 가 두
                  번역을 나란히 놓고 고르게 했습니다(어느 쪽이 A 인지는 줄마다 섞어서 숨김).
                  <p>
                    번역이 다른 {result.pairwise.items.filter((x) => !x.dupOf).length}줄 중 <strong>A 가 나음 {pw("A")}</strong> · <strong>B 가 나음 {pw("B")}</strong> · 차이 없음 {pw("tie")}
                    <span className="muted"> · 번역문이 같은 줄 {result.pairwise.same} · Judge: {result.pairwise.judge.model}</span>
                  </p>
                  {result.pairwise.items.some((x) => x.basis) && (
                    <p>
                      이긴 근거 — A: {basisText("A")} / B: {basisText("B")}
                      <br />
                      <span className="muted">
                        &lsquo;말투 준수&rsquo;는 등록부에 고정된 말투를 따랐다는 뜻입니다. 그 말투도 이 파이프라인이 정한 것이라, 번역이 더 낫다는 독립된 근거로 세지 않고 따로
                        적습니다.
                      </span>
                    </p>
                  )}
                </div>
              ) : (
                <p className="small muted">
                  짝 비교는 평소 실행에 들어가지 않는 점검 호출입니다. 절대 점수가 비슷해 차이가 안 보일 때, 번역이 다른 줄을 같은 Judge 가 나란히 놓고 고르게 합니다.{" "}
                  {onPairwise && (
                    <button disabled={busy} onClick={onPairwise}>
                      짝 비교 실행
                    </button>
                  )}
                </p>
              )}
              {consistencyRows && (
                <div className="notice-box small">
                  <strong>반복 일관성 점검</strong> — 같은 설정으로 번역만 다시 돌려, 본 실행까지 {consistencyRows.lineStats[0]?.runs}번의 결과를 나란히 놓았습니다. 한 번의 실행에서는 두
                  설정이 우연히 같은 말투를 고를 수 있어서, 인물이 실행마다 같은 사람처럼 말하는지는 반복해야 보입니다. 판정이 아니라 세기입니다.
                  <p>
                    {consistencyRows.lineStats.map((s) => (
                      <span key={s.label}>
                        <strong>{s.label}</strong>: 대사 {s.lines}줄 중 {s.same}줄이 {s.runs}번 모두 같은 번역{" "}
                      </span>
                    ))}
                    <span className="muted">(번역문이 달라도 말투는 같을 수 있습니다. 아래 표가 말투입니다.)</span>
                  </p>
                  {consistencyRows.chars.length > 0 && (
                    <table className="mini">
                      <thead>
                        <tr>
                          <th>인물 (대사 수)</th>
                          {consistencyRows.chars[0].per.map((p) => (
                            <th key={p.label}>{p.label}: 실행별 말투 표지</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {consistencyRows.chars.map(({ c, lines, per }) => (
                          <tr key={c.id}>
                            <td>
                              {castLabel(c)} ({lines})
                            </td>
                            {per.map((p) => (
                              <td key={p.label} style={{ textAlign: "left" }}>
                                <strong>
                                  {p.counts.length}번 중 {p.top}번 같은 꼴
                                </strong>
                                {p.mixedRuns > 0 && <strong> · 한 실행 안에서 섞임 {p.mixedRuns}번</strong>}
                                {p.counts.map((x, i) => (
                                  <div key={i} className="muted">
                                    {i + 1}) {formsText(x)}
                                  </div>
                                ))}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  <span className="muted">&lsquo;같은 꼴&rsquo;은 쓰인 일인칭·호칭·어미 계열의 종류가 같다는 뜻입니다(횟수는 보지 않음). 표지 목록에 없는 어미는 세지 않습니다.</span>
                </div>
              )}
              {voiceRows.length > 0 && (
                <div className="notice-box small">
                  <strong>인물별 말투 표지</strong> — 짝 비교는 한 줄씩 보기 때문에 같은 인물의 말투가 줄마다 흔들리는지는 세지 못합니다. 아래는 대사가 2줄 이상인 인물에게 두
                  번역이 쓴 일인칭·호칭·문장 끝 어미를 센 것입니다. 판정이 아니라 세기이고, 낱말 목록이 있는 언어(지금은 일본어·한국어)에서만 나옵니다.
                  <table className="mini">
                    <thead>
                      <tr>
                        <th>인물 (대사 수)</th>
                        <th>등록부 말투</th>
                        <th>A{A.config.useSpeakers ? "" : " (화자 정보 없음)"}</th>
                        <th>B{B.config.useSpeakers ? "" : " (화자 정보 없음)"}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {voiceRows.map(({ c, a, b }) => (
                        <tr key={c.id}>
                          <td>
                            {castLabel(c)} ({a.lines})
                          </td>
                          <td style={{ textAlign: "left" }}>
                            {c.voice?.outer ? voicePattern(c.voice.outer) : <span className="muted">없음</span>}
                            {c.voice?.provisional && <span className="muted"> (임시)</span>}
                          </td>
                          <td style={{ textAlign: "left" }}>
                            {formsText(a)}
                            {a.mixed && <strong> · 섞임</strong>}
                          </td>
                          <td style={{ textAlign: "left" }}>
                            {formsText(b)}
                            {b.mixed && <strong> · 섞임</strong>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <span className="muted">
                    한 번의 실행에서는 B 도 원문만 보고 같은 말투를 고를 때가 있습니다. 화자 단계의 효과는 실행·쪽이 달라도 같은 꼴이 유지되는지로 봐야 합니다: 사이드바의 [반복
                    일관성 점검]이 번역을 여러 번 돌려 그걸 셉니다.
                  </span>
                </div>
              )}
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>원문</th>
                    <th>A</th>
                    <th>B</th>
                  </tr>
                </thead>
                <tbody>
                  {A.translations.map((ta, i) => {
                    const tb = trB.get(ta.bubble_id);
                    const d = diffChars(ta.translation, tb?.translation ?? "");
                    const ea = evA.get(ta.bubble_id);
                    const eb = evB.get(ta.bubble_id);
                    const same = ta.translation === tb?.translation;
                    const pwi = result.pairwise?.items.find((x) => x.bubble_id === ta.bubble_id);
                    return (
                      <tr key={ta.bubble_id} {...rowProps(ta.bubble_id)}>
                        <td>{i + 1}</td>
                        <td className="pre muted">{ta.source}</td>
                        {[
                          { parts: d.a, ev: ea, other: eb },
                          { parts: d.b, ev: eb, other: ea },
                        ].map((c, k) => (
                          <td key={k} className={`pre ${(c.ev && c.other && c.ev.score > c.other.score) || pwi?.winner === (k ? "B" : "A") ? "win" : ""}`}>
                            {same ? c.parts.map((p) => p.text).join("") : <Diff parts={c.parts} />}
                            {pwi?.winner === (k ? "B" : "A") && <div className="small ok">짝 비교에서 나음 — {pwi.reason}</div>}
                            {pwi?.winner === "tie" && k === 0 && <div className="small muted">짝 비교: 차이 없음 — {pwi.reason}</div>}
                            <div>
                              {c.ev && <span className={`score ${scoreClass(c.ev.score)}`}>{c.ev.score}</span>}
                              {c.ev?.errors.map((e, j) => (
                                <span key={j} className={`sev ${e.severity}`} title={e.explanation}>
                                  {CATEGORY_KO[e.category]}
                                </span>
                              ))}
                            </div>
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}

          {tab === "cost" && (
            <>
              <table>
                <thead>
                  <tr>
                    <th>구분</th>
                    <th>단계</th>
                    <th>지연</th>
                    <th>호출</th>
                    <th>입력 토큰</th>
                    <th>출력 토큰</th>
                    <th>추정 비용</th>
                  </tr>
                </thead>
                <tbody>
                  {allTimings.map(({ label, t }, i) => (
                    <tr key={i}>
                      <td>{label}</td>
                      <td>{STAGE_KO[t.stage]}</td>
                      <td>{fmtMs(t.latencyMs)}</td>
                      <td>{t.calls}</td>
                      <td>{t.inputTokens.toLocaleString()}</td>
                      <td>{t.outputTokens.toLocaleString()}</td>
                      <td>{t.calls ? fmtUsd(t.costUsd) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="small muted">
                지연은 단계의 벽시계 시간(병렬 호출 포함)입니다. 비용은 설정의 토큰 단가로 계산한 추정치이며, 단가를 모르는 모델은 &lsquo;—&rsquo;로
                표시됩니다. 검출 서버 내부 시간: 추론 {result.detection.timing_ms.inference}ms · 병합 {result.detection.timing_ms.merge}ms.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
