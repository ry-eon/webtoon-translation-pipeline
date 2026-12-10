"use client";

import { useRef, useState } from "react";
import { listModels, PROVIDER_LABEL, type ModelInfo } from "@/lib/providers";
import { clearKeys, defaultSettings, importSettings, priceOf, PROVIDERS, stripKeys } from "@/lib/settings";
import type { ProviderId, Settings, StageId, StageModel } from "@/lib/types";

type Section = "providers" | "models" | "pipeline" | "glossary" | "data";
const SECTIONS: { id: Section; label: string }[] = [
  { id: "providers", label: "제공자 · API 키" },
  { id: "models", label: "단계별 모델" },
  { id: "pipeline", label: "파이프라인" },
  { id: "glossary", label: "용어집 · 말투" },
  { id: "data", label: "가져오기 · 내보내기" },
];
const STAGE_LABEL: Record<StageId, { name: string; hint: string }> = {
  ocr: { name: "OCR (VLM)", hint: "이미지 입력을 지원하는 모델이어야 합니다. 읽는 순서 보정에도 사용됩니다." },
  translate: { name: "번역", hint: "컷 이미지를 맥락으로 쓰려면 이미지 입력 지원 모델을 고르세요." },
  judge: { name: "Judge (자동 평가)", hint: "번역 모델과 다른 모델을 권장합니다 (자기 평가 편향 방지)." },
};

export type ModelCache = Partial<Record<ProviderId, ModelInfo[]>>;

export function ModelPicker({
  value,
  onChange,
  models,
  idPrefix,
}: {
  value: StageModel;
  onChange: (m: StageModel) => void;
  models: ModelCache;
  idPrefix: string;
}) {
  const list = models[value.provider] ?? [];
  const listId = `${idPrefix}-models`;
  return (
    <div className="row">
      <select
        value={value.provider}
        onChange={(e) => onChange({ provider: e.target.value as ProviderId, model: "" })}
        aria-label="제공자"
      >
        {PROVIDERS.map((p) => (
          <option key={p} value={p}>
            {PROVIDER_LABEL[p]}
          </option>
        ))}
      </select>
      <input
        className="grow mono"
        list={listId}
        value={value.model}
        placeholder={list.length ? "모델 선택 또는 입력" : "모델 ID (연결 테스트를 하면 목록이 채워집니다)"}
        onChange={(e) => {
          const info = list.find((m) => m.id === e.target.value);
          onChange({
            provider: value.provider,
            model: e.target.value,
            priceIn: info?.priceIn,
            priceOut: info?.priceOut,
          });
        }}
        aria-label="모델"
      />
      <datalist id={listId}>
        {list.map((m) => (
          <option key={m.id} value={m.id} />
        ))}
      </datalist>
    </div>
  );
}

