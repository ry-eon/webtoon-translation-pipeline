/**
 * 캐릭터 등록부: 작품 단위로 계속 유지되는 인물 목록.
 * 실행 결과 안의 등장인물 목록과 달리, 한 번 등록된 인물은 이후 이미지에서도 같은 id 를 쓴다.
 *
 *   인물(p1) ─ 모습(f1, f2 …: 회귀 전/후·변장처럼 겉모습이 달라도 같은 인물) ─ 기준 이미지
 *            └ 말투(겉말 / 속말 / 상대별) : 한 번 정하면 다시 뽑지 않는다
 *
 * 저장은 로컬 route(/api/works)가 맡는다. 저장 위치를 옮길 때 이 파일의 fetch 부분만 바꾸면 된다.
 * 작품을 고르지 않은 실행은 저장하지 않는 임시 등록부(ephemeral)를 쓴다: 코드 경로는 하나다.
 */
import type { LLMImage } from "./providers";
import type { CastMember, CharacterForm, RegistryCharacter, Work } from "./types";

export interface WorkInfo extends Work {
  characters: number;
}

export interface RegistrySession {
  work: Work;
  characters: RegistryCharacter[];
  /** 기준 이미지 파일명 → base64 (jpeg) */
  refs: Map<string, string>;
  /** 아직 디스크에 쓰지 않은 기준 이미지 */
  newRefs: Set<string>;
  events: Record<string, unknown>[];
  /** true 면 저장하지 않는다 (작품을 고르지 않은 실행) */
  ephemeral?: boolean;
  notesDirty?: boolean;
}

