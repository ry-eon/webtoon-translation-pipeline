import type { Unit } from "./types";

type Box = Unit["box"];

/** 말풍선 하나의 안쪽 모양에서 얻은 것: 글을 앉힐 사각형, 원문을 지울 영역(SVG path), 말풍선 바탕색 */
export interface BubbleRegion {
  seat: Box;
  /** 원문 글자가 있던 자리의 가운데 (옆 말풍선의 글과 겹친 부분은 뺀 뒤). 글자 박스 없이 외곽만 검출된 말풍선은 안쪽의 무게중심 */
  center: { x: number; y: number };
  erase: string;
  /** 말풍선 안쪽에 갇힌 획(글자 박스가 놓친 원문 글자)을 덮는 모양. 없으면 빈 문자열 */
  ink: string;
  bg: string;
  /** 말풍선 안쪽의 줄별 좌우 끝 (이미지 좌표). 둥근 말풍선에서 가운데 줄을 더 넓게 쓰는 데 쓴다. l 이 음수인 줄은 안쪽이 없다 */
  rows: { y0: number; dy: number; l: number[]; r: number[] };
}

/**
 * 말풍선 안쪽을 이미지 픽셀에서 직접 찾는다.
 * 검출 박스는 말풍선을 둘러싼 사각형이라, 그걸로 원문을 덮으면 말풍선 밖 그림까지 가리고 글 자리도 어림이 된다.
 * 여기서는 원문 글자 자리의 바탕색(밝은 쪽 픽셀)을 읽고, 그 색이 이어진 영역을 검출 박스 안에서 채워 나가 말풍선 안쪽을 얻는다.
 *  - seat: 그 영역에 들어가는 가장 큰 사각형 (원문 글자가 있던 곳을 품는 것 중에서)
 *  - erase: 원문 글자 자리 둘레만, 영역 안쪽으로 한정해 지울 모양
 * 바탕이 고르지 않으면(그림 위에 얹힌 글) null 을 돌려 예전 방식(사각형)을 쓰게 한다. 채우는 범위는 검출 박스를 넘지 않는다.
 */
