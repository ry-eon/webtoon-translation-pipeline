"use client";

import { useState } from "react";
import { buildPrompt, defaultTemplate, PLACEHOLDERS } from "@/lib/prompts";
import type { PipelineOptions, PromptStage, Settings } from "@/lib/types";

export type StepId = "detect" | "order" | "ocr" | "scene" | "translate" | "judge";

const TITLE: Record<StepId, string> = {
  detect: "1. 검출",
  order: "2. 묶기 · 읽는 순서",
  ocr: "3. OCR",
  scene: "4. 화자 · 캐릭터",
  translate: "5. 번역",
  judge: "6. 평가 (Judge)",
};

/** 코드가 실제로 하는 순서. 값이 들어간 항목은 아래 '절차 설정'에서 바꿀 수 있다 */
function procedure(id: StepId, o: PipelineOptions): string[] {
  switch (id) {
    case "detect":
      return [
        `이미지를 세로로 타일로 자른다 (타일 높이 = 폭 × ${o.tileRatio}, 겹침 ${Math.round(o.overlap * 100)}%)`,
        `타일마다 RT-DETR-v2 로 bubble / text_bubble / text_free 박스를 찾는다 (confidence ${o.conf} 이상)`,
        "타일 경계에서 잘린 조각은 합치고, 겹치는 박스는 클래스별 NMS 로 하나만 남긴다",
      ];
    case "order":
      return [
        "말풍선 외곽(bubble)과 그 안의 텍스트(text_bubble)를 짝지어 번역 단위 하나로 묶는다",
        "박스가 없는 세로 빈틈에서 이미지를 구간(컷 묶음)으로 나눈다",
        `구간 안에서 세로로 겹치는 박스를 한 줄로 보고, 줄 안에서는 ${o.readingDirection === "ltr" ? "왼쪽 → 오른쪽" : "오른쪽 → 왼쪽"}으로 정렬한다`,
        o.vlmOrderFix
          ? "배치가 애매한 구간만 번호를 그린 이미지를 VLM 에 보여 순서를 고친다 (모든 번호가 한 번씩 나올 때만 채택)"
          : "VLM 보정은 꺼져 있어 좌표 순서를 그대로 쓴다",
      ];
    case "ocr":
      return [
        `번역 단위마다 말풍선 영역을 잘라 ${o.ocrBatchSize}개씩 묶어 VLM 에 보낸다`,
        "원문과 유형(대사 / 나레이션 / 효과음 / 기타 / 없음)을 받는다",
"한 영역에 글 덩어리가 여럿이면(붙은 말풍선, 모양이 다른 두 부분) 덩어리마다 번역 단위로 나눈다. 검출기가 같은 그림을 하나로도 둘로도 잡기 때문이다",
                "'없음'으로 판정된 영역은 검출 오탐으로 보고 제외한다",
        o.ocrCrossCheck ? "Judge 모델로 한 번 더 읽어 두 판독이 다른 말풍선을 표시한다 (두 모델이 같으면 건너뜀)" : "교차 확인은 꺼져 있다",
      ];
    case "scene":
      return o.sceneAnalysis
        ? [
            "① 인물 찾기: 구간 이미지와 등록부의 기준 이미지만 VLM 에 보낸다 (대사는 주지 않는다). 인물마다 위치와, 등록부의 누구인지(또는 새 인물인지)를 받는다",
            "새 인물은 등록하면서 그 영역을 잘라 기준 이미지로 저장한다. 닮았지만 확신이 없으면 새 인물로 두고 '확인 필요'로 표시한다",
            "② 화자 지정: 말풍선 번호(빨강)와 인물 위치(파랑)를 그린 이미지에 원문을 붙여 보낸다. 말풍선 꼬리·위치로 화자를 정하고 근거를 남긴다 (모르면 비워 둔다)",
            "같은 호출에서 종류(말·속마음·내레이션·효과음·시스템 창)를 확정하고, 대사에 근거가 있는 이름만 붙인다",
            "③ 말투 고정: 말투가 아직 없는 인물만, 쌓인 대사에서 겉말투·속말투·상대별 말투를 정해 등록부에 저장한다 (번역 모델 사용). 이후에는 다시 뽑지 않는다",
            "작품을 고르지 않았으면 같은 절차를 저장 없이 이 이미지 안에서만 돌린다. 여기서 고칠 수 있는 프롬프트는 ②의 것이다",
            "박스 밖에 있는 텍스트를 보고하게 해 검출 누락 후보로 올린다",
          ]
        : ["이 단계는 꺼져 있다. 번역과 평가는 화자 정보 없이 진행된다"];
    case "translate":
      return [
        "구간 단위로 번역한다 (말풍선 하나씩이 아니라 한 장면을 한 번에)",
        `입력: 대사 목록 + 이전 대사 ${o.contextN}개` +
          (o.useImageInTranslation ? " + 구간 이미지" : "") +
          (o.sceneAnalysis ? " + 화자·청자 태그와 등장인물 설명" : "") +
          (o.useGlossary ? " + 용어집" : ""),
        "말풍선 id 별 번역과 역주를 JSON 으로 받는다",
      ];
    case "judge":
      return [
        `원문 · 번역 · 말풍선 크기 · 길이 비율${o.useImageInJudge ? " · 구간 이미지" : ""}를 Judge 모델에 보낸다`,
        "오류마다 유형(정확성·유창성·용어·스타일·현지화·길이), 심각도, 근거 구절을 받는다",
        "규칙 검사(용어집 위반, 빈 번역)를 더한다",
        "말풍선 점수 = 100 − 10 × (minor 1 · major 5 · critical 10 의 합), 컷 점수 = 말풍선 평균",
        o.judgeRuns > 1 ? `${o.judgeRuns}회 반복해 점수 편차를 잰다` : "1회만 평가한다 (편차는 재지 않음)",
      ];
  }
}

