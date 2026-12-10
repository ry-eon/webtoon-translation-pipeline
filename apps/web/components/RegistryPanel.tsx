"use client";

import { useEffect, useState } from "react";
import { confirmPending, mergeCharacters, newCharacter, openWork, rejectPending, removeCharacter, saveSession, splitForm, type RegistrySession } from "@/lib/registry";
import { LANG_KO } from "@/lib/prompts";
import { LINE_TYPE_KO } from "@/lib/types";
import type { CharacterVoice, RegistryCharacter, VoiceSpec } from "@/lib/types";

/**
 * 작품의 캐릭터 등록부를 보고 고치는 창.
 * 자동으로 정해진 것(인물 대조, 이름, 말투)이 틀렸을 때 사람이 바로잡는 곳이고,
 * 그림만으로는 알 수 없는 설정(회귀, 겉과 속이 다른 인물, 변장)을 넣는 곳이다.
 */
export default function RegistryPanel({ workId, onClose, onSaved }: { workId: string; onClose: () => void; onSaved: () => void }) {
  const [s, setS] = useState<RegistrySession | null>(null);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    openWork(workId).then(setS).catch((e) => setError((e as Error).message));
  }, [workId]);

  /** 세션을 고친 뒤 다시 그린다 */
  const touch = (fn: (s: RegistrySession) => void) => {
    if (!s) return;
    fn(s);
    setS({ ...s, characters: [...s.characters] });
    setDirty(true);
    setNotice("");
  };
  const edit = (c: RegistryCharacter, patch: Partial<RegistryCharacter>) => touch(() => Object.assign(c, patch));
  /** 말투를 사람이 고치면 확정(locked)으로 바꾼다: 자동으로 다시 뽑지 않게 */
  const editVoice = (c: RegistryCharacter, fn: (v: CharacterVoice) => void) =>
    touch(() => {
      c.voice ??= { byListener: [], evidence: [], confidence: "high", basedOnLines: c.lines.length };
      fn(c.voice);
      c.voice.locked = true;
    });

  async function save() {
    if (!s) return;
    try {
      await saveSession(s);
      setDirty(false);
      setNotice("저장했습니다");
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const nameOf = (id?: string | null) => s?.characters.find((c) => c.id === id)?.name ?? id ?? "";
  /** 등록부에 말투가 하나라도 있는 번역 언어 + 기본 셋 */
  const langsOf = (v?: CharacterVoice) => [...new Set([...Object.keys(v?.outer?.target ?? {}), ...Object.keys(v?.inner?.target ?? {})])];

  const voiceFields = (c: RegistryCharacter, key: "outer" | "inner", title: string, hint: string) => {
    const spec: VoiceSpec | undefined = c.voice?.[key];
    const langs = langsOf(c.voice);
    const set = (fn: (x: VoiceSpec) => void) =>
      editVoice(c, (v) => {
        v[key] ??= { source: "", target: {} };
        fn(v[key]!);
      });
    return (
      <>
        <label>
          <span>{title} (원문)</span>
          <input value={spec?.source ?? ""} placeholder={hint} onChange={(e) => set((x) => (x.source = e.target.value))} />
        </label>
        {langs.map((l) => (
          <label key={l}>
            <span>
              {title} → {LANG_KO[l] ?? l}
            </span>
            <input value={spec?.target[l] ?? ""} onChange={(e) => set((x) => (x.target[l] = e.target.value))} />
          </label>
        ))}
      </>
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal registry" role="dialog" aria-label="캐릭터 등록부" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <strong>캐릭터 등록부{s ? ` — ${s.work.name}` : ""}</strong>
          <span className="notice">{notice}</span>
          <button onClick={() => touch((x) => newCharacter(x, { name: "새 인물" }))} disabled={!s}>
            인물 추가
          </button>
          <button className="primary" onClick={save} disabled={!dirty}>
            저장
          </button>
          <button className="icon" onClick={onClose} aria-label="닫기">
            ✕
          </button>
        </div>
        <div className="registry-body">
          {error && <p className="warn-text">{error}</p>}
          <p className="small muted">
            여기 등록된 인물은 이 작품의 다음 이미지에서도 같은 id 로 이어집니다. 인물은 그림(기준 이미지)으로 대조하고, 말투는 한 번 정해지면 이후 번역에서
            그대로 씁니다. 사람이 고친 말투는 확정으로 표시되어 자동으로 바뀌지 않습니다.
          </p>
          {s && (
            <label className="field">
              <span>
                작품 설정 <span className="muted">— 그림만으로는 알 수 없는 사실. 화자 지정·말투·번역에 함께 넘깁니다</span>
              </span>
              <textarea
                rows={3}
                value={s.work.notes ?? ""}
                placeholder={"예: 회귀물. 주인공은 회귀 후 10세의 몸이지만 정신은 40대다. 겉으로는 아이답게 말하고 속마음은 중년의 말투다.\n예: 가면을 쓴 '흑기사'와 황태자는 같은 인물이다."}
                onChange={(e) =>
                  touch((x) => {
                    x.work.notes = e.target.value;
                    x.notesDirty = true;
                  })
                }
              />
            </label>
          )}
          {s && !s.characters.length && <p className="muted pad">아직 등록된 인물이 없습니다. 이 작품을 고른 채로 이미지를 실행하면 자동으로 등록됩니다.</p>}
          {s?.characters.map((c) => (
            <section key={c.id} className={`reg-char ${c.maybe || c.pending?.length ? "unsure" : ""}`}>
              <div className="reg-refs">
                {c.forms.map((f) => (
                  <div key={f.id} className="reg-form">
                    <div className="row small">
                      <span className="tag mono">{f.id}</span>
                      <input
                        aria-label="모습 이름"
                        value={f.label}
                        placeholder="모습 (예: 회귀 전, 변장)"
                        onChange={(e) => touch(() => (f.label = e.target.value))}
                      />
                    </div>
                    <div className="row">
                      {f.refs.map((file) => (
                        <figure key={file}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={`data:image/jpeg;base64,${s.refs.get(file) ?? ""}`} alt={`${c.name} 기준 이미지`} />
                          <figcaption>
                            <button className="link" onClick={() => touch(() => (f.refs = f.refs.filter((x) => x !== file)))}>
                              삭제
                            </button>
                          </figcaption>
                        </figure>
                      ))}
                    </div>
                    {c.forms.length > 1 && (
                      <button className="link small" title="이 모습이 사실은 다른 인물일 때" onClick={() => touch((x) => void splitForm(x, c.id, f.id))}>
                        이 모습을 다른 인물로 떼어내기
                      </button>
                    )}
                  </div>
                ))}
                {!c.forms.length && <span className="muted small">기준 이미지 없음</span>}
              </div>
              <div className="reg-fields">
                <div className="row">
                  <span className="tag mono">{c.id}</span>
                  <input aria-label="이름" value={c.name} onChange={(e) => edit(c, { name: e.target.value, named: true })} />
                  {!c.named && <span className="muted small">겉모습 라벨 (이름 미확인)</span>}
                </div>
                {c.nameEvidence && <div className="small muted">이름 근거: “{c.nameEvidence}”</div>}
                <input aria-label="설명" value={c.description} placeholder="설명" onChange={(e) => edit(c, { description: e.target.value })} />
                <input
                  aria-label="별칭"
                  value={c.aliases.join(", ")}
                  placeholder="별칭 (쉼표로 구분)"
                  onChange={(e) => edit(c, { aliases: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })}
                />
                <input
                  aria-label="인물 설정"
                  value={c.persona ?? ""}
                  placeholder="인물 설정: 겉과 속의 차이, 회귀·변장 등 (예: 겉으로는 상냥하지만 속으로는 모두를 깔본다)"
                  onChange={(e) => edit(c, { persona: e.target.value || undefined })}
                />
                <div className="reg-voice">
                  <div className="small">
                    <strong>말투</strong>{" "}
                    {c.voice ? (
                      <span className="muted">
                        {c.voice.locked ? "사람이 확정" : c.voice.confidence === "high" ? "자동 · 고정됨" : "자동 · 임시 (대사가 더 쌓이면 다시 정함)"} · 대사 {c.voice.basedOnLines}개 기준
                      </span>
                    ) : (
                      <span className="muted">아직 없음 — 이 인물의 대사가 있는 이미지를 실행하면 정해집니다</span>
                    )}
                  </div>
                  {voiceFields(c, "outer", "겉말투", "다른 사람에게 하는 말")}
                  {voiceFields(c, "inner", "속말투", "속마음·1인칭 서술 (겉말투와 다를 때만)")}
                  {(c.voice?.byListener ?? []).map((b, i) => (
                    <label key={i}>
                      <span>{nameOf(b.to)} 에게</span>
                      <input
                        value={Object.entries(b.target).map(([l, t]) => `${LANG_KO[l] ?? l}: ${t}`).join(" / ") || b.source}
                        readOnly
                        title={b.source}
                      />
                      <button className="link" onClick={() => editVoice(c, (v) => (v.byListener = v.byListener.filter((x) => x !== b)))}>
                        삭제
                      </button>
                    </label>
                  ))}
                  {c.voice && (
                    <div className="row small">
                      {!!c.voice.evidence.length && <span className="muted">근거: {c.voice.evidence.map((e) => `“${e}”`).join(" ")}</span>}
                      <label className="check">
                        <input type="checkbox" checked={!!c.voice.locked} onChange={(e) => touch(() => (c.voice!.locked = e.target.checked))} />
                        확정
                      </label>
                      <button className="link" title="지우면 다음 실행에서 다시 정합니다" onClick={() => edit(c, { voice: undefined })}>
                        말투 지우기
                      </button>
                    </div>
                  )}
                </div>
                <div className="small muted">
                  처음 등장: {c.firstSeen || "직접 추가"} · 등장한 이미지 {c.seenIn.length}개 · 대사 {c.lines.length}개
                </div>
                {c.lines.length > 0 && (
                  <details className="small">
                    <summary>대사 보기</summary>
                    <ul>
                      {c.lines.slice(-10).map((l, i) => (
                        <li key={i}>
                          <span className="muted">[{LINE_TYPE_KO[l.type] ?? l.type}]</span> {l.text.replace(/\n/g, " ")} {l.to && <span className="muted">→ {nameOf(l.to)}</span>}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {(c.pending ?? []).map((pd) => (
                  <div key={pd.file} className="reg-unsure small">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img className="reg-pending" src={`data:image/jpeg;base64,${s.refs.get(pd.file) ?? ""}`} alt="확인 대기 중인 모습" />
                    <div>
                      <strong>확인 필요:</strong> 「{pd.image}」에서 이 인물로 보고 붙였지만 확신이 없습니다. 말투는 이 인물의 것을 이어 썼고, 그 이미지의 대사는 확정 전까지 말투의
                      근거로 쓰지 않습니다.
                      {pd.reason && <span className="muted"> 근거: {pd.reason}</span>}
                      <div className="row">
                        <button onClick={() => touch((x) => confirmPending(x, c.id, pd.file))}>같은 인물 맞음</button>
                        <button title="이 모습과 그 이미지의 대사를 새 인물로 떼어냅니다" onClick={() => touch((x) => void rejectPending(x, c.id, pd.file))}>
                          다른 인물
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
                {c.maybe && (
                  <div className="reg-unsure small">
                    <strong>확인 필요:</strong> {nameOf(c.maybe)} ({c.maybe}) 와 같은 인물일 수 있습니다.
                    {c.maybeReason && <span className="muted"> 근거: “{c.maybeReason}”</span>}{" "}
                    <button title="이 인물의 모습이 그 인물의 또 다른 모습으로 들어갑니다" onClick={() => touch((x) => mergeCharacters(x, c.id, c.maybe!))}>
                      같은 인물 (다른 모습으로 합치기)
                    </button>{" "}
                    <button onClick={() => edit(c, { maybe: undefined, maybeReason: undefined })}>다른 인물</button>
                  </div>
                )}
                <div className="row small">
                  <select aria-label="다른 인물에 합치기" value="" onChange={(e) => e.target.value && touch((x) => mergeCharacters(x, c.id, e.target.value))}>
                    <option value="">다른 인물의 또 다른 모습으로 합치기…</option>
                    {s.characters
                      .filter((x) => x.id !== c.id)
                      .map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.id} {x.name}
                        </option>
                      ))}
                  </select>
                  <button onClick={() => touch((x) => removeCharacter(x, c.id))}>인물 삭제</button>
                </div>
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
