/** 로컬 전용 route 의 공통 제한: 배포 환경에서는 꺼지고, localhost 에서 온 same-origin 요청만 받는다 */
export function localEnabled() {
  if (process.env.VERCEL) return false;
  return process.env.ENABLE_CLAUDE_CLI === "1" || process.env.NODE_ENV !== "production";
}

export function localOnly(req: Request): string | null {
  const host = (req.headers.get("host") ?? "").replace(/:\d+$/, "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return "localhost 에서만 사용할 수 있습니다";
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host")) return "다른 출처의 요청은 받지 않습니다";
  return null;
}