export default function SettingsModal({
  settings,
  onChange,
  onClose,
  models,
  setModels,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  onClose: () => void;
  models: ModelCache;
  setModels: (m: ModelCache) => void;
}) {
  const [section, setSection] = useState<Section>("providers");
  const [show, setShow] = useState<Partial<Record<ProviderId, boolean>>>({});
  const [test, setTest] = useState<Partial<Record<ProviderId | "detector", { ok: boolean; msg: string } | "…">>>({});
  const [excludeKeys, setExcludeKeys] = useState(true);
  const [ioMsg, setIoMsg] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const o = settings.options;

  const setProvider = (p: ProviderId, patch: Partial<Settings["providers"][ProviderId]>) =>
    onChange({ ...settings, providers: { ...settings.providers, [p]: { ...settings.providers[p], ...patch } } });
  const setOpt = (patch: Partial<Settings["options"]>) => onChange({ ...settings, options: { ...o, ...patch } });

  async function testProvider(p: ProviderId) {
    setTest((t) => ({ ...t, [p]: "…" }));
    try {
      const list = await listModels(p, settings.providers[p]);
      setModels({ ...models, [p]: list });
      setTest((t) => ({ ...t, [p]: { ok: true, msg: `연결됨 · 모델 ${list.length}개` } }));
    } catch (e) {
      setTest((t) => ({ ...t, [p]: { ok: false, msg: (e as Error).message } }));
    }
  }

  async function testDetector() {
    setTest((t) => ({ ...t, detector: "…" }));
    try {
      const res = await fetch(`${settings.detectorUrl.replace(/\/+$/, "")}/health`);
      const j = await res.json();
      setTest((t) => ({
        ...t,
        detector: { ok: !!j.ok, msg: `연결됨 · ${j.model} · 분당 ${j.limits?.rate_limit_per_min}회 제한` },
      }));
    } catch (e) {
      setTest((t) => ({ ...t, detector: { ok: false, msg: `연결 실패: ${(e as Error).message}` } }));
    }
  }

  function exportJson() {
    const data = excludeKeys ? stripKeys(settings) : settings;
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "webtoon-pipeline-settings.json";
    a.click();
    URL.revokeObjectURL(url);
  }

  const status = (k: ProviderId | "detector") => {
    const t = test[k];
    if (!t) return null;
    if (t === "…") return <span className="muted">확인 중…</span>;
    return <span className={t.ok ? "ok" : "err"}>{t.msg}</span>;
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="설정">
        <header className="modal-head">
          <strong>설정</strong>
          <span className="notice">🔒 API 키는 이 브라우저에만 저장되며 서버에 저장되지 않습니다</span>
          <button className="icon" onClick={onClose} aria-label="닫기">
            ✕
          </button>
        </header>
        <div className="modal-body">
          <nav className="settings-nav">
            {SECTIONS.map((s) => (
              <button key={s.id} className={section === s.id ? "active" : ""} onClick={() => setSection(s.id)}>
                {s.label}
              </button>
            ))}
          </nav>
          <div className="settings-content">
            {section === "providers" && (
              <>
                <p className="hint">
                  LLM 호출은 브라우저에서 제공자로 직접 나갑니다. CORS 로 막히는 경우에만 &lsquo;프록시 경유&rsquo;를 켜세요 — 그때도 키는
                  요청 헤더로 전달만 되고 서버에 저장·기록되지 않습니다.
                </p>
                {PROVIDERS.map((p) => {
                  const c = settings.providers[p];
                  return (
                    <section key={p} className="setting">
                      <h4>{PROVIDER_LABEL[p]}</h4>
                      {p === "custom" && (
                        <label className="field">
                          <span>Base URL</span>
                          <input
                            className="mono"
                            value={c.baseUrl}
                            onChange={(e) => setProvider(p, { baseUrl: e.target.value })}
                            placeholder="http://localhost:8000/v1"
                          />
                        </label>
                      )}
                      <label className="field" hidden={p === "claude-cli"}>
                        <span>API Key{p === "custom" && " (없으면 비워두기)"}</span>
                        <div className="row">
                          <input
                            className="grow mono"
                            type={show[p] ? "text" : "password"}
                            value={c.apiKey}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(e) => setProvider(p, { apiKey: e.target.value.trim() })}
                          />
                          <button onClick={() => setShow({ ...show, [p]: !show[p] })}>{show[p] ? "숨기기" : "보기"}</button>
                        </div>
                      </label>
                      <div className="row">
                        <button onClick={() => testProvider(p)}>연결 테스트</button>
                        {p !== "custom" && p !== "claude-cli" && (
                          <label className="check">
                            <input
                              type="checkbox"
                              checked={c.useProxy}
                              onChange={(e) => setProvider(p, { useProxy: e.target.checked })}
                            />
                            프록시 경유
                          </label>
                        )}
                        {status(p)}
                      </div>
                      {p === "claude-cli" && (
                        <p className="hint">
                          이 컴퓨터에 설치·로그인된 Claude Code(<code>claude</code> 명령)로 호출합니다. API 키가 필요 없고, 이 앱을 로컬에서 실행할 때만
                          동작합니다(배포된 사이트에서는 꺼져 있음). 사용량은 로그인한 Claude 계정에서 나가며, 화면의 비용은 API 정가로 환산한 값입니다.
                        </p>
                      )}
                      {p === "custom" && (
                        <p className="hint">
                          로컬 서버는 브라우저에서 직접 호출합니다. Ollama 는 <code>OLLAMA_ORIGINS</code>, vLLM 은{" "}
                          <code>--allowed-origins</code> 로 이 사이트의 출처를 허용해야 합니다.
                        </p>
                      )}
                    </section>
                  );
                })}
                <section className="setting">
                  <h4>키 보관</h4>
                  <div className="row">
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={settings.rememberKeys}
                        onChange={(e) => onChange({ ...settings, rememberKeys: e.target.checked })}
                      />
                      키 기억하기
                    </label>
                    <button
                      className="danger"
                      onClick={() => {
                        clearKeys();
                        const s = stripKeys(settings);
                        onChange(s);
                      }}
                    >
                      키 삭제
                    </button>
                  </div>
                  <p className="hint">
                    체크하면 localStorage 에 남고, 체크하지 않으면 이 탭을 닫을 때 사라집니다(sessionStorage). 공용 PC 에서는 체크하지
                    마세요.
                  </p>
                </section>
              </>
            )}

            {section === "models" && (
              <>
                {(Object.keys(STAGE_LABEL) as StageId[]).map((st) => {
                  const m = settings.stages[st];
                  const price = priceOf(m);
                  const set = (nm: StageModel) => onChange({ ...settings, stages: { ...settings.stages, [st]: nm } });
                  return (
                    <section key={st} className="setting">
                      <h4>{STAGE_LABEL[st].name}</h4>
                      <p className="hint">{STAGE_LABEL[st].hint}</p>
                      <ModelPicker value={m} onChange={set} models={models} idPrefix={`stage-${st}`} />
                      <div className="row small">
                        <span className="muted">가격 ($/1M 토큰)</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          className="num"
                          placeholder={price ? String(price.in) : "입력"}
                          value={m.priceIn ?? ""}
                          onChange={(e) => set({ ...m, priceIn: e.target.value === "" ? undefined : Number(e.target.value) })}
                          aria-label="입력 가격"
                        />
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          className="num"
                          placeholder={price ? String(price.out) : "출력"}
                          value={m.priceOut ?? ""}
                          onChange={(e) => set({ ...m, priceOut: e.target.value === "" ? undefined : Number(e.target.value) })}
                          aria-label="출력 가격"
                        />
                        <span className="muted">
                          {price ? "비용 추정에 사용" : "가격을 모르는 모델입니다 — 입력하지 않으면 토큰 수만 표시"}
                        </span>
                      </div>
                    </section>
                  );
                })}
                {settings.stages.translate.provider === settings.stages.judge.provider &&
                  settings.stages.translate.model === settings.stages.judge.model &&
                  settings.stages.judge.model && (
                    <p className="warn">번역과 Judge 가 같은 모델입니다. 자기 번역을 후하게 평가할 수 있습니다.</p>
                  )}
              </>
            )}

            {section === "pipeline" && (
              <>
                <section className="setting">
                  <h4>검출 서버</h4>
                  <div className="row">
                    <input
                      className="grow mono"
                      value={settings.detectorUrl}
                      onChange={(e) => onChange({ ...settings, detectorUrl: e.target.value.trim() })}
                    />
                    <button onClick={testDetector}>연결 테스트</button>
                  </div>
                  {status("detector")}
                </section>
                <section className="setting">
                  <h4>검출</h4>
                  <div className="grid3">
                    <label className="field">
                      <span>confidence 임계값</span>
                      <input type="number" min={0.05} max={0.95} step={0.05} value={o.conf} onChange={(e) => setOpt({ conf: Number(e.target.value) })} />
                    </label>
                    <label className="field">
                      <span>타일 겹침 비율</span>
                      <input type="number" min={0} max={0.6} step={0.05} value={o.overlap} onChange={(e) => setOpt({ overlap: Number(e.target.value) })} />
                    </label>
                    <label className="field">
                      <span>타일 높이 ÷ 폭</span>
                      <input type="number" min={0.5} max={4} step={0.1} value={o.tileRatio} onChange={(e) => setOpt({ tileRatio: Number(e.target.value) })} />
                    </label>
                  </div>
                </section>
                <section className="setting">
                  <h4>OCR · 읽는 순서</h4>
                  <div className="grid3">
                    <label className="field">
                      <span>OCR 배치 크기</span>
                      <input type="number" min={1} max={20} value={o.ocrBatchSize} onChange={(e) => setOpt({ ocrBatchSize: Number(e.target.value) })} />
                    </label>
                    <label className="field">
                      <span>가로 읽기 방향</span>
                      <select value={o.readingDirection} onChange={(e) => setOpt({ readingDirection: e.target.value as "ltr" | "rtl" })}>
                        <option value="ltr">왼쪽 → 오른쪽</option>
                        <option value="rtl">오른쪽 → 왼쪽 (일본 만화)</option>
                      </select>
                    </label>
                  </div>
                  <label className="check">
                    <input type="checkbox" checked={o.vlmOrderFix} onChange={(e) => setOpt({ vlmOrderFix: e.target.checked })} />
                    순서가 애매한 구간은 VLM 으로 보정
                  </label>
                </section>
                <section className="setting">
                  <h4>검증 단계 (추가 호출이 발생합니다)</h4>
                  <label className="check">
                    <input type="checkbox" checked={o.sceneAnalysis} onChange={(e) => setOpt({ sceneAnalysis: e.target.checked })} />
                    장면 분석 — 화자·등장인물 식별, 박스 밖 텍스트 탐지 (구간당 OCR 모델 1회)
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={o.ocrCrossCheck} onChange={(e) => setOpt({ ocrCrossCheck: e.target.checked })} />
                    OCR 교차 확인 — Judge 모델로 한 번 더 읽어 판독이 갈리는 말풍선 표시 (OCR 과 Judge 모델이 다를 때만)
                  </label>
                  <div className="grid3">
                    <label className="field">
                      <span>Judge 반복 횟수 (1~3)</span>
                      <input type="number" min={1} max={3} value={o.judgeRuns} onChange={(e) => setOpt({ judgeRuns: Number(e.target.value) })} />
                    </label>
                  </div>
                  <p className="hint">Judge 를 2회 이상 돌리면 같은 번역에 대한 점수 편차를 재서, A/B 점수 차이가 편차보다 큰지 알려줍니다.</p>
                </section>
                <section className="setting">
                  <h4>번역 · 평가 맥락</h4>
                  <div className="grid3">
                    <label className="field">
                      <span>이전 대사 개수 (N)</span>
                      <input type="number" min={0} max={50} value={o.contextN} onChange={(e) => setOpt({ contextN: Number(e.target.value) })} />
                    </label>
                  </div>
                  <label className="check">
                    <input type="checkbox" checked={o.useImageInTranslation} onChange={(e) => setOpt({ useImageInTranslation: e.target.checked })} />
                    번역에 컷 이미지 사용
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={o.useImageInJudge} onChange={(e) => setOpt({ useImageInJudge: e.target.checked })} />
                    평가에 컷 이미지 사용
                  </label>
                  <label className="field">
                    <span>번역 프롬프트 추가 지시 (선택)</span>
                    <textarea rows={3} value={o.extraTranslationPrompt} onChange={(e) => setOpt({ extraTranslationPrompt: e.target.value })} />
                  </label>
                </section>
              </>
            )}

            {section === "glossary" && (
              <>
                <section className="setting">
                  <h4>용어집 (고유명사)</h4>
                  <label className="check">
                    <input type="checkbox" checked={o.useGlossary} onChange={(e) => setOpt({ useGlossary: e.target.checked })} />
                    번역·평가에 용어집 사용
                  </label>
                  <p className="hint">원문에 용어가 있는데 번역문에 지정 번역이 없으면 규칙 기반으로 &lsquo;용어&rsquo; 오류(major)가 기록됩니다.</p>
                  {o.glossary.map((g, i) => {
                    const upd = (patch: Partial<typeof g>) =>
                      setOpt({ glossarySample: undefined, glossary: o.glossary.map((x, k) => (k === i ? { ...x, ...patch } : x)) });
                    return (
                      <div className="row" key={i}>
                        <input placeholder="원문" value={g.source} onChange={(e) => upd({ source: e.target.value })} />
                        <span className="muted">→</span>
                        <input placeholder="번역" value={g.target} onChange={(e) => upd({ target: e.target.value })} />
                        <input className="grow" placeholder="메모 (선택)" value={g.note ?? ""} onChange={(e) => upd({ note: e.target.value })} />
                        <button className="icon" aria-label="삭제" onClick={() => setOpt({ glossarySample: undefined, glossary: o.glossary.filter((_, k) => k !== i) })}>
                          ✕
                        </button>
                      </div>
                    );
                  })}
                  <button onClick={() => setOpt({ glossarySample: undefined, glossary: [...o.glossary, { source: "", target: "" }] })}>+ 용어 추가</button>
                </section>
                <section className="setting">
                  <h4>캐릭터 말투 메모 (선택)</h4>
                  <textarea
                    rows={5}
                    placeholder={"예) 페퍼: 10대 견습 마녀. 밝고 덜렁댐. 반말, 감탄사 많음.\n당근: 고양이. 말하지 않음."}
                    value={o.characterNotes}
                    onChange={(e) => setOpt({ characterNotes: e.target.value })}
                  />
                </section>
              </>
            )}

            {section === "data" && (
              <section className="setting">
                <h4>설정 JSON</h4>
                <div className="row">
                  <button onClick={exportJson}>내보내기</button>
                  <label className="check">
                    <input type="checkbox" checked={excludeKeys} onChange={(e) => setExcludeKeys(e.target.checked)} />
                    키 제외
                  </label>
                </div>
                {!excludeKeys && <p className="warn">내보낸 파일에 API 키가 평문으로 들어갑니다. 공유하지 마세요.</p>}
                <div className="row">
                  <button onClick={() => fileRef.current?.click()}>가져오기</button>
                  <input
                    ref={fileRef}
                    type="file"
                    accept="application/json"
                    hidden
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (!f) return;
                      try {
                        onChange(importSettings(await f.text(), settings));
                        setIoMsg("가져왔습니다.");
                      } catch (err) {
                        setIoMsg(`가져오기 실패: ${(err as Error).message}`);
                      }
                    }}
                  />
                  <button
                    onClick={() => {
                      const d = defaultSettings();
                      for (const p of PROVIDERS) d.providers[p].apiKey = settings.providers[p].apiKey;
                      onChange({ ...d, rememberKeys: settings.rememberKeys });
                      setIoMsg("기본값으로 되돌렸습니다 (키는 유지).");
                    }}
                  >
                    기본값으로
                  </button>
                  <span className="muted">{ioMsg}</span>
                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
