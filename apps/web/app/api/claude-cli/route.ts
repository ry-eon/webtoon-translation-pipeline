/**
 * 로컬 전용 제공자: 이 컴퓨터에 설치·로그인된 Claude Code CLI(`claude -p`)로 LLM 을 호출한다.
 * API 키 없이 데모를 돌려볼 수 있게 하려는 것으로, 배포 환경에서는 동작하지 않는다.
 *
 * - 켜지는 조건: 개발 서버(next dev)이거나 ENABLE_CLAUDE_CLI=1, 그리고 Vercel 이 아닐 것
 * - 요청은 localhost 에서 온 same-origin 만 받는다 (로컬 프로세스를 띄우는 route 이므로)
 * - CLI 는 도구·MCP·설정 파일·세션 저장 없이 실행한다: 주어진 system 프롬프트와 메시지만 본다
 * - 요청 내용(프롬프트·이미지)은 기록하지 않는다
 */
import { spawn } from "node:child_process";
import os from "node:os";
import { localEnabled as enabled, localOnly } from "@/lib/server/local";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BIN = process.env.CLAUDE_CLI_PATH || "claude";
const TIMEOUT_MS = 180_000;
const MODEL_RE = /^[a-z0-9][a-z0-9.\-[\]]{0,63}$/i;

/** 이 서버를 Claude Code 세션 안에서 띄웠을 때 딸려오는 변수는 넘기지 않는다 (중첩 세션으로 오인 방지) */
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE"))) as NodeJS.ProcessEnv;
}

function run(args: string[], input: string, signal: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd: os.tmpdir(), env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    const onAbort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", onAbort);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** 사용 가능 여부 확인 (연결 테스트) */
export async function GET(req: Request) {
  if (!enabled()) return json({ available: false, reason: "이 서버에서는 Claude CLI 제공자가 꺼져 있습니다 (로컬 실행 전용)" });
  const bad = localOnly(req);
  if (bad) return json({ available: false, reason: bad }, 403);
  try {
    const r = await run(["--version"], "", req.signal);
    if (r.code !== 0) return json({ available: false, reason: "claude --version 실행 실패" });
    return json({ available: true, version: r.stdout.trim() });
  } catch {
    return json({ available: false, reason: "claude 명령을 찾을 수 없습니다. Claude Code 를 설치하고 로그인하세요." });
  }
}

interface Part {
  type: "text" | "image";
  text?: string;
  image?: { mediaType: string; base64: string };
}

export async function POST(req: Request) {
  if (!enabled()) return json({ error: "이 서버에서는 Claude CLI 제공자가 꺼져 있습니다 (로컬 실행 전용)" }, 403);
  const bad = localOnly(req);
  if (bad) return json({ error: bad }, 403);

  let body: { model?: string; system?: string; parts?: Part[] };
  try {
    body = await req.json();
  } catch {
    return json({ error: "잘못된 요청 본문" }, 400);
  }
  const model = String(body.model ?? "");
  if (!MODEL_RE.test(model)) return json({ error: "모델 이름이 올바르지 않습니다" }, 400);
  if (!Array.isArray(body.parts) || !body.parts.length) return json({ error: "parts 가 비어 있습니다" }, 400);

  const content = body.parts.map((p) =>
    p.type === "image" && p.image
      ? { type: "image", source: { type: "base64", media_type: p.image.mediaType, data: p.image.base64 } }
      : { type: "text", text: String(p.text ?? "") },
  );
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--model", model,
    "--system-prompt", String(body.system ?? ""),
    "--tools", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--setting-sources", "",
  ];
  const t0 = Date.now();
  try {
    const r = await run(args, JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n", req.signal);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let result: any = null;
    for (const line of r.stdout.split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const j = JSON.parse(line);
        if (j.type === "result") result = j;
      } catch {
        /* 줄 단위 JSON 이 아니면 무시 */
      }
    }
    console.log(`[claude-cli] model=${model} exit=${r.code} ${Date.now() - t0}ms`);
    if (!result) return json({ error: `Claude CLI 가 결과를 내지 않았습니다 (exit ${r.code}): ${r.stderr.slice(0, 300)}` }, 502);
    if (result.is_error) {
      const msg = String(result.result ?? result.subtype ?? "오류");
      return json({ error: `Claude CLI: ${msg.slice(0, 400)}` }, /limit|overloaded|rate/i.test(msg) ? 429 : 502);
    }
    const u = result.usage ?? {};
    return json({
      text: String(result.result ?? ""),
      usage: {
        inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        outputTokens: u.output_tokens ?? 0,
      },
      model: Object.keys(result.modelUsage ?? {})[0] ?? model,
    });
  } catch (e) {
    return json({ error: `Claude CLI 실행 실패: ${(e as Error).message}` }, 502);
  }
}