export function findBubbleRegions(img: CanvasImageSource, width: number, height: number, units: Unit[]): Map<string, BubbleRegion> {
  const out = new Map<string, BubbleRegion>();
  const s = Math.min(1, 1100 / width);
  const W = Math.max(1, Math.round(width * s));
  const H = Math.max(1, Math.round(height * s));
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  if (!ctx) return out;
  ctx.drawImage(img, 0, 0, W, H);
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, W, H).data;
  } catch {
    return out; // 다른 출처의 이미지라 픽셀을 읽을 수 없다
  }
  const seen = new Set<string>();
  for (const u of units) {
    // 한 말풍선을 나눈 조각은 말풍선(검출 박스) 단위로 한 번만 찾는다
    const key = u.split ? u.detId.split("#")[0] : u.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const group = u.split ? units.filter((x) => x.split && x.detId.split("#")[0] === key) : [u];
    const tbs = group.map((x) => x.textBox ?? shrink(x.box, 0.2));
    let tb = { x1: Math.min(...tbs.map((b) => b.x1)), y1: Math.min(...tbs.map((b) => b.y1)), x2: Math.max(...tbs.map((b) => b.x2)), y2: Math.max(...tbs.map((b) => b.y2)) };
    const outer = group.map((x) => x.box).reduce((a, b) => ({ x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) }));
    // 채워 나갈 범위: 말풍선 외곽 박스. 외곽이 없는 단위(글자 박스뿐)는 글자 박스를 조금 넓힌다
    const R = u.kind === "bubble" && u.pairing !== "text_only" ? grow(outer, 0.03) : grow(tb, 0.35);
    // 다른 단위의 글자 자리는 이 말풍선의 안쪽이 아니다: 붙어 있는 두 말풍선은 사이에 테두리가 없어 바탕색이 옆 말풍선까지 이어진다.
    // 검출기가 붙은 두 말풍선의 글을 하나로 잡아 글자 박스끼리 겹칠 때가 있다. 그때는 위아래 순서대로 서로 물러난다:
    // 내 자리는 3분의 1 이상 남을 때만 줄이고, 남의 자리는 내 자리를 덮지 않게 자른다
    // 글자 박스 없이 외곽만 검출된 말풍선은 외곽 전체가 그 말풍선의 글자 자리다 (글자가 어디까지인지 모른다).
    // 줄인 박스로 치면 두 단위가 서로 양보한 사이에 아무도 지우지 않는 띠가 남는다 (「サフラン!」 위에 남던 원문 획)
    const others = units.filter((x) => !group.includes(x) && x.kind === "bubble").map((x) => x.textBox ?? x.box);
    const mine = group.some((x) => !x.textBox) ? outer : null;
    const mid = (b: Box) => (b.y1 + b.y2) / 2;
    const h0 = tb.y2 - tb.y1;
    for (const o of others) {
      if (o.x2 <= tb.x1 || o.x1 >= tb.x2 || o.y2 <= tb.y1 || o.y1 >= tb.y2) continue;
      if (mid(o) > mid(tb) && o.y1 - 3 - tb.y1 >= h0 * 0.34) tb = { ...tb, y2: o.y1 - 3 };
      else if (mid(o) < mid(tb) && tb.y2 - (o.y2 + 3) >= h0 * 0.34) tb = { ...tb, y1: o.y2 + 3 };
    }
    const blocked = others
      .map((o) => {
        const me = mine ?? tb;
        if (o.x2 <= me.x1 || o.x1 >= me.x2 || o.y2 <= me.y1 || o.y1 >= me.y2) return o;
        return mid(o) > mid(me) ? { ...o, y1: Math.max(o.y1, me.y2 + 2) } : { ...o, y2: Math.min(o.y2, me.y1 - 2) };
      })
      .filter((o) => o.y2 - o.y1 > 2);
    // 글자 박스가 없는 단위(말풍선 외곽만 검출됨)는 글자가 어디까지인지 모르므로 말풍선 안쪽 전체를 지운다
    const r = region(data, W, H, s, R, tb, blocked, group.some((x) => !x.textBox) ? outer : undefined);
    if (r) out.set(key, r);
  }
  return out;
}

const shrink = (b: Box, k: number): Box => ({ x1: b.x1 + (b.x2 - b.x1) * k, y1: b.y1 + (b.y2 - b.y1) * k, x2: b.x2 - (b.x2 - b.x1) * k, y2: b.y2 - (b.y2 - b.y1) * k });
const grow = (b: Box, k: number): Box => shrink(b, -k);

