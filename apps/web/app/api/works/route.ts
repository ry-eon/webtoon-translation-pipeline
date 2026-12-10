/**
 * 로컬 전용: 작품별 캐릭터 등록부를 이 컴퓨터의 폴더에 저장한다.
 *
 *   data/works/<작품 id>/work.json        작품 이름
 *                        characters.json  인물 목록 (id · 이름 · 모습별 기준 이미지 · 말투 · 대사)
 *                        refs/*.jpg       기준 이미지
 *                        history.jsonl    등록 · 합치기 · 나누기 기록
 *
 * 저장 위치를 바꿀 때(배포 환경용 저장소로 이관)는 이 파일만 바꾸면 된다: 앱은 lib/registry.ts 의 함수만 부른다.
 * Claude CLI route 와 같은 제한을 둔다 (배포 환경에서는 꺼짐, localhost 요청만).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { localEnabled, localOnly } from "@/lib/server/local";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ROOT = process.env.WORKS_DIR || path.resolve(process.cwd(), "../../data/works");
const ID_RE = /^w[a-z0-9]{1,24}$/;
const REF_RE = /^p\d{1,5}-\d{1,4}\.jpg$/;
const MAX_REF_BYTES = 600_000;

/** 인물 → 모습 → 기준 이미지. 모습 구조가 생기기 전의 파일(refs 가 인물에 직접 달림)도 읽는다 */
type Char = { refs?: string[]; forms?: { refs?: string[] }[]; pending?: { file?: string }[] };
const refsOf = (c: Char) => [...(c.refs ?? []), ...(c.forms ?? []).flatMap((f) => f.refs ?? []), ...(c.pending ?? []).map((p) => p.file ?? "")].filter(Boolean);

const json = (body: unknown, status = 200) => Response.json(body, { status });
const dirOf = (id: string) => path.join(ROOT, id);

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function guard(req: Request) {
  if (!localEnabled()) return json({ available: false, reason: "이 서버에서는 캐릭터 등록부가 꺼져 있습니다 (로컬 실행 전용)" }, 403);
  const bad = localOnly(req);
  return bad ? json({ available: false, reason: bad }, 403) : null;
}

export async function GET(req: Request) {
  if (!localEnabled()) return json({ available: false, reason: "로컬 실행 전용" });
  const blocked = guard(req);
  if (blocked) return blocked;
  const id = new URL(req.url).searchParams.get("id");
  if (!id) {
    const names = await fs.readdir(ROOT).catch(() => [] as string[]);
    const works = [];
    for (const n of names.filter((x) => ID_RE.test(x)).sort()) {
      const work = await readJson<{ name?: string; createdAt?: string } | null>(path.join(dirOf(n), "work.json"), null);
      if (!work) continue;
      const chars = await readJson<unknown[]>(path.join(dirOf(n), "characters.json"), []);
      works.push({ id: n, name: work.name ?? n, createdAt: work.createdAt ?? "", characters: chars.length });
    }
    return json({ available: true, works });
  }
  if (!ID_RE.test(id)) return json({ error: "작품 id 가 올바르지 않습니다" }, 400);
  const work = await readJson<Record<string, unknown> | null>(path.join(dirOf(id), "work.json"), null);
  if (!work) return json({ error: "없는 작품입니다" }, 404);
  const characters = await readJson<Char[]>(path.join(dirOf(id), "characters.json"), []);
  const refs: Record<string, string> = {};
  for (const f of characters.flatMap(refsOf)) {
    if (!REF_RE.test(f)) continue;
    const buf = await fs.readFile(path.join(dirOf(id), "refs", f)).catch(() => null);
    if (buf) refs[f] = buf.toString("base64");
  }
  return json({ work: { ...work, id }, characters, refs });
}

export async function POST(req: Request) {
  const blocked = guard(req);
  if (blocked) return blocked;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "잘못된 요청 본문" }, 400);
  }

  if (body.op === "create") {
    const name = String(body.name ?? "").trim().slice(0, 80);
    if (!name) return json({ error: "작품 이름이 비어 있습니다" }, 400);
    const id = `w${Date.now().toString(36)}`;
    await fs.mkdir(path.join(dirOf(id), "refs"), { recursive: true });
    await fs.writeFile(path.join(dirOf(id), "work.json"), JSON.stringify({ name, createdAt: new Date().toISOString() }, null, 2));
    await fs.writeFile(path.join(dirOf(id), "characters.json"), "[]");
    return json({ id, name });
  }

  const id = String(body.id ?? "");
  if (!ID_RE.test(id)) return json({ error: "작품 id 가 올바르지 않습니다" }, 400);
  const dir = dirOf(id);
  if (!(await fs.stat(path.join(dir, "work.json")).catch(() => null))) return json({ error: "없는 작품입니다" }, 404);

  if (body.op === "delete") {
    await fs.rm(dir, { recursive: true, force: true });
    return json({ ok: true });
  }

  if (body.op === "save") {
    if (!Array.isArray(body.characters)) return json({ error: "characters 가 없습니다" }, 400);
    await fs.mkdir(path.join(dir, "refs"), { recursive: true });
    for (const [file, b64] of Object.entries((body.refs ?? {}) as Record<string, string>)) {
      if (!REF_RE.test(file)) return json({ error: `기준 이미지 파일명이 올바르지 않습니다: ${file.slice(0, 40)}` }, 400);
      const buf = Buffer.from(String(b64), "base64");
      if (buf.length > MAX_REF_BYTES) return json({ error: "기준 이미지가 너무 큽니다" }, 400);
      await fs.writeFile(path.join(dir, "refs", file), buf);
    }
    // 더 이상 어떤 인물도 쓰지 않는 기준 이미지는 지운다
    const used = new Set<string>(body.characters.flatMap(refsOf));
    for (const f of await fs.readdir(path.join(dir, "refs")).catch(() => [] as string[])) {
      if (!used.has(f)) await fs.rm(path.join(dir, "refs", f), { force: true });
    }
    await fs.writeFile(path.join(dir, "characters.json"), JSON.stringify(body.characters, null, 2));
    if (typeof body.notes === "string") {
      const work = await readJson<Record<string, unknown>>(path.join(dir, "work.json"), {});
      await fs.writeFile(path.join(dir, "work.json"), JSON.stringify({ ...work, notes: body.notes.slice(0, 4000) }, null, 2));
    }
    if (Array.isArray(body.events) && body.events.length) {
      const at = new Date().toISOString();
      await fs.appendFile(path.join(dir, "history.jsonl"), body.events.map((e: unknown) => JSON.stringify({ at, ...(e as object) })).join("\n") + "\n");
    }
    return json({ ok: true, characters: body.characters.length });
  }
  return json({ error: "알 수 없는 요청" }, 400);
}