async function api<T>(init?: RequestInit, qs = ""): Promise<T> {
  const res = await fetch(`/api/works${qs}`, init);
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error(j?.error ?? j?.reason ?? `등록부 요청 실패 (HTTP ${res.status})`);
  return j as T;
}
const post = <T,>(body: unknown) => api<T>({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export async function listWorks(): Promise<{ available: boolean; works: WorkInfo[] }> {
  try {
    const j = await api<{ available: boolean; works?: WorkInfo[] }>();
    return { available: !!j.available, works: j.works ?? [] };
  } catch {
    return { available: false, works: [] };
  }
}

export const createWork = (name: string) => post<{ id: string; name: string }>({ op: "create", name });
export const deleteWork = (id: string) => post<{ ok: boolean }>({ op: "delete", id });

/** 예전 형식(기준 이미지가 인물에 직접 달림, 대사에 종류 없음)을 지금 구조로 맞춘다 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalize(c: any): RegistryCharacter {
  const forms: CharacterForm[] = Array.isArray(c.forms) ? c.forms : c.refs?.length ? [{ id: "f1", label: "", refs: c.refs }] : [];
  const { refs: _old, ...rest } = c;
  void _old;
  return {
    aliases: [],
    description: "",
    firstSeen: "",
    seenIn: [],
    named: false,
    ...rest,
    forms,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    lines: (c.lines ?? []).map((l: any) => ({ type: "dialogue", ...l })),
  };
}

export async function openWork(id: string): Promise<RegistrySession> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const j = await api<{ work: Work; characters: any[]; refs: Record<string, string> }>(undefined, `?id=${encodeURIComponent(id)}`);
  return { work: j.work, characters: j.characters.map(normalize), refs: new Map(Object.entries(j.refs)), newRefs: new Set(), events: [] };
}

export const ephemeralSession = (): RegistrySession => ({ work: { id: "", name: "" }, characters: [], refs: new Map(), newRefs: new Set(), events: [], ephemeral: true });

export async function saveSession(s: RegistrySession) {
  if (s.ephemeral) return;
  const refs: Record<string, string> = {};
  for (const f of s.newRefs) if (s.refs.has(f)) refs[f] = s.refs.get(f)!;
  await post({ op: "save", id: s.work.id, characters: s.characters, refs, events: s.events, ...(s.notesDirty ? { notes: s.work.notes ?? "" } : {}) });
  s.newRefs.clear();
  s.events = [];
  s.notesDirty = false;
}

const num = (id: string) => Number(id.slice(1));
export const nextCharId = (s: RegistrySession) => `p${Math.max(0, ...s.characters.map((c) => num(c.id))) + 1}`;
const nextFormId = (c: RegistryCharacter) => `f${Math.max(0, ...c.forms.map((f) => num(f.id))) + 1}`;
export const allRefs = (c: RegistryCharacter) => c.forms.flatMap((f) => f.refs);

export function refImage(s: RegistrySession, file: string): LLMImage | null {
  const b = s.refs.get(file);
  return b ? { mediaType: "image/jpeg", base64: b } : null;
}

/** 모습에 기준 이미지를 추가한다. 모습이 없으면 첫 모습을 만든다. 파일명은 등록부 전체에서 겹치지 않게 만든다 */
export function addRef(s: RegistrySession, c: RegistryCharacter, image: LLMImage, formId?: string) {
  let form = c.forms.find((f) => f.id === formId) ?? c.forms[0];
  if (!form) {
    form = { id: "f1", label: "", refs: [] };
    c.forms.push(form);
  }
  let n = 1;
  while (s.refs.has(`${c.id}-${n}.jpg`)) n++;
  const file = `${c.id}-${n}.jpg`;
  s.refs.set(file, image.base64);
  s.newRefs.add(file);
  form.refs.push(file);
  return form;
}

/** 확신 없이 붙인 모습을 '확인 대기'로 저장한다. 기준 이미지로는 쓰지 않는다 (틀렸으면 대조를 오염시킨다) */
export function addPending(s: RegistrySession, c: RegistryCharacter, image: LLMImage, imageName: string, reason?: string) {
  let n = 1;
  while (s.refs.has(`${c.id}-${n}.jpg`)) n++;
  const file = `${c.id}-${n}.jpg`;
  s.refs.set(file, image.base64);
  s.newRefs.add(file);
  c.pending = [...(c.pending ?? []), { image: imageName, file, ...(reason ? { reason } : {}) }];
}

/** 확인 대기 중인 모습을 '같은 인물 맞음'으로 확정: 기준 이미지가 되고, 그 이미지에서 붙인 대사도 근거로 쓰인다 */
export function confirmPending(s: RegistrySession, charId: string, file: string) {
  const c = s.characters.find((x) => x.id === charId);
  const p = c?.pending?.find((x) => x.file === file);
  if (!c || !p) return;
  c.pending = c.pending!.filter((x) => x !== p);
  if (!c.forms.length) c.forms.push({ id: "f1", label: "", refs: [] });
  c.forms[0].refs.push(file);
  if (!c.pending.some((x) => x.image === p.image)) for (const l of c.lines) if (l.image === p.image) delete l.tentative;
  s.events.push({ op: "confirm", id: charId, image: p.image });
}

/** 확인 대기 중인 모습을 '다른 인물'로 떼어낸다: 그 이미지에서 붙인 대사도 새 인물로 옮긴다 */
export function rejectPending(s: RegistrySession, charId: string, file: string) {
  const c = s.characters.find((x) => x.id === charId);
  const p = c?.pending?.find((x) => x.file === file);
  if (!c || !p) return null;
  c.pending = c.pending!.filter((x) => x !== p);
  const moved = c.lines.filter((l) => l.image === p.image && l.tentative);
  c.lines = c.lines.filter((l) => !moved.includes(l));
  const made = newCharacter(s, { name: `${c.name} 아님 (${p.image})`.slice(0, 60), forms: [{ id: "f1", label: "", refs: [file] }], firstSeen: p.image, seenIn: [p.image], lines: moved.map((l) => ({ ...l, tentative: undefined })) });
  s.events.push({ op: "reject", id: charId, into: made.id, image: p.image });
  return made;
}

export function newCharacter(s: RegistrySession, init: Partial<RegistryCharacter> & { name: string }): RegistryCharacter {
  const c: RegistryCharacter = {
    id: nextCharId(s),
    named: false,
    aliases: [],
    description: "",
    forms: [],
    firstSeen: "",
    seenIn: [],
    lines: [],
    ...init,
  };
  s.characters.push(c);
  s.events.push({ op: "register", id: c.id, name: c.name, image: c.firstSeen, maybe: c.maybe ?? null });
  return c;
}

/**
 * from 을 into 에 합친다. from 의 모습은 into 의 '또 다른 모습'이 된다:
 * 회귀 전/후나 변장처럼 겉모습이 달라 따로 등록된 것을 한 인물로 묶는 방법이다.
 */
export function mergeCharacters(s: RegistrySession, fromId: string, intoId: string) {
  const from = s.characters.find((c) => c.id === fromId);
  const into = s.characters.find((c) => c.id === intoId);
  if (!from || !into || from === into) return;
  for (const f of from.forms) into.forms.push({ id: nextFormId(into), label: f.label || from.name, refs: f.refs });
  into.aliases = [...new Set([...into.aliases, ...from.aliases, ...(from.name !== into.name ? [from.name] : [])])];
  if (!into.named && from.named) {
    into.aliases = into.aliases.filter((a) => a !== from.name).concat(into.name);
    into.name = from.name;
    into.named = true;
    into.nameEvidence = from.nameEvidence;
  }
  into.seenIn = [...new Set([...into.seenIn, ...from.seenIn])];
  into.lines.push(...from.lines);
  if (from.pending?.length) into.pending = [...(into.pending ?? []), ...from.pending];
  if (!into.voice && from.voice) into.voice = from.voice;
  if (!into.persona && from.persona) into.persona = from.persona;
  delete into.maybe;
  delete into.maybeReason;
  s.characters = s.characters.filter((c) => c !== from);
  for (const c of s.characters) {
    if (c.maybe === fromId) c.maybe = intoId === c.id ? undefined : intoId;
    for (const l of c.lines) if (l.to === fromId) l.to = intoId;
    for (const v of c.voice?.byListener ?? []) if (v.to === fromId) v.to = intoId;
  }
  s.events.push({ op: "merge", from: fromId, into: intoId });
}

/** 모습 하나를 떼어 새 인물로 만든다 (다른 인물이 하나로 합쳐졌을 때) */
export function splitForm(s: RegistrySession, charId: string, formId: string) {
  const c = s.characters.find((x) => x.id === charId);
  const form = c?.forms.find((f) => f.id === formId);
  if (!c || !form || c.forms.length < 2) return null;
  c.forms = c.forms.filter((f) => f !== form);
  const made = newCharacter(s, { name: form.label || `${c.name}에서 분리`, forms: [{ ...form, id: "f1" }], firstSeen: c.firstSeen });
  s.events.push({ op: "split", from: charId, into: made.id, form: formId });
  return made;
}

export function removeCharacter(s: RegistrySession, id: string) {
  s.characters = s.characters.filter((c) => c.id !== id);
  for (const c of s.characters) if (c.maybe === id) delete c.maybe;
  s.events.push({ op: "remove", id });
}

/** 등록부의 인물 → 실행 결과에 넣는 등장인물 (이 번역 방향의 말투 사본 포함) */
export function toCastMember(s: RegistrySession, c: RegistryCharacter, tgt: string, extra: Partial<CastMember> = {}): CastMember {
  const nameOf = (id: string) => s.characters.find((x) => x.id === id)?.name ?? id;
  const v = c.voice;
  const byListener = (v?.byListener ?? []).filter((b) => b.target[tgt]).map((b) => ({ to: `${b.to}(${nameOf(b.to)})`, voice: b.target[tgt] }));
  const voice = v && (v.outer?.target[tgt] || v.inner?.target[tgt] || byListener.length) ? { outer: v.outer?.target[tgt], inner: v.inner?.target[tgt], byListener, ...(v.confidence === "low" && !v.locked ? { provisional: true } : {}) } : undefined;
  return { id: c.id, name: c.name, ...(c.named ? {} : { unnamed: true }), description: c.description, ...(c.persona ? { persona: c.persona } : {}), ...(voice ? { voice } : {}), ...extra };
}

/** 화면에 쓰는 인물 이름. 이름이 확인되지 않은 인물은 겉모습 라벨임을 드러낸다 (실행마다 라벨 문구가 달라질 수 있다) */
export const castLabel = (c: { name: string; unnamed?: boolean }) => (c.unnamed ? `이름 미상 (${c.name})` : c.name);
