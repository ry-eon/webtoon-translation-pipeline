import { useEffect, useState } from "react";
import { findBubbleRegions, type BubbleRegion } from "@/lib/bubbleMask";
import type { OcrItem, TranslationItem, Unit } from "@/lib/types";

type Box = Unit["box"];

const CJK = /[぀-ヿ㐀-鿿＀-￯　-〿]/;
/** 줄 머리에 올 수 없는 글자 (일본어·중국어 금칙): 닫는 문장부호, 장음 부호, 작은 가나 */
const NO_START = /^[、。，．・：；！？!?…‥ー～〜）」』】〉》”’\])}ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ々ゝゞ,.]/;
/** 줄 끝에 올 수 없는 글자: 여는 괄호 */
const NO_END = /[（「『【〈《“‘\[({]$/;
/** 전각 글자는 1, 그 외는 0.58, 공백은 0.3 폭으로 어림한다 (단위: 글자 크기) */
const wide = (x: string) => [...x].reduce((n, ch) => n + (ch === " " ? 0.3 : /[ᄀ-ᇿ⺀-鿿가-힯＀-￯　-ヿ]/.test(ch) ? 1 : 0.58), 0);

/**
 * 줄을 나눌 수 있는 최소 조각으로 자른다.
 * 띄어 쓰는 언어(한국어, 영어)는 띄어쓰기 단위를 쪼개지 않는다.
 * 띄어 쓰지 않는 언어(일본어, 중국어)는 단어 단위로 자르고, 조사와 금칙 글자는 앞 조각에 붙인다
 * ("コリアンダ/ー!", "皆さ/ま…" 처럼 단어 가운데나 장음 부호 앞에서 줄이 바뀌던 것을 막는다).
 */
function tokens(line: string, lang?: string): string[] {
  const out: string[] = [];
  for (const run of line.split(/\s+/).filter(Boolean)) {
    if (!CJK.test(run) || typeof Intl === "undefined" || !("Segmenter" in Intl)) {
      out.push(run);
      continue;
    }
    const seg = new Intl.Segmenter(lang === "zh" ? "zh" : "ja", { granularity: "word" });
    const parts: string[] = [];
    for (const { segment } of seg.segment(run)) {
      const prev = parts[parts.length - 1];
      const particle = /^[ぁ-ゖー]{1,2}$/.test(segment);
      // 접두어(お·ご)는 뒤 단어에, 한 글자 한자 접미어(参加+者, コモナ+市)는 앞 단어에 붙인다
      const prefix = prev != null && /(^|[^ぁ-ゖ])[おご]$/.test(prev) && prev.length <= 2;
      // 가타카나 낱말(고유명사)은 사전에 없어 중간에서 잘리므로 이어진 가타카나는 한 조각으로 본다
      const kata = prev != null && /[ァ-ヺー]$/.test(prev) && /^[ァ-ヺー]/.test(segment);
      const suffix = prev != null && /^[㐀-鿿]$/.test(segment) && /[㐀-鿿ァ-ヺー]$/.test(prev);
      if (prev != null && (NO_START.test(segment) || NO_END.test(prev) || particle || prefix || suffix || kata || !CJK.test(segment) || !CJK.test(prev))) parts[parts.length - 1] = prev + segment;
      else parts.push(segment);
    }
    // 같은 띄어쓰기 단위에서 나온 조각은 사이에 공백을 넣지 않는다 (앞에 공백을 붙여 표시)
    parts.forEach((p, i) => out.push(i ? ` ${p}` : p));
  }
  return out;
}

/** 한 조각을 글자 단위로 자른다 (금칙은 지킨다: 장음 부호·작은 가나·닫는 부호는 줄 머리에 오지 않는다). maxEm 은 한 줄의 폭 */
function breakPiece(t: string, maxEm: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const ch of [...t]) {
    if (cur && wide(cur + ch) > maxEm && !NO_START.test(ch) && !NO_END.test(cur)) {
      out.push(cur);
      cur = ch;
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 폭 maxEm(글자 크기 단위) 안에 조각을 차례로 채운다. 폭보다 긴 조각 하나는 그대로 한 줄을 차지한다.
 * breakLong: 폭보다 긴 조각(긴 가타카나 이름 등)을 낱말 가운데에서 끊는 것을 허용한다. 좁은 말풍선에서 글씨가 지나치게 작아질 때만 쓴다
 */
function wrap(toks: string[], maxEm: number, breakLong = false): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const raw of toks) {
    const glued = raw.startsWith(" "); // 띄어 쓰지 않는 언어의 이어지는 조각
    const t = glued ? raw.slice(1) : raw;
    if (breakLong && CJK.test(t) && wide(t) > maxEm) {
      if (cur) lines.push(cur);
      const parts = breakPiece(t, maxEm);
      lines.push(...parts.slice(0, -1));
      cur = parts[parts.length - 1];
      continue;
    }
    // 띄어 쓰지 않는 글자끼리는(일본어·중국어의 줄과 줄 사이) 공백 없이 잇는다
    const tight = glued || (cur !== "" && SPACELESS.test(cur[cur.length - 1]) && SPACELESS.test(t[0]));
    const next = cur ? (tight ? cur + t : `${cur} ${t}`) : t;
    if (cur && wide(next) > maxEm) {
      lines.push(cur);
      cur = t;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines;
}

/** 세로쓰기를 쓰는 말풍선: 높이가 폭의 이 배수 이상일 때 (일본어·중국어 번역만). 조금 길쭉한 정도로는 가로가 더 잘 읽힌다 */
const VERTICAL_RATIO = 2;
/** 띄어쓰기 없이 이어 쓰는 글자: 가나, 한자, 전각 부호 (한글은 아니다) */
const SPACELESS = /[぀-ヿ㐀-鿿＀-￯　-〿…‥！？]/;

const DEBUG_MASK = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("mask");
const LH = 1.22;
const inset = (r: Box, k: number): Box => ({ x1: r.x1 + (r.x2 - r.x1) * k, y1: r.y1 + (r.y2 - r.y1) * k, x2: r.x2 - (r.x2 - r.x1) * k, y2: r.y2 - (r.y2 - r.y1) * k });
const detOf = (u: Unit) => u.detId.split("#")[0];

/**
 * 식자 미리보기. 번역문을 말풍선 자리에 얹어 그린다 (이미지 위에 겹쳐 놓는 SVG).
 * 원문을 지우는 인페인팅은 하지 않는다: 말풍선 안쪽을 이미지에서 찾아 원문 글자를 바탕색으로 지울 뿐이고(lib/bubbleMask.ts), 글꼴·줄 나눔은 자동이다.
 * 번역문이 말풍선에 들어가는지 눈으로 보려는 용도이지 완성된 식자가 아니다.
 *
 * 한 말풍선을 나눈 조각은 박스가 추정값이라 서로 겹친다. 그래서 조각들의 자리를 합친 뒤 글의 양에 비례해 다시 나눠 주고,
 * 흰 덮개를 모두 먼저 그린 다음 글을 얹는다 (뒤 조각의 덮개가 앞 조각의 글을 가리지 않게).
 *
 * 그림 위에 그려진 효과음은 지울 수 없고, 같은 효과음이 여러 번 그려져 있어도 검출되는 것은 일부뿐이다.
 * 그래서 덮어쓰지 않고, 번역을 작은 꼬리표로만 옆에 붙인다.
 */
export default function LetterLayer({
  width,
  height,
  units,
  translations,
  ocr,
  lang,
  imageUrl,
}: {
  width: number;
  height: number;
  units: Unit[];
  translations: Map<string, TranslationItem>;
  ocr: Map<string, OcrItem>;
  /** 도착 언어 코드 (줄 나눔 규칙에 쓴다) */
  lang?: string;
  /** 바탕 이미지. 여기서 말풍선 안쪽 모양을 읽는다 (없거나 읽기 전에는 검출 박스로 어림한다) */
  imageUrl?: string;
}) {
  // 말풍선 안쪽은 이 컴포넌트가 직접 찾는다. 예전에는 부르는 쪽이 찾아서 넘겼는데, 넘기지 않은 화면(결과물 보기)은
  // 예전의 흰 사각형 방식으로 그려졌다. 키는 단위 id, 나눈 조각은 검출 박스 id
  // 어느 이미지·단위에서 찾은 것인지 함께 둔다: 쪽을 바꾼 직후 새 이미지를 읽기 전까지 앞 쪽의 모양이 새 쪽에 쓰이지 않게
  const [found, setFound] = useState<{ imageUrl: string; units: Unit[]; map: Map<string, BubbleRegion> }>();
  const regions = found && found.imageUrl === imageUrl && found.units === units ? found.map : undefined;
  useEffect(() => {
    if (!imageUrl) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive) setFound({ imageUrl, units, map: findBubbleRegions(img, img.naturalWidth, img.naturalHeight, units) });
    };
    img.src = imageUrl;
    return () => {
      alive = false;
    };
  }, [imageUrl, units]);
  const regionOf = (u: Unit) => regions?.get(u.split ? detOf(u) : u.id);
  const minFs = width / 52; // 읽을 수 있는 최소 크기
  const maxFs = width / 20;
  const shown = units.filter((u) => {
    const t = translations.get(u.id);
    return t && t.skipped !== "sfx_keep" && t.translation.trim();
  });
  const isSfx = (u: Unit) => u.kind !== "bubble" && ocr.get(u.id)?.type === "sfx";
  const textOf = (u: Unit) => translations.get(u.id)!.translation;
  const amount = (u: Unit) => Math.max(2, wide(textOf(u).replace(/\s/g, "")));
  // 원문 글자 크기 어림: 글자 자리의 넓이를 원문 글의 양으로 나눈다 (줄 수는 OCR 이 줄바꿈을 빼먹으면 틀린다).
  // 쪽 전체의 기준 크기를 정하고 큰 글씨(이름, 외침)를 가려내는 데 쓴다
  const srcFsOf = (u: Unit) => {
    const b = u.textBox ?? inset(u.box, 0.1);
    return Math.sqrt(((b.x2 - b.x1) * (b.y2 - b.y1)) / Math.max(1.5, wide((ocr.get(u.id)?.text ?? "").replace(/\s/g, ""))));
  };

  // 나눈 조각의 자리: 같은 말풍선에서 나온 조각들의 자리를 합쳐 글의 양에 따라 다시 나눈다
  const slices = new Map<string, Box>();
  const groups = new Map<string, Unit[]>();
  for (const u of shown) if (u.split && !isSfx(u)) groups.set(detOf(u), [...(groups.get(detOf(u)) ?? []), u]);
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const bs = g.map((u) => u.textBox ?? u.box);
    // 조각들이 나눠 쓸 자리: 말풍선 안쪽을 찾았으면 그 사각형, 아니면 조각 박스를 합친 것
    const reg = regionOf(g[0]);
    const U0 = reg?.seat ?? { x1: Math.min(...bs.map((b) => b.x1)), y1: Math.min(...bs.map((b) => b.y1)), x2: Math.max(...bs.map((b) => b.x2)), y2: Math.max(...bs.map((b) => b.y2)) };
    // 위아래로 나눠 쓸 때는 사각형 자리(가장 넓은 사각형이라 납작하다) 대신 말풍선 안쪽의 세로 범위 전체를 쓴다:
    // 폭이 가장 넓은 줄의 절반 이상인 줄들. 줄마다의 실제 폭은 글을 앉힐 때 다시 본다
    const U = (() => {
      if (!reg) return U0;
      const ws = reg.rows.l.map((l, i) => (l < 0 ? 0 : reg.rows.r[i] - l));
      const wMax = Math.max(...ws);
      const ok = ws.map((w) => w >= wMax * 0.5);
      const a = ok.indexOf(true);
      const b = ok.lastIndexOf(true);
      if (a < 0) return U0;
      const pad = (b - a) * reg.rows.dy * 0.06;
      return { ...U0, y1: Math.min(U0.y1, reg.rows.y0 + a * reg.rows.dy + pad), y2: Math.max(U0.y2, reg.rows.y0 + b * reg.rows.dy - pad) };
    })();
    const mid = (b: Box, ax: "x" | "y") => (ax === "x" ? (b.x1 + b.x2) / 2 : (b.y1 + b.y2) / 2);
    const spread = (ax: "x" | "y") => Math.max(...bs.map((b) => mid(b, ax))) - Math.min(...bs.map((b) => mid(b, ax)));
    // 조각이 위아래로 놓였는지 옆으로 놓였는지
    const ax: "x" | "y" = spread("x") / (U.x2 - U.x1) > spread("y") / (U.y2 - U.y1) ? "x" : "y";
    const order = [...g].sort((a, b) => mid(a.textBox ?? a.box, ax) - mid(b.textBox ?? b.box, ax));
    // 글의 양(제곱근: 글씨 크기가 함께 줄어드니 높이는 양에 정비례하지 않는다)에 따라 나누되, 가장 작은 조각도 20%는 갖는다
    // 원문에서 더 크게 쓴 조각(이름, 외침)은 그만큼 자리를 더 준다: 안 그러면 짧은 이름이 가장 작은 글씨가 된다
    const minSrc = Math.min(...order.map(srcFsOf));
    const w = order.map((u) => Math.sqrt(amount(u)) * Math.min(2, Math.max(1, srcFsOf(u) / minSrc)));
    const sum = w.reduce((a, b) => a + b, 0);
    const share = w.map((x) => Math.max(0.2, x / sum));
    const total = share.reduce((a, b) => a + b, 0);
    // 위아래로 놓인 조각의 원문 자리가 서로 겹치지 않으면 그 자리를 그대로 쓴다 (설명 글 아래에 이름만 든 작은 말풍선이 붙은 꼴:
    // 양으로 나누면 경계가 두 말풍선의 이음매와 어긋난다). 경계는 두 자리 사이의 가운데
    const ob = order.map((u) => u.textBox ?? u.box);
    const apart = ax === "y" && reg != null && ob.every((b, i) => i === 0 || b.y1 >= ob[i - 1].y2 - 0.15 * Math.min(b.y2 - b.y1, ob[i - 1].y2 - ob[i - 1].y1));
    if (apart) {
      order.forEach((u, i) => {
        const y1 = i === 0 ? Math.min(U.y1, ob[0].y1) : (ob[i - 1].y2 + ob[i].y1) / 2;
        const y2 = i === order.length - 1 ? Math.max(U.y2, ob[i].y2) : (ob[i].y2 + ob[i + 1].y1) / 2;
        slices.set(u.id, { x1: U.x1, x2: U.x2, y1: y1 + 1, y2: y2 - 1 });
      });
      continue;
    }
    const len = ax === "y" ? U.y2 - U.y1 : U.x2 - U.x1;
    let pos = ax === "y" ? U.y1 : U.x1;
    order.forEach((u, i) => {
      const d = (share[i] / total) * len;
      slices.set(u.id, ax === "y" ? { x1: U.x1, x2: U.x2, y1: pos + 2, y2: pos + d - 2 } : { y1: U.y1, y2: U.y2, x1: pos + 2, x2: pos + d - 2 });
      pos += d;
    });
  }

  const fitted = shown
    .filter((u) => !isSfx(u))
    .map((u) => {
      const isBubble = u.kind === "bubble";
      // 덮는 자리: 원문 글자가 있던 텍스트 박스. 글을 앉히는 자리: 말풍선 안쪽 (타원에 들어가는 사각형)
      const base = u.textBox ?? inset(u.box, 0.1);
      const slice = slices.get(u.id);
      // 다른 단위의 글자 자리는 침범하지 않는다 (붙어 있는 두 말풍선은 검출 박스가 서로 겹친다)
      const others = shown.filter((x) => x.id !== u.id && !isSfx(x)).map((x) => x.textBox ?? inset(x.box, 0.1));
      const c0 = (base.y1 + base.y2) / 2;
      const clear = (bx: Box): Box => {
        const out = { ...bx };
        for (const o of others) {
          if (o.x2 <= out.x1 || o.x1 >= out.x2) continue;
          const c1 = (o.y1 + o.y2) / 2;
          // 내 텍스트 박스가 옆 말풍선의 글까지 품고 있을 때가 있다(검출기가 붙은 두 말풍선의 글을 하나로 잡은 경우). 그때도 물러난다.
          // 다만 자리의 3분의 1도 남지 않으면 물러나지 않는다 (그건 겹친 게 아니라 같은 자리다)
          const min = (bx.y2 - bx.y1) * 0.34;
          if (c1 > c0 && o.y1 < out.y2 && o.y1 - 3 - out.y1 >= min) out.y2 = o.y1 - 3;
          else if (c1 < c0 && o.y2 > out.y1 && out.y2 - (o.y2 + 3) >= min) out.y1 = o.y2 + 3;
        }
        return out;
      };
      // 말풍선 안쪽을 쓰되, 원문 글자가 있던 곳을 중심으로 잡는다 (붙은 말풍선이나 꼬리 때문에 박스의 중심과 글의 중심이 다를 때가 있다)
      const around = (): Box => {
        const I = inset(u.box, 0.1);
        if (!u.textBox) return inset(u.box, 0.12);
        const tx = (u.textBox.x1 + u.textBox.x2) / 2;
        const ty = (u.textBox.y1 + u.textBox.y2) / 2;
        const hw = Math.min(tx - I.x1, I.x2 - tx);
        const hh = Math.min(ty - I.y1, I.y2 - ty);
        if (hw < (u.textBox.x2 - u.textBox.x1) / 2 || hh < (u.textBox.y2 - u.textBox.y1) / 2) return I;
        return { x1: tx - hw, y1: ty - hh, x2: tx + hw, y2: ty + hh };
      };
      const region = regionOf(u);
      const seat: Box = slice ?? region?.seat ?? clear(isBubble && !u.split ? around() : base);
      // 번역 모델이 넣은 줄바꿈은 줄을 바꿔도 되는 자리로만 쓴다. 모델은 말풍선 모양을 모르고 넣은 것이라,
      // 그대로 지키면 긴 줄 하나에 맞추느라 글씨가 작아진다 (큰 말풍선에 세 줄짜리 작은 글씨). 빈 줄로 나눈 문단만 지킨다
      const paras = textOf(u)
        .split(/\n\s*\n/)
        .map((para) => para.split("\n").flatMap((l) => tokens(l.trim(), lang)))
        .filter((x) => x.length);
      const total = amount(u);
      const layout = (fs: number, w: number, breakLong = false) => paras.flatMap((p) => wrap(p, w / fs, breakLong));
      const fits = (fs: number, bx: Box) => {
        const w = bx.x2 - bx.x1;
        const ls = layout(fs, w);
        return ls.length * LH * fs <= bx.y2 - bx.y1 && Math.max(...ls.map(wide)) * fs <= w;
      };
      const best = (bx: Box) => {
        const w = bx.x2 - bx.x1;
        const h = bx.y2 - bx.y1;
        let fs = Math.min(maxFs, h * 0.7, Math.sqrt((w * h * 0.6) / total) * 1.15);
        while (fs > 4 && !fits(fs, bx)) fs *= 0.95;
        return fs;
      };
      let b = seat;
      let fs = best(b);
      // 자리가 모자라면 글씨를 더 줄이지 않고 자리를 넓힌다 (말풍선 밖으로 조금 나가더라도 읽을 수 있게, 쪽 밖으로는 나가지 않게).
      // 나눈 조각은 옆으로만 넓힌다: 위아래로 넓히면 옆 조각의 자리를 침범한다
      const mx = (seat.x1 + seat.x2) / 2;
      const my = (seat.y1 + seat.y2) / 2;
      // 말풍선 안쪽을 찾은 경우에는 넓히지 않는다: 아래에서 실제 모양에 맞춰 앉히고, 글은 말풍선 밖으로 나가지 않는다
      for (let k = 1.15; !region && fs < minFs && k <= (slice ? 1.6 : 2.3); k += 0.15) {
        const hw = ((seat.x2 - seat.x1) / 2) * k;
        const hh = ((seat.y2 - seat.y1) / 2) * (slice ? 1 : k);
        b = { x1: Math.max(0, mx - hw), y1: Math.max(0, my - hh), x2: Math.min(width, mx + hw), y2: Math.min(height, my + hh) };
        if (!slice) b = clear(b);
        fs = Math.min(best(b), minFs);
      }
      const srcFs = srcFsOf(u);
      // 말풍선 안쪽 모양을 아는 경우: 사각형이 아니라 줄마다 그 높이의 실제 폭에 맞춰 본다 (둥근 말풍선은 가운데 줄이 더 넓다).
      // 주어진 글자 크기에서, 줄 수가 가장 적게 나오는 줄 폭부터 시도해 모든 줄이 말풍선 안에 들어가는 배치를 찾는다
      const shapedAt = (fsWant: number, at: { x: number; y: number } | null, floor = fsWant * 0.45) => {
        if (!region) return null;
        const { rows } = region;
        // 세로 중심: 원문 글자가 있던 자리의 가운데. 들어가는 가장 큰 사각형의 가운데는 꼬리나 옆 말풍선 때문에 치우칠 수 있다
        const cy = slice || !at ? (seat.y1 + seat.y2) / 2 : at.y;
        // 나눈 조각은 제 몫의 높이를 넘지 않는다
        const hMax = slice ? seat.y2 - seat.y1 : Infinity;
        // 가로 중심: 조각은 제 몫의 높이에서 말풍선 안쪽의 가운데 (이름만 든 아래쪽 작은 말풍선은 위쪽과 중심이 다르다)
        const cx = (() => {
          if (!slice) return at ? at.x : (seat.x1 + seat.x2) / 2;
          const mids: number[] = [];
          for (let i = Math.max(0, Math.floor((seat.y1 - rows.y0) / rows.dy)); i <= Math.ceil((seat.y2 - rows.y0) / rows.dy) && i < rows.l.length; i++) if (rows.l[i] >= 0) mids.push((rows.l[i] + rows.r[i]) / 2);
          return mids.length ? mids.sort((a, b) => a - b)[Math.floor(mids.length / 2)] : (seat.x1 + seat.x2) / 2;
        })();
        const half = (ya: number, yb: number) => {
          let h = Infinity;
          for (let i = Math.floor((ya - rows.y0) / rows.dy); i <= Math.ceil((yb - rows.y0) / rows.dy); i++) {
            if (i < 0 || i >= rows.l.length || rows.l[i] < 0) return 0;
            h = Math.min(h, cx - rows.l[i], rows.r[i] - cx);
          }
          return h;
        };
        const sw = seat.x2 - seat.x1;
        // 같은 크기에서는 줄 수가 가장 적은 배치를 고르고, 글씨를 2할까지 줄이는 동안 줄 수가 더 줄어들면 그쪽을 쓴다
        // (두 글자씩 세 줄로 쪼개지는 것보다 조금 작은 글씨 두 줄이 낫다). 그래도 안 들어가면 더 줄인다
        const search = (breakLong: boolean) => {
          let pick: { fs: number; lines: string[]; cx: number; cy: number } | null = null;
          // 처음 들어간 크기. 줄 수를 줄이려고 글씨를 줄이는 것은 여기서 15%까지만 (그 아래로 계속 따라 내려가면 글씨가 한없이 작아진다)
          let first = 0;
          for (let fs = fsWant; fs >= Math.max(4, floor); fs *= 0.95) {
            // 줄 수를 줄이려고 글씨를 15%까지 줄이는 것은 배치가 보기 나쁠 때만 한다: 줄이 짧게 쪼개졌거나(가장 긴 줄이 7자 폭 아래)
            // 마지막 줄에 한두 낱말만 떨어졌을 때. 그렇지 않으면 5%까지만 본다: 넉넉한 말풍선에서 다섯 줄 대신 네 줄을
            // 고르느라 글씨가 작아져 안쪽을 절반만 채웠다 (16화 2쪽 한→일의 둘째 말풍선)
            if (first && pick) {
              const ws = pick.lines.map(wide);
              const poor = Math.max(...ws) < 7 || (ws.length > 1 && ws[ws.length - 1] < Math.max(...ws) * 0.45);
              if (fs < first * (poor ? 0.85 : 0.95)) break;
            }
            for (const k of [1.7, 1.45, 1.25, 1.1, 1, 0.85]) {
              const ls = layout(fs, sw * k, breakLong);
              if (ls.length * LH * fs > hMax) continue;
              const top = cy - (ls.length * LH * fs) / 2;
              if (!ls.every((l, i) => (wide(l) * fs) / 2 + fs * 0.25 <= half(top + i * LH * fs, top + (i + 1) * LH * fs))) continue;
              if (!pick || ls.length < pick.lines.length) pick = { fs, lines: ls, cx, cy };
              first ||= fs;
              break;
            }
          }
          return pick;
        };
        const pick = search(false);
        // 낱말을 끊지 않고는 글씨가 기준의 6할 아래로 내려가면, 긴 낱말을 끊는 것을 허용해 다시 찾는다 (「コリアン/ダー!」)
        if (!pick || pick.fs < fsWant * 0.6) {
          const loose = search(true);
          if (loose && loose.fs > (pick?.fs ?? 0) * 1.15) return loose;
        }
        return pick;
      };
      // 원문 글자 자리의 가운데에 앉히는 것이 기본이다. 거기서는 글씨가 눈에 띄게 작아지고(원문이 한쪽에 붙어 있던 말풍선),
      // 안쪽 사각형의 가운데에서는 더 크게 들어가면 그쪽을 쓴다
      const shaped = (fsWant: number) => {
        if (!region) return null;
        const a = shapedAt(fsWant, region.center);
        if (slice || (a && a.fs >= fsWant * 0.85)) return a;
        const b2 = shapedAt(fsWant, null);
        return b2 && b2.fs > (a?.fs ?? 0) * 1.15 ? b2 : a ?? b2;
      };
      // 세로쓰기: 폭보다 높이가 큰 말풍선에 일본어·중국어를 넣을 때. 오른쪽 단부터 왼쪽으로, 단마다 그 자리의 실제 높이에 맞춘다
      const tall = (lang === "ja" || lang === "zh") && !!region && !slice && (u.box.y2 - u.box.y1) / (u.box.x2 - u.box.x1) >= VERTICAL_RATIO && !/[A-Za-z0-9]{2,}/.test(textOf(u));
      const vertical = (fsWant: number) => {
        if (!tall || !region) return null;
        const { rows } = region;
        const cx = region.center.x;
        const cy = region.center.y;
        const ci = Math.round((cy - rows.y0) / rows.dy);
        // x 자리에 폭 fs 의 단을 세웠을 때 쓸 수 있는 세로 범위
        const span = (x: number, fs: number) => {
          const ok = (i: number) => i >= 0 && i < rows.l.length && rows.l[i] >= 0 && rows.l[i] <= x - fs * 0.6 && rows.r[i] >= x + fs * 0.6;
          if (!ok(ci)) return null;
          let a = ci, b = ci;
          while (ok(a - 1)) a--;
          while (ok(b + 1)) b++;
          return [rows.y0 + a * rows.dy, rows.y0 + b * rows.dy] as const;
        };
        // 세로쓰기에서 옆으로 눕는 반각 부호는 전각으로 바꾼다
        const full = (t: string) => t.replace(/!/g, "！").replace(/\?/g, "？").replace(/~/g, "〜").replace(/\s+/g, "");
        const pieces = paras.map((p) => p.map((t) => full(t.startsWith(" ") ? t.slice(1) : t)));
        const count = pieces.flat().reduce((n, t) => n + [...t].length, 0);
        const columns = (n: number) => {
          const cols: string[] = [];
          for (const para of pieces) {
            let cur = "";
            for (const t of para) {
              if ([...t].length > n) {
                if (cur) cols.push(cur);
                const parts = breakPiece(t, n);
                cols.push(...parts.slice(0, -1));
                cur = parts[parts.length - 1];
              } else if (cur && [...(cur + t)].length > n) {
                cols.push(cur);
                cur = t;
              } else cur += t;
            }
            if (cur) cols.push(cur);
          }
          return cols;
        };
        const colW = 1.25;
        for (let fs = fsWant; fs >= Math.max(4, fsWant * 0.45); fs *= 0.95) {
          for (let k = Math.max(1, pieces.length); k <= 6; k++) {
            for (const n of [Math.ceil(count / k), Math.ceil(count / k) + 1, Math.ceil(count / k) + 2]) {
              const cols = columns(Math.max(2, n));
              const hs = cols.map((c) => [...c].length * fs);
              const top = cy - Math.max(...hs) / 2;
              const xs = cols.map((_, i) => cx + (cols.length * colW * fs) / 2 - colW * fs * (i + 0.5));
              const fitsAll = cols.every((_, i) => {
                const sp = span(xs[i], fs);
                return sp != null && top >= sp[0] + fs * 0.2 && top + hs[i] <= sp[1] - fs * 0.2;
              });
              if (fitsAll) return { fs, cols, xs, top };
            }
          }
        }
        return null;
      };
      // 이 말풍선에 들어가는 가장 큰 글씨: 사각형이 아니라 실제 모양으로 잰다. 쪽 전체의 기준 크기를 정하는 데 쓴다.
      // 사각형으로 재면 둥근 말풍선의 6~7할만 쓰는 것으로 계산돼 기준 크기가 작게 잡히고, 모든 말풍선의 글이 안쪽을 덜 채운다
      const shapeMax = region ? (shapedAt(maxFs * 1.6, slice ? null : region.center, 4)?.fs ?? fs) : fs;
      return { u, isBubble, base, b, fit: Math.max(fs, shapeMax), layout, srcFs, region, expanded: b !== seat, shaped, vertical };
    });

  // 글자 크기를 쪽 단위로 맞춘다. 말풍선마다 들어가는 최대 크기로 넣으면 빈 말풍선의 글만 커져서 크기가 제각각이 된다.
  // 원문에서 유난히 크게 쓴 줄(이름, 외침)은 그 비율만큼 크게 두고, 나머지는 한 크기를 쓴다. 자리가 모자란 말풍선만 더 작아진다
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 1;
  const srcMed = med(fitted.filter((f) => f.isBubble).map((f) => f.srcFs)) || 1;
  const emph = (f: (typeof fitted)[number]) => {
    const e = f.srcFs / srcMed;
    return e > 1.3 ? Math.min(e, 2) : 1;
  };
  const sizes = fitted.map((f) => f.fit / emph(f)).sort((a, b) => a - b);
  // 기준 크기: 말풍선의 절반이 이 크기로 들어가는 값(가운데 값). 글이 빽빽한 말풍선에 맞추면(아래쪽 4분의 1)
  // 여유 있는 말풍선까지 전부 작아져 안쪽을 덜 채운다. 빽빽한 말풍선만 기준보다 작아진다
  const pageFs = Math.max(minFs, Math.min(maxFs, sizes[Math.floor(sizes.length * 0.5)] ?? minFs));
  const laid = fitted.map((f) => {
      const { u, isBubble, base, b, layout, region } = f;
      const want = pageFs * emph(f);
      // 모양에 맞춘 배치가 되면 그걸 쓴다: 사각형에 맞춘 크기(f.fit)보다 클 수 있다
      const sh = f.shaped(want);
      // 세로쓰기가 되는 말풍선이면 가로로 넣었을 때보다 글씨가 작아지지 않을 때 세로로 넣는다
      const vt = f.vertical(want);
      const vert = vt && (!sh || vt.fs >= sh.fs) ? vt : null;
      const fs = vert ? vert.fs : sh ? sh.fs : Math.min(f.fit, want);
      const lines = sh ? sh.lines : layout(fs, b.x2 - b.x1);
      const textW = Math.max(...lines.map(wide)) * fs;
      const textH = lines.length * LH * fs;
      const cx = sh ? sh.cx : (b.x1 + b.x2) / 2;
      const cy = sh ? sh.cy : (b.y1 + b.y2) / 2;
      // 덮는 자리: 원문 글자가 있던 자리와 번역문이 실제로 차지하는 자리를 함께 덮는다
      const cover = {
        x1: Math.min(base.x1, cx - textW / 2) - 3,
        y1: Math.min(base.y1, cy - textH / 2) - 3,
        x2: Math.max(base.x2, cx + textW / 2) + 3,
        y2: Math.max(base.y2, cy + textH / 2) + 3,
      };
      const bold = ocr.get(u.id)?.tone === "shout" || !isBubble;
      // 말풍선 안쪽을 찾았고 글이 그 안에 앉았으면 사각형으로 덮지 않는다 (지울 모양을 따로 그린다)
      return { u, isBubble, cover: region && !f.expanded ? null : cover, lines, fs, cx, top: cy - textH / 2, bold, vert };
    });

  const noteFs = width / 62;
  return (
    <svg className="letter-layer" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
      {/* 원문 지우기: 말풍선 안쪽을 찾은 곳은 그 모양대로 바탕색으로, 못 찾은 곳은 흰 사각형으로 */}
      {[...new Map(fitted.filter((f) => f.region).map((f) => [f.region!.erase, f.region!])).values()].map((r, i) => (
        <g key={`e${i}`} fill={r.bg}>
          <path d={r.erase} />
          {r.ink && <path d={r.ink} />}
        </g>
      ))}
      {laid.map(({ u, cover, isBubble }) =>
        cover ? <rect key={u.id} x={cover.x1} y={cover.y1} width={cover.x2 - cover.x1} height={cover.y2 - cover.y1} rx={Math.min(cover.x2 - cover.x1, cover.y2 - cover.y1) * 0.18} fill="#fff" fillOpacity={isBubble ? 0.98 : 0.85} /> : null,
      )}
      {laid.map(({ u, lines, fs, cx, top, bold, vert }) =>
        vert ? (
          <g key={u.id}>
            {vert.cols.map((c, i) => (
              <text key={i} className="letter" x={vert.xs[i]} y={vert.top} fontSize={fs} fontWeight={bold ? 800 : 500} style={{ writingMode: "vertical-rl" }}>
                {c}
              </text>
            ))}
          </g>
        ) : (
          <text key={u.id} className="letter" textAnchor="middle" fontSize={fs} fontWeight={bold ? 800 : 500}>
            {lines.map((l, i) => (
              <tspan key={i} x={cx} y={top + (i + 0.8) * LH * fs}>
                {l}
              </tspan>
            ))}
          </text>
        ),
      )}
      {/* 주소에 ?mask=1 을 붙이면 찾은 말풍선 안쪽(초록), 그 안의 사각형(빨강), 글의 중심(파랑)을 겹쳐 보여 준다 */ DEBUG_MASK &&
        [...new Map(fitted.filter((f) => f.region).map((f) => [f.region!.erase, f.region!])).values()].map((r, i) => (
          <g key={`d${i}`}>
            <path d={`M${r.rows.l.map((l, k) => (l < 0 ? null : `${l} ${r.rows.y0 + k * r.rows.dy}`)).filter(Boolean).join("L")}L${r.rows.r.map((x, k) => (x < 0 ? null : `${x} ${r.rows.y0 + k * r.rows.dy}`)).filter(Boolean).reverse().join("L")}Z`} fill="rgba(0,200,0,0.35)" />
            <rect x={r.seat.x1} y={r.seat.y1} width={r.seat.x2 - r.seat.x1} height={r.seat.y2 - r.seat.y1} fill="none" stroke="red" strokeWidth={3} />
            <circle cx={r.center.x} cy={r.center.y} r={5} fill="blue" />
          </g>
        ))}
      {(() => {
        // 그림 위 효과음: 덮지 않고 번역을 꼬리표로 붙인다 (식자가 아니라 주석임이 보이게 어두운 바탕).
        // 같은 효과음이 여러 군데 그려져 있으면 꼬리표는 맨 위 것 하나에만 붙이고 개수를 적는다 (다섯 개가 겹쳐 보이던 것)
        const byText = new Map<string, Unit[]>();
        for (const u of shown.filter(isSfx)) {
          const k = `${ocr.get(u.id)?.text ?? ""}\u0001${textOf(u)}`.replace(/\s+/g, "");
          byText.set(k, [...(byText.get(k) ?? []), u]);
        }
        return [...byText.values()].map((g) => {
          const u = [...g].sort((a, b) => a.box.y1 - b.box.y1)[0];
          const label = `효과음${g.length > 1 ? ` ×${g.length}` : ""}: ${textOf(u).replace(/\s+/g, " ")}`;
          const w = (wide(label) + 1.2) * noteFs;
          const h = noteFs * 1.7;
          const x = Math.min(Math.max(0, u.box.x1), width - w);
          const y = Math.max(0, u.box.y1 - h - 2);
          return (
            <g key={u.id}>
              <rect x={x} y={y} width={w} height={h} rx={h / 2} fill="#111" fillOpacity={0.82} />
              <text className="letter note" x={x + w / 2} y={y + h * 0.7} textAnchor="middle" fontSize={noteFs} fontWeight={600}>
                {label}
              </text>
            </g>
          );
        });
      })()}
    </svg>
  );
}
