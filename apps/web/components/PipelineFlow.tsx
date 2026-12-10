"use client";

import { useMemo } from "react";
import { diagnose, probeTooSmall } from "@/lib/diagnostics";
import type { DiagStage, Progress, RunResult, Settings, StageTiming } from "@/lib/types";
import type { Tab } from "./ResultView";

import type { StepId } from "./StageEditor";

const PROMPT_KEY = { order: "order", ocr: "ocr", scene: "scene", translate: "translate", judge: "judge" } as const;
type Status = "done" | "running" | "wait" | "key" | "off" | "error";

const STATUS_KO: Record<Status, string> = {
  done: "완료",
  running: "실행 중",
  wait: "대기",
  key: "키 필요",
  off: "꺼짐",
  error: "실패",
};

/** 진행 상황의 단계 → 표시줄의 단계 */
const PROGRESS_STEP: Partial<Record<Progress["stage"], StepId>> = {
  detect: "detect",
  ocr: "ocr",
  verify: "ocr",
  order: "order",
  scene: "scene",
  voice: "scene",
  translate: "translate",
  judge: "judge",
};

const SFX_KO = { translate: "번역", keep: "원문 유지", skip: "제외" } as const;
const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

/**
 * 파이프라인 단계 표시줄. 실행 전에도 항상 보이며, 단계마다
 * 무엇이 들어가서 무엇이 나오는지 · 상태 · 결과 요약 · 의심 신호 개수를 보여준다.
 */