const PROMPT_OF: Record<StepId, PromptStage | null> = {
  detect: null,
  order: "order",
  ocr: "ocr",
  scene: "scene",
  translate: "translate",
  judge: "judge",
};

/** 한 단계의 작업 절차·절차 설정·프롬프트를 보고 고치는 창 */
export default function StageEditor({
  step,
  settings,
  onChange,
  onClose,
  canRerun,
  onRerun,
}: {
  step: StepId;
  settings: Settings;
  onChange: (s: Settings) => void;
  onClose: () => void;
  /** 번역 결과가 있어서 번역·평가만 다시 돌릴 수 있는가 */
  canRerun: boolean;
  onRerun: () => void;
}) {
  const o = settings.options;
  const set = (patch: Partial<PipelineOptions>) => onChange({ ...settings, options: { ...o, ...patch } });
  const ps = PROMPT_OF[step];
  const flags =
    step === "judge" ? { hasImage: o.useImageInJudge, hasSpeakers: o.sceneAnalysis } : { hasImage: o.useImageInTranslation, hasSpeakers: o.sceneAnalysis };
  const def = ps ? defaultTemplate(ps, flags) : "";
  const override = ps ? o.prompts?.[ps] : undefined;
  const edited = !!override?.trim() && override !== def;
  const [preview, setPreview] = useState(false);
  const setPrompt = (text: string | undefined) => {
    if (!ps) return;
    const prompts = { ...o.prompts };
    if (text == null || text === def) delete prompts[ps];
    else prompts[ps] = text;
    set({ prompts });
  };
  const num = (key: keyof PipelineOptions, label: string, min: number, max: number, stepBy = 1) => (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        step={stepBy}
        value={o[key] as number}
        onChange={(e) => set({ [key]: Math.min(max, Math.max(min, Number(e.target.value))) } as Partial<PipelineOptions>)}
      />
    </label>
  );
  const chk = (key: keyof PipelineOptions, label: string) => (
    <label className="check">
      <input type="checkbox" checked={o[key] as boolean} onChange={(e) => set({ [key]: e.target.checked } as Partial<PipelineOptions>)} />
      {label}
    </label>
  );
  const missingJson = ps && edited && !/json/i.test(override!);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal stage-editor" role="dialog" aria-label={`${TITLE[step]} 단계 설정`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <strong>{TITLE[step]}</strong>
          <span className="notice">여기서 바꾼 값은 다음 실행부터 적용되고, 설정 내보내기 파일에도 들어갑니다.</span>
          <button className="icon" onClick={onClose} aria-label="닫기">
            ✕
          </button>
        </div>
        <div className="stage-body">
          <section>
            <h3>작업 절차</h3>
            <ol className="proc">
              {procedure(step, o).map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ol>
          </section>

          <section>
            <h3>절차 설정</h3>
            <div className="grid2">
              {step === "detect" && (
                <>
                  {num("conf", "confidence 임계값 (낮추면 더 많이 잡고 오탐도 늘어남)", 0.05, 0.95, 0.05)}
                  {num("overlap", "타일 겹침 비율", 0, 0.5, 0.05)}
                  {num("tileRatio", "타일 높이 ÷ 폭", 0.5, 3, 0.1)}
                  <label className="field">
                    <span>검출 서버 주소</span>
                    <input value={settings.detectorUrl} onChange={(e) => onChange({ ...settings, detectorUrl: e.target.value })} />
                  </label>
                </>
              )}
              {step === "order" && (
                <>
                  <label className="field">
                    <span>컷 안에서 읽는 방향</span>
                    <select value={o.readingDirection} onChange={(e) => set({ readingDirection: e.target.value as "ltr" | "rtl" })}>
                      <option value="ltr">왼쪽 → 오른쪽 (웹툰·서양 만화)</option>
                      <option value="rtl">오른쪽 → 왼쪽 (일본 만화)</option>
                    </select>
                  </label>
                  {chk("vlmOrderFix", "애매한 구간은 VLM 으로 순서 보정")}
                </>
              )}
              {step === "ocr" && (
                <>
                  {num("ocrBatchSize", "한 번에 보내는 말풍선 수", 1, 20)}
                  {chk("ocrCrossCheck", "Judge 모델로 교차 확인")}
                </>
              )}
              {step === "scene" && (
                <>
                  {chk("sceneAnalysis", "이 단계 사용 (화자·등장인물 식별)")}
                  {chk("recoverMissedText", "검출이 놓친 텍스트를 VLM 이 찾으면 번역 단위로 추가")}
                  <label className="field wide">
                    <span>캐릭터 메모 (이름·말투 — 화자 식별, 번역, 평가에 함께 전달)</span>
                    <textarea rows={3} value={o.characterNotes} onChange={(e) => set({ characterNotes: e.target.value })} />
                  </label>
                </>
              )}
              {step === "translate" && (
                <>
                  {num("contextN", "맥락으로 주는 이전 대사 수", 0, 50)}
                  {chk("useImageInTranslation", "구간 이미지를 함께 보냄")}
                  {chk("useGlossary", "용어집 사용 (용어는 ⚙️ 설정에서 편집)")}
                  <label className="field">
                    <span>효과음 처리</span>
                    <select value={o.sfxPolicy ?? "translate"} onChange={(e) => set({ sfxPolicy: e.target.value as "translate" | "keep" | "skip" })}>
                      <option value="translate">번역한다 (번역 언어의 의성어로)</option>
                      <option value="keep">원문 그대로 둔다 (그림의 일부로 취급)</option>
                      <option value="skip">번역 대상에서 뺀다</option>
                    </select>
                  </label>
                  <label className="field wide">
                    <span>추가 지시 (프롬프트 끝에 붙는 한두 줄 — 전체를 고치지 않고 가설만 시험할 때)</span>
                    <textarea rows={2} value={o.extraTranslationPrompt} onChange={(e) => set({ extraTranslationPrompt: e.target.value })} />
                  </label>
                </>
              )}
              {step === "judge" && (
                <>
                  {num("judgeRuns", "반복 횟수 (2 이상이면 점수 편차 측정)", 1, 3)}
                  {chk("useImageInJudge", "구간 이미지를 함께 보냄")}
                </>
              )}
            </div>
            <p className="hint">모델은 ⚙️ 설정 → 단계별 모델에서 바꿉니다.</p>
          </section>

          {ps ? (
            <section>
              <h3>
                프롬프트 (system) {edited ? <span className="tag warn">수정됨</span> : <span className="tag">기본값</span>}
              </h3>
              <p className="hint">
                {PLACEHOLDERS[ps].map((p) => (
                  <span key={p.key} className="ph">
                    <code>{`{{${p.key}}}`}</code> {p.desc}
                  </span>
                ))}
              </p>
              <textarea
                className="prompt mono"
                rows={16}
                spellCheck={false}
                value={preview ? buildPrompt(ps, { direction: o.direction, readingDirection: o.readingDirection, glossary: o.useGlossary ? o.glossary : [], characterNotes: o.characterNotes, extra: o.extraTranslationPrompt, ...flags }, override) : (override ?? def)}
                readOnly={preview}
                onChange={(e) => setPrompt(e.target.value)}
                aria-label="system 프롬프트"
              />
              {missingJson && (
                <p className="warn-text small">
                  출력 형식(JSON) 안내가 빠진 것 같습니다. 코드는 마지막 줄의 JSON 형식을 그대로 파싱하므로, 형식이 바뀌면 이 단계가 실패합니다.
                </p>
              )}
              <div className="row">
                <label className="check">
                  <input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} />
                  값을 채운 최종 프롬프트 보기
                </label>
                <span className="grow" />
                <button disabled={!edited} onClick={() => setPrompt(undefined)}>
                  기본값으로 되돌리기
                </button>
                {(step === "translate" || step === "judge") && (
                  <button className="primary" disabled={!canRerun} onClick={onRerun} title={canRerun ? "" : "먼저 한 번 실행해야 합니다"}>
                    이 프롬프트로 번역·평가만 다시 실행
                  </button>
                )}
              </div>
              <p className="hint">
                마지막의 &ldquo;Return only JSON …&rdquo; 줄은 코드가 파싱하는 출력 형식이라 그대로 두어야 합니다.
                {(step === "translate" || step === "judge") &&
                  " 이미지·화자 관련 문장은 현재 설정 기준으로 들어가 있어, 수정본을 쓰는 동안에는 그 옵션을 바꿔도 문장이 자동으로 바뀌지 않습니다."}
                {step !== "translate" && step !== "judge" && " 이 단계의 프롬프트를 바꾼 뒤에는 [실행]으로 처음부터 다시 돌려야 반영됩니다."}
              </p>
            </section>
          ) : (
            <section>
              <h3>프롬프트</h3>
              <p className="muted">이 단계는 검출 모델(RT-DETR-v2)만 쓰고 LLM 을 부르지 않아 프롬프트가 없습니다.</p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
