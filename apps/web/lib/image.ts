/** 브라우저 캔버스 기반 이미지 유틸. 업로드 이미지는 메모리에만 있고 어디에도 저장하지 않는다. */
import type { LLMImage } from "./providers";

type Rect = { x1: number; y1: number; x2: number; y2: number };

export async function loadBitmap(src: Blob | string): Promise<ImageBitmap> {
  const blob = typeof src === "string" ? await (await fetch(src)).blob() : src;
  return createImageBitmap(blob);
}

function toLLMImage(canvas: HTMLCanvasElement, quality = 0.85): LLMImage {
  const url = canvas.toDataURL("image/jpeg", quality);
  return { mediaType: "image/jpeg", base64: url.slice(url.indexOf(",") + 1) };
}

/** rect 를 pad 만큼 넓혀 잘라내고, 긴 변이 maxSide 를 넘으면 축소 (작으면 minSide 까지 확대) */
export function crop(
  bmp: ImageBitmap,
  r: Rect,
  opts: { pad?: number; maxSide?: number; minSide?: number; masks?: Rect[] } = {},
): LLMImage {
  const pad = opts.pad ?? 0;
  const x = Math.max(0, Math.floor(r.x1 - pad));
  const y = Math.max(0, Math.floor(r.y1 - pad));
  const w = Math.min(bmp.width, Math.ceil(r.x2 + pad)) - x;
  const h = Math.min(bmp.height, Math.ceil(r.y2 + pad)) - y;
  let scale = 1;
  const long = Math.max(w, h);
  if (opts.maxSide && long > opts.maxSide) scale = opts.maxSide / long;
  else if (opts.minSide && long < opts.minSide) scale = Math.min(3, opts.minSide / long);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, x, y, w, h, 0, 0, canvas.width, canvas.height);
  // 다른 번역 단위에 속한 영역은 가린다 (한 말풍선의 글자가 두 번 읽히지 않게)
  ctx.fillStyle = "#888";
  for (const m of opts.masks ?? []) ctx.fillRect((m.x1 - x) * scale, (m.y1 - y) * scale, (m.x2 - m.x1) * scale, (m.y2 - m.y1) * scale);
  return toLLMImage(canvas);
}

/** 구간 이미지에 번호표(set-of-marks)를 그려 VLM 이 박스를 지칭할 수 있게 한다 */
export function cropWithMarks(
  bmp: ImageBitmap,
  region: Rect,
  marks: { label: string; box: Rect }[],
  maxSide = 1400,
  /** 두 번째 종류의 표시 (파란 박스): 장면에서 찾은 인물의 위치 */
  extra: { label: string; box: Rect }[] = [],
): LLMImage {
  const w = region.x2 - region.x1;
  const h = region.y2 - region.y1;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(bmp, region.x1, region.y1, w, h, 0, 0, canvas.width, canvas.height);
  const fs = Math.max(14, Math.round(canvas.width / 45));
  ctx.font = `bold ${fs}px sans-serif`;
  ctx.textBaseline = "top";
  for (const m of marks) {
    const x = (m.box.x1 - region.x1) * scale;
    const y = (m.box.y1 - region.y1) * scale;
    const bw = (m.box.x2 - m.box.x1) * scale;
    const bh = (m.box.y2 - m.box.y1) * scale;
    ctx.strokeStyle = "#e11d48";
    ctx.lineWidth = Math.max(2, fs / 7);
    ctx.strokeRect(x, y, bw, bh);
    const tw = ctx.measureText(m.label).width + 8;
    ctx.fillStyle = "#e11d48";
    ctx.fillRect(x, Math.max(0, y - fs - 4), tw, fs + 4);
    ctx.fillStyle = "#fff";
    ctx.fillText(m.label, x + 4, Math.max(0, y - fs - 4) + 2);
  }
  for (const m of extra) {
    const x = (m.box.x1 - region.x1) * scale;
    const y = (m.box.y1 - region.y1) * scale;
    const bw = (m.box.x2 - m.box.x1) * scale;
    const bh = (m.box.y2 - m.box.y1) * scale;
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = Math.max(2, fs / 7);
    ctx.setLineDash([fs / 2, fs / 4]);
    ctx.strokeRect(x, y, bw, bh);
    ctx.setLineDash([]);
    // 말풍선 번호표(왼쪽 위)와 겹치지 않게 인물 표시는 왼쪽 아래에 단다
    const tw = ctx.measureText(m.label).width + 8;
    const ly = Math.min(canvas.height - fs - 4, y + bh);
    ctx.fillStyle = "#2563eb";
    ctx.fillRect(x, ly, tw, fs + 4);
    ctx.fillStyle = "#fff";
    ctx.fillText(m.label, x + 4, ly + 2);
  }
  return toLLMImage(canvas, 0.8);
}
