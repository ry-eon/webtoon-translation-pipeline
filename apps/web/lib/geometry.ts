/** 검출 박스 → 번역 단위(Unit) 묶기, 컷 구간(Segment) 분할, 읽는 순서 */
import type { DetBox, Segment, Unit } from "./types";

type Rect = { x1: number; y1: number; x2: number; y2: number };

const area = (r: Rect) => Math.max(0, r.x2 - r.x1) * Math.max(0, r.y2 - r.y1);
function inter(a: Rect, b: Rect) {
  const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  return w > 0 && h > 0 ? w * h : 0;
}
const rect = (b: Rect): Rect => ({ x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 });

/**
 * bubble(외곽) 과 text_bubble(안쪽 텍스트)을 한 단위로 묶는다.
 * - text_bubble 이 어떤 bubble 에 70% 이상 포함되면 그 말풍선의 텍스트
 * - 짝 없는 text_bubble → 말풍선 외곽 검출이 누락된 것. 텍스트 박스만으로 단위 생성
 * - 텍스트 없는 bubble → 빈 말풍선(또는 텍스트 검출 누락). OCR 에서 none 이면 버려진다
 * - text_free → 말풍선 밖 텍스트·효과음
 */
export type RawUnit = Pick<Unit, "kind" | "box" | "textBox" | "score" | "pairing" | "detId">;

export function buildUnits(boxes: DetBox[]): RawUnit[] {
  const bubbles = boxes.filter((b) => b.label === "bubble");
  const texts = boxes.filter((b) => b.label === "text_bubble");
  const frees = boxes.filter((b) => b.label === "text_free");
  const units: RawUnit[] = [];
  const textOf = new Map<string, DetBox[]>();
  const orphan: DetBox[] = [];

  for (const t of texts) {
    let best: DetBox | null = null;
    let bestRatio = 0;
    for (const b of bubbles) {
      const ratio = inter(t, b) / (area(t) || 1);
      if (ratio > bestRatio) {
        bestRatio = ratio;
        best = b;
      }
    }
    if (best && bestRatio >= 0.7) {
      textOf.set(best.id, [...(textOf.get(best.id) ?? []), t]);
    } else {
      orphan.push(t);
    }
  }

  for (const b of bubbles) {
    const ts = textOf.get(b.id) ?? [];
    const textBox = ts.length
      ? {
          x1: Math.min(...ts.map((t) => t.x1)),
          y1: Math.min(...ts.map((t) => t.y1)),
          x2: Math.max(...ts.map((t) => t.x2)),
          y2: Math.max(...ts.map((t) => t.y2)),
        }
      : undefined;
    units.push({ kind: "bubble", box: rect(b), textBox, score: b.score, pairing: textBox ? "paired" : "bubble_only", detId: b.id });
  }
  for (const t of orphan) {
    units.push({ kind: "bubble", box: rect(t), textBox: rect(t), score: t.score, pairing: "text_only", detId: t.id });
  }
  for (const f of frees) {
    // 말풍선 안에 들어간 text_free 는 중복 검출로 보고 버린다
    if (bubbles.some((b) => inter(f, b) / (area(f) || 1) >= 0.7)) continue;
    units.push({ kind: "free", box: rect(f), textBox: rect(f), score: f.score, pairing: "free", detId: f.id });
  }
  return units;
}

/**
 * 세로로 긴 이미지를 박스가 없는 가로 띠(gap)에서 잘라 구간으로 나눈다.
 * 구간 높이는 대략 width * 1.4 를 목표로 하되, 말풍선을 가르지 않는 지점에서만 자른다.
 */
export function buildSegments(
  units: { box: Rect }[],
  width: number,
  height: number,
): Omit<Segment, "ambiguous">[] {
  const target = width * 1.4;
  if (height <= target * 1.3) return [{ index: 0, y0: 0, y1: height }];
  const sorted = [...units].sort((a, b) => a.box.y1 - b.box.y1);
  const cuts: number[] = [];
  let segStart = 0;
  let maxBottom = 0;
  for (const u of sorted) {
    // u 위쪽에 gap 이 있고(이전 박스들과 세로로 안 겹침) 현재 구간이 충분히 길면 자른다
    if (u.box.y1 > maxBottom + 8 && u.box.y1 - segStart >= target && maxBottom > segStart) {
      const cut = Math.round((maxBottom + u.box.y1) / 2);
      cuts.push(cut);
      segStart = cut;
    }
    maxBottom = Math.max(maxBottom, u.box.y2);
  }
  const edges = [0, ...cuts, height];
  // 박스가 없는 긴 구간(대사 없는 컷)은 맥락 이미지가 지나치게 길어지지 않게 그대로 둔다
  return edges.slice(0, -1).map((y0, i) => ({ index: i, y0, y1: edges[i + 1] }));
}

/**
 * 기하 기반 읽는 순서: 세로로 충분히 겹치는 박스를 한 '행'으로 묶고(y),
 * 행 안에서는 x 순(ltr) 또는 역순(rtl).
 * ambiguous: 행 묶기가 애매한(부분적으로만 겹치는) 쌍이 있으면 true → VLM 보정 대상
 */
export function geometricOrder<T extends { box: Rect }>(
  items: T[],
  dir: "ltr" | "rtl",
): { ordered: T[]; ambiguous: boolean } {
  const sorted = [...items].sort((a, b) => a.box.y1 - b.box.y1);
  const rows: T[][] = [];
  let ambiguous = false;
  for (const it of sorted) {
    const row = rows[rows.length - 1];
    if (row) {
      const top = Math.min(...row.map((r) => r.box.y1));
      const bottom = Math.max(...row.map((r) => r.box.y2));
      const overlap = Math.min(bottom, it.box.y2) - Math.max(top, it.box.y1);
      const h = Math.min(bottom - top, it.box.y2 - it.box.y1);
      const ratio = h > 0 ? overlap / h : 0;
      if (ratio >= 0.5) {
        row.push(it);
        continue;
      }
      // 가로로 나란하지만 세로 겹침이 어중간한 경우 = 순서가 불확실
      if (ratio > 0.1) ambiguous = true;
    }
    rows.push([it]);
  }
  for (const row of rows) {
    row.sort((a, b) => (dir === "ltr" ? a.box.x1 - b.box.x1 : b.box.x2 - a.box.x2));
    // 같은 행에 3개 이상이면 컷이 여러 개 걸쳐 있을 수 있어 불확실로 본다
    if (row.length >= 3) ambiguous = true;
  }
  return { ordered: rows.flat(), ambiguous };
}

export function assignSegmentsAndOrder(
  raw: RawUnit[],
  width: number,
  height: number,
  dir: "ltr" | "rtl",
): { units: Unit[]; segments: Segment[] } {
  const segs = buildSegments(raw, width, height);
  const units: Unit[] = [];
  const segments: Segment[] = [];
  for (const s of segs) {
    const inSeg = raw.filter((u) => {
      const cy = (u.box.y1 + u.box.y2) / 2;
      return cy >= s.y0 && cy < s.y1;
    });
    const { ordered, ambiguous } = geometricOrder(inSeg, dir);
    segments.push({ ...s, ambiguous });
    for (const u of ordered) {
      units.push({
        ...u,
        id: "",
        segment: s.index,
        order: units.length,
        orderSource: "geometry",
        geoOrder: units.length,
      });
    }
  }
  renumber(units);
  return { units, segments };
}

export function renumber(units: Unit[]) {
  units.forEach((u, i) => {
    u.order = i;
    u.id = `b${i + 1}`;
  });
}
