/**
 * CORS 가 막히는 제공자용 중계 route.
 *
 * - API 키는 요청 헤더로만 받아 그대로 전달하고, 저장하거나 로그에 남기지 않는다.
 * - 허용 호스트만 중계한다(오픈 프록시·SSRF 방지). 추가 호스트는 PROXY_ALLOWED_HOSTS 환경변수.
 * - 로그에는 호스트·상태코드·소요시간만 남긴다.
 */
import { NextRequest } from "next/server";

export const runtime = "edge";

const DEFAULT_HOSTS = [
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "openrouter.ai",
];

const FORWARD_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "anthropic-version",
  "anthropic-beta",
  "content-type",
];

function allowedHosts(): string[] {
  const extra = (process.env.PROXY_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [...DEFAULT_HOSTS, ...extra];
}

function json(status: number, message: string) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export async function POST(req: NextRequest) {
  const target = req.headers.get("x-proxy-target");
  if (!target) return json(400, "x-proxy-target 헤더가 필요합니다");

  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return json(400, "잘못된 대상 URL");
  }
  if (url.protocol !== "https:") return json(400, "https 대상만 중계합니다");
  if (!allowedHosts().includes(url.hostname.toLowerCase())) {
    return json(
      403,
      `허용되지 않은 호스트입니다: ${url.hostname}. 자체 호스팅 서버는 브라우저에서 직접 호출하거나(서버 CORS 허용) PROXY_ALLOWED_HOSTS 에 추가하세요.`,
    );
  }

  // 같은 출처(이 앱)에서 온 요청만 받는다
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) {
    return json(403, "cross-origin 요청은 허용되지 않습니다");
  }

  const headers = new Headers();
  for (const name of FORWARD_HEADERS) {
    const v = req.headers.get(name);
    if (v) headers.set(name, v);
  }
  const method = req.headers.get("x-proxy-method") === "GET" ? "GET" : "POST";

  const t0 = Date.now();
  try {
    const upstream = await fetch(url, {
      method,
      headers,
      body: method === "GET" ? undefined : req.body,
      // @ts-expect-error — 스트리밍 요청 본문 전달에 필요 (edge runtime)
      duplex: "half",
    });
    // 키·본문은 남기지 않는다
    console.log(`[proxy] ${method} ${url.hostname} → ${upstream.status} ${Date.now() - t0}ms`);
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
      },
    });
  } catch {
    console.log(`[proxy] ${method} ${url.hostname} → upstream error ${Date.now() - t0}ms`);
    return json(502, "업스트림 연결 실패");
  }
}