function region(data: Uint8ClampedArray, W: number, H: number, s: number, Rb: Box, tbb: Box, blocked: Box[], eraseAll?: Box): BubbleRegion | null {
  const clampX = (v: number) => Math.max(0, Math.min(W - 1, Math.round(v * s)));
  const clampY = (v: number) => Math.max(0, Math.min(H - 1, Math.round(v * s)));
  const rx1 = clampX(Rb.x1), ry1 = clampY(Rb.y1), rx2 = clampX(Rb.x2), ry2 = clampY(Rb.y2);
  const tx1 = Math.max(rx1, clampX(tbb.x1)), ty1 = Math.max(ry1, clampY(tbb.y1)), tx2 = Math.min(rx2, clampX(tbb.x2)), ty2 = Math.min(ry2, clampY(tbb.y2));
  const rw = rx2 - rx1 + 1;
  const rh = ry2 - ry1 + 1;
  if (rw < 8 || rh < 8 || tx2 - tx1 < 3 || ty2 - ty1 < 3) return null;

  // 바탕색: 글자 자리에서 밝은 쪽 절반의 평균 (어두운 쪽은 글자 획)
  const lum: number[] = [];
  for (let y = ty1; y <= ty2; y++) for (let x = tx1; x <= tx2; x++) lum.push(l(data, (y * W + x) * 4));
  const sorted = [...lum].sort((a, b) => a - b);
  const cut = sorted[Math.floor(sorted.length * 0.5)];
  let br = 0, bg = 0, bb = 0, n = 0;
  for (let y = ty1; y <= ty2; y++)
    for (let x = tx1; x <= tx2; x++) {
      const i = (y * W + x) * 4;
      if (l(data, i) >= cut) {
        br += data[i]; bg += data[i + 1]; bb += data[i + 2]; n++;
      }
    }
  if (!n) return null;
  br /= n; bg /= n; bb /= n;
  // 밝은 바탕에 어두운 글자인 말풍선만 다룬다
  if (0.299 * br + 0.587 * bg + 0.114 * bb < 150) return null;
  const TOL = 34;
  const bl = blocked.map((b) => ({ x1: b.x1 * s - 2, y1: b.y1 * s - 2, x2: b.x2 * s + 2, y2: b.y2 * s + 2 })).filter((b) => b.x2 > Rb.x1 * s && b.x1 < Rb.x2 * s && b.y2 > Rb.y1 * s && b.y1 < Rb.y2 * s);
  const isBg = (i: number) => Math.abs(data[i] - br) < TOL && Math.abs(data[i + 1] - bg) < TOL && Math.abs(data[i + 2] - bb) < TOL;
  const isBlocked = (i: number) => {
    if (!bl.length) return false;
    const p = i / 4;
    const x = p % W, y = (p - x) / W;
    return bl.some((b) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2);
  };
  const near = (i: number) => isBg(i) && !isBlocked(i);
  // 글자 자리의 밝은 쪽 픽셀이 바탕색에 모여 있어야 한다 (그림 위에 얹힌 글은 여기서 걸러진다)
  let nearCount = 0;
  for (let y = ty1; y <= ty2; y++) for (let x = tx1; x <= tx2; x++) if (near((y * W + x) * 4)) nearCount++;
  if (nearCount < lum.length * 0.25) return null;

  // 글자 자리의 바탕색 픽셀에서 시작해, 범위 안에서 바탕색이 이어진 곳을 채운다
  const mask = new Uint8Array(rw * rh);
  const stack: number[] = [];
  for (let y = ty1; y <= ty2; y++)
    for (let x = tx1; x <= tx2; x++)
      if (near((y * W + x) * 4)) {
        const k = (y - ry1) * rw + (x - rx1);
        mask[k] = 1;
        stack.push(k);
      }
  while (stack.length) {
    const k = stack.pop()!;
    const x = k % rw, y = (k - x) / rw;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= rw || ny >= rh) continue;
      const nk = ny * rw + nx;
      if (mask[nk] || !near(((ny + ry1) * W + nx + rx1) * 4)) continue;
      mask[nk] = 1;
      stack.push(nk);
    }
  }
  // 칸 사이 흰 띠 걸러내기. 말풍선이 칸 사이의 흰 띠에 걸쳐 있으면 바탕색이 띠를 타고 이어져, 채운 영역에 말풍선 바깥(띠)이 들어온다.
  // 그대로 두면 "안쪽에 들어가는 사각형"이 띠까지 뻗어 글이 말풍선 밖에 앉는다.
  // 범위 가장자리에 닿은 좁은 구간(띠의 단면)의 두께를 재고, 그 두께의 띠가 사라질 만큼 깎았다가 되돌린다(열림 연산).
  // 말풍선 몸통은 띠보다 굵어서 남는다. 넓게 닿은 구간(쪽 여백에 얹힌 설명 글)은 띠가 아니므로 두께에 넣지 않는다
  {
    let thick = 0;
    const scan = (len: number, at: (i: number) => number, side: number) => {
      let run = 0;
      for (let i = 0; i <= len; i++) {
        if (i < len && at(i)) run++;
        else {
          // 띠는 가늘다(쪽 폭의 3% 이하). 그보다 굵게 닿은 구간은 옆 말풍선과 이어진 곳이나 밝은 배경이라, 그 두께로 깎으면 말풍선의 좁은 귀퉁이까지 사라진다
          if (run > 0 && run < side * 0.35 && run <= W * 0.03) thick = Math.max(thick, run);
          run = 0;
        }
      }
    };
    scan(rw, (x) => mask[x], rw);
    scan(rw, (x) => mask[(rh - 1) * rw + x], rw);
    scan(rh, (y) => mask[y * rw], rh);
    scan(rh, (y) => mask[y * rw + rw - 1], rh);
    if (thick > 0) {
      const r = Math.ceil(thick / 2) + 2;
      // 글자 자리는 속이 찬 것으로 본다 (획 때문에 생긴 구멍이 깎이는 것을 막는다)
      const solid = new Uint8Array(mask);
      for (let y = ty1; y <= ty2; y++) for (let x = tx1; x <= tx2; x++) solid[(y - ry1) * rw + (x - rx1)] = 1;
      // 거리 변환(체스판 거리의 두 번 훑기): src 가 0 인 픽셀까지의 거리
      const dist = (src: (k: number) => boolean) => {
        const d = new Uint16Array(rw * rh);
        const INF = 60000;
        for (let y = 0; y < rh; y++)
          for (let x = 0; x < rw; x++) {
            const k = y * rw + x;
            if (!src(k)) { d[k] = 0; continue; }
            const up = y > 0 ? d[k - rw] : 0, lf = x > 0 ? d[k - 1] : 0;
            d[k] = Math.min(INF, Math.min(up, lf) + 1);
          }
        for (let y = rh - 1; y >= 0; y--)
          for (let x = rw - 1; x >= 0; x--) {
            const k = y * rw + x;
            if (!d[k]) continue;
            const dn = y < rh - 1 ? d[k + rw] : 0, rt = x < rw - 1 ? d[k + 1] : 0;
            d[k] = Math.min(d[k], Math.min(dn, rt) + 1);
          }
        return d;
      };
      const dIn = dist((k) => solid[k] === 1);
      // 깎고 남은 것 중 글자 자리와 이어진 덩어리
      const core = new Uint8Array(rw * rh);
      const st: number[] = [];
      for (let y = ty1; y <= ty2; y++)
        for (let x = tx1; x <= tx2; x++) {
          const k = (y - ry1) * rw + (x - rx1);
          if (dIn[k] > r && !core[k]) { core[k] = 1; st.push(k); }
        }
      while (st.length) {
        const k = st.pop()!;
        const x = k % rw, y = (k - x) / rw;
        for (const nk of [x + 1 < rw ? k + 1 : -1, x > 0 ? k - 1 : -1, y + 1 < rh ? k + rw : -1, y > 0 ? k - rw : -1]) {
          if (nk < 0 || core[nk] || dIn[nk] <= r) continue;
          core[nk] = 1;
          st.push(nk);
        }
      }
      // 몸통이 남았을 때만 적용한다 (말풍선이 띠보다 가늘면 그대로 둔다)
      if (core.some((v) => v === 1)) {
        // 되돌리기: 몸통에서 r 안쪽에 있는 원래 픽셀만 남긴다 (몸통까지의 거리를 두 번 훑어 잰다)
        const far = new Uint16Array(rw * rh).fill(60000);
        for (let k = 0; k < far.length; k++) if (core[k]) far[k] = 0;
        for (let y = 0; y < rh; y++)
          for (let x = 0; x < rw; x++) {
            const k = y * rw + x;
            if (y > 0) far[k] = Math.min(far[k], far[k - rw] + 1);
            if (x > 0) far[k] = Math.min(far[k], far[k - 1] + 1);
          }
        for (let y = rh - 1; y >= 0; y--)
          for (let x = rw - 1; x >= 0; x--) {
            const k = y * rw + x;
            if (y < rh - 1) far[k] = Math.min(far[k], far[k + rw] + 1);
            if (x < rw - 1) far[k] = Math.min(far[k], far[k + 1] + 1);
          }
        for (let k = 0; k < mask.length; k++) if (mask[k] && far[k] > r + 1) mask[k] = 0;
      }
    }
  }
  // 안쪽에 갇힌 픽셀 찾기: 범위 가장자리에서 바탕색이 아닌 픽셀을 따라 들어가 닿는 곳은 바깥(테두리, 그림)이고,
  // 닿지 않는 곳은 바탕색에 둘러싸인 것, 곧 말풍선 안에 쓰인 글자다.
  // 옆 말풍선의 글자 자리(blocked)는 바깥으로 치되 그리로 새어 들어가지는 않는다: 그 자리의 바탕색 픽셀은 벽이다.
  // 벽으로 두지 않으면 옆 말풍선과 맞닿은 줄의 내 글자 획이 그 자리를 거쳐 바깥과 이어져, 갇힌 획으로 잡히지 않고 남는다
  const out = new Uint8Array(rw * rh);
  const wall = new Uint8Array(rw * rh);
  if (bl.length)
    for (let y = 0; y < rh; y++)
      for (let x = 0; x < rw; x++) {
        const i = ((y + ry1) * W + x + rx1) * 4;
        if (isBlocked(i)) wall[y * rw + x] = isBg(i) ? 1 : 2;
      }
  {
    const st: number[] = [];
    const push = (k: number) => {
      if (!mask[k] && !out[k] && wall[k] !== 1) { out[k] = 1; st.push(k); }
    };
    for (let x = 0; x < rw; x++) { push(x); push((rh - 1) * rw + x); }
    for (let y = 0; y < rh; y++) { push(y * rw); push(y * rw + rw - 1); }
    while (st.length) {
      const k = st.pop()!;
      const x = k % rw, y = (k - x) / rw;
      if (x + 1 < rw) push(k + 1);
      if (x > 0) push(k - 1);
      if (y + 1 < rh) push(k + rw);
      if (y > 0) push(k - rw);
    }
  }
  // 바깥과 닿은 글자 획 되찾기. 글자가 말풍선 테두리나 옆 말풍선과의 틈에 닿아 있으면 그 획은 바깥과 이어져 갇힌 획으로 잡히지 않는다
  // (16화 2쪽 "Personally" 의 ll, d 가 위쪽 틈에 닿아 남던 것). 글자 획은 가늘고 그림·테두리 밖은 굵으므로,
  // 바깥을 획 굵기만큼 깎았다 되돌려 "굵은 바깥"을 얻고, 글자 자리 안에서 굵은 바깥에 붙어 있지 않은 가는 바깥은 획으로 친다.
  // 그림에 붙은 테두리는 굵은 바깥에서 가까워 그대로 바깥으로 남는다
  {
    const r = Math.max(2, Math.round(W * 0.003));
    const INF = 60000;
    // 바깥이 아닌 픽셀까지의 거리 (범위 밖은 바깥으로 친다)
    const d = new Uint16Array(rw * rh);
    for (let y = 0; y < rh; y++)
      for (let x = 0; x < rw; x++) {
        const k = y * rw + x;
        if (!out[k]) continue;
        d[k] = Math.min(y > 0 ? d[k - rw] : INF, x > 0 ? d[k - 1] : INF, y > 0 && x > 0 ? d[k - rw - 1] : INF, y > 0 && x + 1 < rw ? d[k - rw + 1] : INF) + 1;
      }
    for (let y = rh - 1; y >= 0; y--)
      for (let x = rw - 1; x >= 0; x--) {
        const k = y * rw + x;
        if (!out[k]) continue;
        d[k] = Math.min(d[k], Math.min(y + 1 < rh ? d[k + rw] : INF, x + 1 < rw ? d[k + 1] : INF, y + 1 < rh && x + 1 < rw ? d[k + rw + 1] : INF, y + 1 < rh && x > 0 ? d[k + rw - 1] : INF) + 1);
      }
    // 굵은 바깥의 속(깎고 남은 것)까지의 거리
    const far = new Uint16Array(rw * rh).fill(INF);
    for (let k = 0; k < far.length; k++) if (d[k] > r) far[k] = 0;
    for (let y = 0; y < rh; y++)
      for (let x = 0; x < rw; x++) {
        const k = y * rw + x;
        if (y > 0) far[k] = Math.min(far[k], far[k - rw] + 1);
        if (x > 0) far[k] = Math.min(far[k], far[k - 1] + 1);
      }
    for (let y = rh - 1; y >= 0; y--)
      for (let x = rw - 1; x >= 0; x--) {
        const k = y * rw + x;
        if (y < rh - 1) far[k] = Math.min(far[k], far[k + rw] + 1);
        if (x < rw - 1) far[k] = Math.min(far[k], far[k + 1] + 1);
      }
    const m = Math.max(3, Math.round((ty2 - ty1) * 0.07));
    const place = eraseAll ? { x1: clampX(eraseAll.x1), y1: clampY(eraseAll.y1), x2: clampX(eraseAll.x2), y2: clampY(eraseAll.y2) } : { x1: tx1 - m, y1: ty1 - m, x2: tx2 + m, y2: ty2 + m };
    for (let y = Math.max(0, place.y1 - ry1); y <= Math.min(rh - 1, place.y2 - ry1); y++)
      for (let x = Math.max(0, place.x1 - rx1); x <= Math.min(rw - 1, place.x2 - rx1); x++) {
        const k = y * rw + x;
        if (out[k] && far[k] > 2 * r + 1) out[k] = 0;
      }
  }
  // 안쪽 = 바탕색이 이어진 곳 + 거기 갇힌 글자 획
  const inside = (k: number) => mask[k] === 1 || (!out[k] && !wall[k]);
  // 줄마다 이어진 구간. 글자 획으로 끊긴 틈은 위에서 갇힌 픽셀로 메웠으므로 여기서는 틈을 건너뛰지 않는다.
  // 전에는 글자 자리 폭의 절반까지 틈을 건너뛰어 이었는데, 말풍선과 칸 사이 흰 띠·쪽 여백 사이의 그림까지 안쪽으로 쳐서
  // 그 그림을 통째로 지웠다 (6화 4쪽 위쪽의 이름 말풍선 양옆이 흰 사각형으로 덮이던 것)
  const L = new Int32Array(rh).fill(-1);
  const Rr = new Int32Array(rh).fill(-1);
  const cxT = (tx1 + tx2) / 2 - rx1;
  for (let y = 0; y < rh; y++) {
    let bestL = -1, bestR = -1, bestScore = -1;
    let x = 0;
    while (x < rw) {
      while (x < rw && !inside(y * rw + x)) x++;
      if (x >= rw) break;
      const a = x;
      let b = x;
      while (b + 1 < rw && inside(y * rw + b + 1)) b++;
      // 글자 자리의 가운데를 품는 구간을 먼저, 그다음 긴 구간
      const score = (a <= cxT && b >= cxT ? 1e6 : 0) + (b - a);
      if (score > bestScore) { bestScore = score; bestL = a; bestR = b; }
      x = b + 1;
    }
    L[y] = bestL;
    Rr[y] = bestR;
  }

  // 들어가는 가장 큰 사각형: 글자 자리의 가운데 줄을 품는 것 중에서
  const cy = Math.round((ty1 + ty2) / 2) - ry1;
  if (L[cy] < 0) return null;
  let best = { a: 0, x1: 0, x2: 0, y1: 0, y2: 0 };
  const step = Math.max(1, Math.floor(rh / 70));
  for (let y1 = cy; y1 >= 0 && L[y1] >= 0; y1 -= step) {
    let lo = -1, hi = 1e9;
    for (let y = y1; y <= cy; y++) { lo = Math.max(lo, L[y]); hi = Math.min(hi, Rr[y]); }
    for (let y2 = cy; y2 < rh && L[y2] >= 0; y2 += step) {
      for (let y = Math.max(cy, y2 - step + 1); y <= y2; y++) { lo = Math.max(lo, L[y]); hi = Math.min(hi, Rr[y]); }
      if (hi - lo < 4) break;
      const a = (hi - lo) * (y2 - y1 + 1);
      if (a > best.a) best = { a, x1: lo, x2: hi, y1, y2 };
    }
  }
  if (best.a < (tx2 - tx1) * (ty2 - ty1) * 0.25) return null;
  const pad = Math.max(2, Math.min(best.x2 - best.x1, best.y2 - best.y1) * 0.05);
  const seat: Box = { x1: (best.x1 + pad + rx1) / s, y1: (best.y1 + pad + ry1) / s, x2: (best.x2 - pad + rx1) / s, y2: (best.y2 - pad + ry1) / s };

  // 지울 모양: 글자 자리를 조금 넓힌 범위의 줄 구간. 테두리를 건드리지 않게 2픽셀 안쪽으로
  const mx = Math.max(3, (tx2 - tx1) * 0.1), my = Math.max(3, (ty2 - ty1) * 0.12);
  const ey1 = eraseAll ? Math.max(0, clampY(eraseAll.y1) - ry1) : Math.max(0, Math.round(ty1 - ry1 - my)), ey2 = eraseAll ? Math.min(rh - 1, clampY(eraseAll.y2) - ry1) : Math.min(rh - 1, Math.round(ty2 - ry1 + my));
  const ex1 = eraseAll ? clampX(eraseAll.x1) - rx1 : tx1 - rx1 - mx, ex2 = eraseAll ? clampX(eraseAll.x2) - rx1 : tx2 - rx1 + mx;
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  // 글자 자리(가로 범위) 안은 통째로 지운다: 글자 획이 거기 있다. 그 바깥으로는 바탕색 픽셀이 끊기지 않고 이어진 데까지만 넓힌다.
  // 줄 구간(L..R)은 획으로 끊긴 틈을 메운 것이라, 그대로 지우면 옆 말풍선의 꼬리나 테두리를 건너뛰어 덮는다
  // 글자 박스는 획의 끝에 바짝 붙어 있을 때가 있어 조금 넉넉히 잡는다 (안 그러면 박스 바로 밖의 획 끝이 남는다)
  const tm = Math.max(3, Math.round((ty2 - ty1) * 0.07));
  // 글자 자리를 모르는 말풍선(eraseAll)은 외곽 전체를 글자 자리로 본다
  const ix1 = eraseAll ? Math.max(0, Math.round(ex1)) : Math.max(0, tx1 - rx1 - tm), ix2 = eraseAll ? Math.min(rw - 1, Math.round(ex2)) : Math.min(rw - 1, tx2 - rx1 + tm);
  for (let y = ey1; y <= ey2; y++) {
    if (L[y] < 0) continue;
    const inTextRows = eraseAll ? true : y >= ty1 - ry1 - tm && y <= ty2 - ry1 + tm;
    // 글자 자리의 세로 범위 밖(위아래 여백)에서는 바탕색인 픽셀만: 가운데에서 좌우로 이어진 구간
    let a: number, b: number;
    if (inTextRows) {
      a = Math.max(ix1, L[y] + 2);
      b = Math.min(ix2, Rr[y] - 2);
      if (b - a < 2) continue;
    } else {
      const c = Math.round((ix1 + ix2) / 2);
      if (!mask[y * rw + c]) continue;
      a = c;
      b = c;
    }
    const lo = Math.max(L[y] + 2, ex1), hi = Math.min(Rr[y] - 2, ex2);
    // 글자 박스 바로 밖에 붙은 획(박스가 첫 글자를 덮지 못한 경우)은 건너서 지운다: 박스에서 가까운 거리 안에서, 가는 틈(획 굵기)만.
    // 멀리 있는 선은 옆 말풍선의 꼬리나 테두리일 수 있어 건너지 않는다
    const reach = inTextRows ? Math.max(12, (ix2 - ix1) * 0.15) : 0;
    const hop = (x: number, dir: 1 | -1, edge: number) => {
      if (Math.abs(x - edge) > reach) return 0;
      for (let k = 2; k <= 6; k++) {
        const nx = x + dir * k;
        if (nx < lo || nx > hi) return 0;
        if (mask[y * rw + nx]) return k;
      }
      return 0;
    };
    for (;;) {
      if (a - 1 >= lo && mask[y * rw + a - 1]) a--;
      else {
        const k = hop(a, -1, ix1);
        if (!k) break;
        a -= k;
      }
    }
    for (;;) {
      if (b + 1 <= hi && mask[y * rw + b + 1]) b++;
      else {
        const k = hop(b, 1, ix2);
        if (!k) break;
        b += k;
      }
    }
    if (b - a < 2) continue;
    left.push([(a + rx1) / s, (y + ry1) / s]);
    right.push([(b + rx1 + 1) / s, (y + ry1) / s]);
  }
  if (left.length < 3) return null;
  const pts = [...left, ...right.reverse()];
  const erase = `M${pts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}Z`;
  // 갇힌 획은 따로 그린다: 한 path 에 넣으면 방향이 반대인 조각이 겹쳐 구멍이 뚫린다
  let ink = "";
  // 말풍선 안쪽에 갇힌 획 지우기. 글자 박스는 첫 글자나 줄 끝을 놓칠 때가 있어, 박스만 보고 지우면 원문 조각이 남는다.
  // 안쪽(바탕색이 이어진 영역)에 둘러싸여 바깥과 닿지 않는 픽셀은 말풍선 안에 쓰인 글자다: 범위 가장자리에서 바탕색이 아닌
  // 픽셀을 따라 들어가 닿는 곳은 바깥(테두리, 그림)이고, 닿지 않는 곳이 갇힌 획이다. 그 획만 바탕색으로 덮는다
  {
    const segs: string[] = [];
    for (let y = 0; y < rh; y++) {
      let x = 0;
      while (x < rw) {
        if (mask[y * rw + x] || out[y * rw + x] || wall[y * rw + x]) { x++; continue; }
        let b = x;
        // 가까운 획끼리는 한 구간으로 잇는다 (사이의 바탕색 틈 3픽셀까지)
        for (;;) {
          while (b + 1 < rw && !mask[y * rw + b + 1] && !out[y * rw + b + 1] && !wall[y * rw + b + 1]) b++;
          let g = b + 1;
          while (g < rw && g - b <= 3 && mask[y * rw + g]) g++;
          if (g < rw && g - b <= 4 && !mask[y * rw + g] && !out[y * rw + g] && !wall[y * rw + g]) b = g;
          else break;
        }
        // 획 가장자리의 흐린 픽셀까지 덮도록 사방으로 1.5픽셀 넓힌다
        segs.push(`M${((x + rx1 - 1.5) / s).toFixed(1)} ${((y + ry1 - 1.5) / s).toFixed(1)}h${((b - x + 4) / s).toFixed(1)}v${(4 / s).toFixed(1)}h${(-(b - x + 4) / s).toFixed(1)}Z`);
        x = b + 1;
      }
    }
    if (segs.length && segs.length < 6000) ink = segs.join("");
  }
  const rows = { y0: ry1 / s, dy: 1 / s, l: Array.from(L, (v) => (v < 0 ? -1 : (v + rx1 + 2) / s)), r: Array.from(Rr, (v) => (v < 0 ? -1 : (v + rx1 - 2) / s)) };
  // 가운데: 원문 글자 자리의 가운데. 글자 자리를 모르면(eraseAll) 안쪽 줄들의 무게중심 (폭이 가장 넓은 줄의 절반 이상인 줄만: 꼬리는 뺀다)
  let center = { x: (tbb.x1 + tbb.x2) / 2, y: (tbb.y1 + tbb.y2) / 2 };
  if (eraseAll) {
    let wMax = 0;
    for (let y = 0; y < rh; y++) if (L[y] >= 0) wMax = Math.max(wMax, Rr[y] - L[y]);
    let sx = 0, sy = 0, sw = 0;
    for (let y = 0; y < rh; y++) {
      const w = L[y] < 0 ? 0 : Rr[y] - L[y];
      if (w < wMax * 0.5) continue;
      sx += ((L[y] + Rr[y]) / 2) * w; sy += y * w; sw += w;
    }
    if (sw) center = { x: (sx / sw + rx1) / s, y: (sy / sw + ry1) / s };
  }
  return { seat, center, erase, ink, bg: `rgb(${Math.round(br)},${Math.round(bg)},${Math.round(bb)})`, rows };
}

const l = (d: Uint8ClampedArray, i: number) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