export default function PipelineFlow({
  result,
  progress,
  running,
  settings,
  hasKeys,
  tab,
  onTab,
  onEdit,
  onRun,
}: {
  result: RunResult | null;
  progress: Progress | null;
  running: boolean;
  settings: Settings;
  hasKeys: boolean;
  tab: Tab;
  onTab: (t: Tab) => void;
  /** 단계의 절차·프롬프트 편집 창 열기. 없으면 편집 버튼을 숨긴다 */
  onEdit?: (s: StepId) => void;
  /** 한 단계만(only) 또는 그 단계부터 끝까지 실행. 없으면 실행 버튼을 숨긴다 */
  onRun?: (s: StepId, only: boolean) => void;
}) {
  const findings = useMemo(() => (result ? diagnose(result) : []), [result]);
  const warns = (s: DiagStage) => findings.filter((f) => f.stage === s && f.level === "warn").length;
  const A = result?.variants[0];
  const timings: StageTiming[] = [...(result?.baseTimings ?? []), ...(A?.timings ?? [])];
  const ms = (...stages: StageTiming["stage"][]) => {
    const t = timings.filter((x) => stages.includes(x.stage));
    return t.length ? fmtMs(t.reduce((s, x) => s + x.latencyMs, 0)) : null;
  };

  const hasDetect = !!result;
  const hasOcr = !!result && result.ocr.length > 0;
  const hasTr = !!A && A.translations.length > 0;
  const hasEval = !!A?.evaluation;
  const active = running && progress ? PROGRESS_STEP[progress.stage] : undefined;
  const failedAt = !running && progress?.stage === "error";
  const o = settings.options;

  const status = (id: StepId, done: boolean, needsKey = true): Status => {
    if (active === id) return "running";
    if (done) return "done";
    if (id === "scene" && !o.sceneAnalysis) return "off";
    if (needsKey && !hasKeys) return "key";
    return "wait";
  };

  const trFailed = A?.translations.filter((t) => t.failed).length ?? 0;
  const sfxCount = result?.ocr.filter((x) => x.type === "sfx").length ?? 0;
  const speakerLines = result?.ocr.filter((x) => x.type === "dialogue" || x.type === "thought") ?? [];
  const steps: {
    id: StepId;
    title: string;
    tool: string;
    io: string;
    status: Status;
    summary: string | null;
    time: string | null;
    warn: number;
    tab: Tab | null;
  }[] = [
    {
      id: "detect",
      title: "검출",
      tool: "RT-DETR-v2 · 키 불필요",
      io: "이미지 → 말풍선·텍스트 박스",
      status: status("detect", hasDetect, false),
      summary: result
        ? `타일 ${result.detection.tiles.length}개 · 박스 ${result.detection.stats.raw_boxes} → ${result.detection.stats.merged_boxes}개`
        : null,
      time: ms("detect"),
      warn: warns("detect"),
      tab: hasDetect ? "detect" : null,
    },
    {
      id: "order",
      title: "묶기 · 읽는 순서",
      tool: o.vlmOrderFix ? "좌표 규칙 + VLM 보정" : "좌표 규칙",
      io: "박스 → 번역 단위 · 구간 · 순서",
      status: status("order", hasDetect, false),
      summary: result
        ? `단위 ${result.units.length}개 · 구간 ${result.segments.length}개 (애매 ${result.segments.filter((s) => s.ambiguous).length})` +
          (hasOcr ? ` · VLM 이동 ${result.units.filter((u) => u.orderSource === "vlm" && u.geoOrder !== u.order).length}` : "") +
          (result.truth?.order?.pairs ? ` · 읽는 순서 정답 일치 ${Math.round(result.truth.order.geo * 100)}→${Math.round(result.truth.order.final * 100)}%` : "")
        : null,
      time: ms("order"),
      warn: warns("order"),
      tab: hasDetect ? "ocr" : null,
    },
    {
      id: "ocr",
      title: "OCR",
      tool: settings.stages.ocr.model || "모델 미지정",
      io: "단위별 crop → 원문 · 유형",
      status: status("ocr", hasOcr),
      summary: hasOcr
        ? `${result!.ocr.length}개 판독 · 제외 ${result!.dropped?.length ?? 0}` + (result!.units.some((u) => u.split) ? ` · 나눔 ${result!.units.filter((u) => u.split).length}` : "") + (result!.units.some((u) => u.recovered) ? ` · VLM 보완 ${result!.units.filter((u) => u.recovered).length}` : "") + (result!.truth ? ` · 오류율 ${(result!.truth.cer * 100).toFixed(1)}%` : "")
        : null,
      time: ms("ocr", "verify"),
      warn: warns("ocr"),
      tab: hasDetect ? "ocr" : null,
    },
    {
      id: "scene",
      title: "화자 · 캐릭터",
      tool: settings.stages.ocr.model || "모델 미지정",
      io: "구간 이미지 + 기준 이미지 → 인물 위치 → 화자 · 말투",
      status: status("scene", hasOcr && (result!.cast?.length ?? 0) > 0),
      summary:
        hasOcr && result!.cast?.length
          ? `등장인물 ${result!.cast.length}명 · 화자 ${speakerLines.filter((x) => x.speaker).length}/${speakerLines.length}` + (result!.cast.some((c) => c.tentative) ? ` · 확인 필요 ${result!.cast.filter((c) => c.tentative).length}` : "")
          : null,
      time: ms("scene", "voice"),
      warn: warns("speaker"),
      tab: result?.cast?.length ? "cast" : null,
    },
    {
      id: "translate",
      title: "번역",
      tool: settings.stages.translate.model || "모델 미지정",
      io: "원문 + 이미지 · 이전 대사 · 화자 · 용어집 → 번역",
      status: status("translate", hasTr),
      summary: hasTr
        ? `${A!.translations.filter((t) => !t.skipped && !t.failed).length}개 번역${result!.variants.length > 1 ? " · A/B" : ""}` +
          (trFailed ? ` · 실패 ${trFailed}줄` : "") +
          (sfxCount ? ` · 효과음 ${sfxCount}개 ${SFX_KO[A!.translations.some((t) => t.skipped === "sfx_keep") ? "keep" : A!.translations.some((t) => t.skipped === "sfx_skip") ? "skip" : "translate"]}` : "")
        : hasOcr && sfxCount
          ? `효과음 ${sfxCount}개: ${SFX_KO[o.sfxPolicy ?? "translate"]} 예정`
          : null,
      time: ms("translate"),
      warn: warns("translate"),
      tab: hasTr ? (result!.variants.length > 1 ? "compare" : "translate") : null,
    },
    {
      id: "judge",
      title: "평가 (Judge)",
      tool: settings.stages.judge.model || "모델 미지정",
      io: "원문 + 번역 → 오류 목록 · 점수",
      status: status("judge", hasEval),
      summary: hasEval
        ? `점수 ${A!.evaluation!.pageScore} · 감점 ${A!.evaluation!.totalPenalty}` +
          // 점검 실행을 돌렸을 때만 붙는다 (평소 실행에는 없다)
          (result!.judgeProbe || result!.pairwise ? " · 점검:" : "") +
          (result!.judgeProbe && !probeTooSmall(result!.judgeProbe) ? ` 주입 오류 ${result!.judgeProbe.items.filter((x) => x.caught).length}/${result!.judgeProbe.items.length} 검출` : "") +
          (result!.pairwise ? ` 짝 비교 A ${result!.pairwise.items.filter((x) => x.winner === "A" && !x.dupOf).length} : B ${result!.pairwise.items.filter((x) => x.winner === "B" && !x.dupOf).length}` : "")
        : null,
      time: ms("judge"),
      warn: warns("judge"),
      tab: hasEval ? "judge" : null,
    },
  ];

  // 실패했으면: 끝난 단계 다음의 첫 단계를 실패로 표시
  if (failedAt) {
    const firstOpen = steps.find((s) => s.status !== "done" && s.status !== "off");
    if (firstOpen && progress?.message !== "중단됨") firstOpen.status = "error";
  }
  // 번역 호출이 실패한 줄이 있으면 번역 단계는 '완료'가 아니다
  if (trFailed && !running) steps.find((s) => s.id === "translate")!.status = "error";

  // 단계별 실행 조건: 바로 앞 단계의 출력이 있어야 한다
  const ready: Record<StepId, string | null> = {
    detect: null,
    order: hasDetect ? null : "검출 결과가 필요합니다",
    ocr: hasDetect ? null : "검출 결과가 필요합니다",
    scene: hasOcr ? null : "OCR 결과가 필요합니다",
    translate: hasOcr ? null : "OCR 결과가 필요합니다",
    judge: hasTr ? null : "번역 결과가 필요합니다",
  };
  const blocked = (id: StepId) => (running ? "실행 중입니다" : id !== "detect" && !hasKeys ? "API 키가 필요합니다" : ready[id]);

  return (
    <nav className="flow" aria-label="파이프라인 단계">
      {steps.map((s, i) => (
        <div key={s.id} className={`step ${s.status} ${s.tab && s.tab === tab && result ? "current" : ""}`}>
          <button
            className="step-main"
            disabled={!s.tab}
            onClick={() => s.tab && onTab(s.tab)}
            title={s.tab ? "눌러서 이 단계의 결과 보기" : "아직 결과가 없습니다"}
          >
            <span className="step-head">
              <span className="num">{i + 1}</span>
              <strong>{s.title}</strong>
              <span className={`st ${s.status}`}>{STATUS_KO[s.status]}</span>
            </span>
            <span className="io">{s.io}</span>
            <span className="tool mono">{s.tool}</span>
            <span className="sum">
              {s.status === "running" && progress
                ? `${progress.message}${progress.total ? ` ${progress.done}/${progress.total}` : ""}`
                : (s.summary ?? "—")}
            </span>
            <span className="foot">
              {s.time && <span className="muted">{s.time}</span>}
              {s.warn > 0 && <span className="warn-text">의심 신호 {s.warn}</span>}
            </span>
          </button>
          {onRun && (
            <span className="step-run">
              <button disabled={!!blocked(s.id)} title={blocked(s.id) ?? "이 단계만 다시 실행 (뒤 단계 결과는 지워집니다)"} onClick={() => onRun(s.id, true)}>
                ▶ 이 단계만
              </button>
              {s.id !== "judge" && (
                <button disabled={!!blocked(s.id)} title={blocked(s.id) ?? "이 단계부터 끝까지 실행"} onClick={() => onRun(s.id, false)}>
                  ▶ 여기부터
                </button>
              )}
            </span>
          )}
          {onEdit && (
            <button className="step-edit" onClick={() => onEdit(s.id)}>
              절차 · 프롬프트{s.id !== "detect" && o.prompts?.[PROMPT_KEY[s.id]]?.trim() ? " (수정됨)" : ""}
            </button>
          )}
        </div>
      ))}
    </nav>
  );
}
