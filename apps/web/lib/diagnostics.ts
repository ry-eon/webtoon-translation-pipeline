/**
 * 단계별 자동 진단.
 *
 * 정답 없이도 알 수 있는 "의심 신호"를 단계별로 모은다. 신호는 오류 확정이 아니라
 * 사람이 먼저 들여다볼 후보다. 각 신호는 그 단계의 출력만으로(또는 바로 앞 단계와의
 * 불일치로) 계산해서, 뒤 단계의 문제를 앞 단계 탓으로 돌리지 않게 한다.
 */
import { parseDirection } from "./languages";
import { chrF, lengthRatio, tooLong } from "./scoring";
import type { DiagStage, RunResult } from "./types";

export interface Finding {
  stage: DiagStage;
  /** warn: 틀렸을 가능성이 있어 확인이 필요 / info: 알아 두면 되는 참고 */
  level: "warn" | "info";
  code: string;
  message: string;
  unitId?: string;
  variant?: string;
}

export const STAGE_KO: Record<DiagStage, string> = {
  detect: "검출",
  order: "읽는 순서",
  ocr: "OCR",
  speaker: "화자",
  translate: "번역",
  judge: "평가(Judge)",
};
export const DIAG_STAGES: DiagStage[] = ["detect", "order", "ocr", "speaker", "translate", "judge"];

const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
const letters = (s: string) => [...s.replace(/[\s\p{P}\p{S}\d]/gu, "")].length;

function iou(a: { x1: number; y1: number; x2: number; y2: number }, b: typeof a) {
  const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  if (w <= 0 || h <= 0) return 0;
  const i = w * h;
  return i / ((a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - i);
}

export function diagnose(r: RunResult): Finding[] {
  const out: Finding[] = [];
  const { src: srcLang, tgt: tgtLang } = parseDirection(r.direction);
  const src = srcLang.code;
  // 원문과 번역 언어가 같은 문자를 쓰면(영어↔스페인어 등) 글자만으로는 어느 언어인지 가릴 수 없다
  const scriptsDiffer = srcLang.scriptFamily !== tgtLang.scriptFamily;
  const ocrOf = new Map(r.ocr.map((o) => [o.id, o]));
  const n = (id: string) => `#${(r.units.find((u) => u.id === id)?.order ?? 0) + 1}`;

  // ───── 검출 ─────
  for (const u of r.units) {
    // VLM 이 찾아 추가한 단위는 검출 점수가 없다 (0 으로 저장됨): 임계값 경고의 대상이 아니다
    if (u.score < 0.6 && !u.recovered)
      out.push({ stage: "detect", level: "warn", code: "low_conf", unitId: u.id, message: `${n(u.id)} confidence ${u.score.toFixed(2)} — 임계값 근처의 박스` });
    if (u.pairing === "bubble_only")
      out.push({ stage: "detect", level: "info", code: "no_text_box", unitId: u.id, message: `${n(u.id)} 말풍선 외곽만 검출됨 (안쪽 텍스트 박스 없음)` });
    if (u.pairing === "text_only")
      out.push({ stage: "detect", level: "warn", code: "no_bubble", unitId: u.id, message: `${n(u.id)} 텍스트만 검출됨 (말풍선 외곽 누락) — crop 이 글자를 자를 수 있음` });
  }
  for (let i = 0; i < r.units.length; i++)
    for (let j = i + 1; j < r.units.length; j++)
      if (iou(r.units[i].box, r.units[j].box) > 0.3)
        out.push({ stage: "detect", level: "warn", code: "overlap", unitId: r.units[j].id, message: `${n(r.units[i].id)} 과 ${n(r.units[j].id)} 박스가 크게 겹침 — 중복 검출 또는 병합 실패 가능` });
  for (const d of r.dropped ?? [])
    out.push({ stage: "detect", level: "info", code: "dropped", message: `${d.detId} (conf ${d.score.toFixed(2)}) — OCR 이 '텍스트 없음'으로 판정해 제외. 검출 오탐이거나 빈 말풍선` });
  const multiTile = r.detection.boxes.filter((b) => (b.merged_from_tiles?.length ?? 0) > 1);
  if (multiTile.length)
    out.push({ stage: "detect", level: "info", code: "stitched", message: `타일 경계에서 조각을 합친 박스 ${multiTile.length}개 (${multiTile.map((b) => b.id).join(", ")}) — 위치 확인 필요` });

  for (const m of r.missedText ?? [])
    out.push({ stage: "detect", level: "warn", code: "unboxed", message: `박스 없는 텍스트 "${m.text}" (구간 ${m.segment + 1}) — VLM 이 보고한 검출 누락 후보. 이미지의 ? 표시 위치` });
  const recovered = r.units.filter((u) => u.recovered);
  if (recovered.length)
    out.push({ stage: "detect", level: "warn", code: "recovered", unitId: recovered[0].id, message: `검출이 놓친 텍스트 ${recovered.length}개를 VLM 이 찾아 번역 단위로 추가함 (${recovered.map((u) => `#${u.order + 1}`).join(", ")}) — 박스는 추정 위치` });
  const splitFrom = new Map<string, number>();
  for (const u of r.units) if (u.split) splitFrom.set(u.detId.split("#")[0], (splitFrom.get(u.detId.split("#")[0]) ?? 0) + 1);
  if (splitFrom.size)
    out.push({
      stage: "detect",
      level: "info",
      code: "split",
      unitId: r.units.find((u) => u.split)?.id,
      message: `검출 영역 ${splitFrom.size}개에 글 덩어리가 여럿이라 OCR 이 ${[...splitFrom.values()].reduce((a, b) => a + b, 0)}개 단위로 나눔 (${r.units.filter((u) => u.split).map((u) => n(u.id)).join(", ")}) — 붙은 말풍선을 검출기가 하나로 잡은 경우. 박스는 추정 위치`,
    });
  if (r.truth?.absorbed)
    out.push({ stage: "detect", level: "info", code: "truth_absorbed", message: `원본 블록 ${r.truth.absorbed}개가 따로 잡히지 않고 다른 말풍선의 판독에 들어 있음 — 글자는 읽혔지만, 붙어 있는 말풍선이 하나로 합쳐졌을 수 있음` });
  for (const t of r.truth?.unmatched ?? [])
    out.push({ stage: "detect", level: "warn", code: "truth_missing", message: `원본 텍스트 "${t}" 가 어떤 말풍선과도 맞지 않음 — 검출 누락이거나 OCR 이 크게 틀림` });

  // ───── 읽는 순서 ─────
  if (r.truth?.order && r.truth.order.pairs > 0) {
    const { geo, final, pairs } = r.truth.order;
    const pc = (x: number) => `${Math.round(x * 100)}%`;
    out.push({
      stage: "order",
      level: final < 1 ? "warn" : "info",
      code: "order_truth",
      message:
        `샘플에 붙인 읽는 순서 정답과 비교 (이웃한 ${pairs}쌍. 원본 SVG 의 순서가 아니라 쪽을 읽고 따로 붙인 라벨): 좌표 규칙 ${pc(geo)} → 최종 ${pc(final)}` +
        (final > geo ? " — VLM 보정이 순서를 바로잡음" : final < geo ? " — VLM 보정이 맞던 순서를 틀리게 바꿈" : geo < 1 ? " — 보정 후에도 틀린 곳이 남음" : ""),
    });
  }
  for (const u of r.units)
    if (u.orderSource === "vlm" && u.geoOrder !== u.order)
      out.push({ stage: "order", level: "info", code: "vlm_moved", unitId: u.id, message: `${n(u.id)} VLM 이 순서를 바꿈 (기하 정렬로는 ${u.geoOrder + 1}번째)` });
  for (const s of r.segments) {
    const inSeg = r.units.filter((u) => u.segment === s.index);
    if (s.ambiguous && inSeg.length > 1 && inSeg.every((u) => u.orderSource === "geometry"))
      out.push({ stage: "order", level: "warn", code: "ambiguous_kept", unitId: inSeg[0].id, message: `구간 ${s.index + 1}: 배치가 애매한데 기하 순서가 그대로 쓰임 (VLM 보정 꺼짐·실패, 또는 VLM 이 동의)` });
  }

  // ───── OCR ─────
  const density = r.units.map((u) => letters(ocrOf.get(u.id)?.text ?? "") / Math.max(1, (u.box.x2 - u.box.x1) * (u.box.y2 - u.box.y1)));
  const median = [...density].sort((a, b) => a - b)[Math.floor(density.length / 2)] ?? 0;
  r.units.forEach((u, i) => {
    const o = ocrOf.get(u.id);
    if (!o) return;
    const L = letters(o.text);
    if (r.ocrEdited?.[u.id] != null)
      out.push({ stage: "ocr", level: "info", code: "edited", unitId: u.id, message: `${n(u.id)} 사람이 원문을 수정함 (원래: "${r.ocrEdited[u.id]}")` });
    if (o.type === "dialogue" || o.type === "thought" || o.type === "narration") {
      if (L >= 2 && count(o.text, srcLang.script) / L < 0.5 && srcLang.scriptFamily !== "kana")
        out.push({ stage: "ocr", level: "warn", code: "wrong_script", unitId: u.id, message: `${n(u.id)} 원문 언어(${src}) 문자가 절반 미만 — 오인식이거나 다른 언어의 텍스트` });
      if (u.kind === "bubble" && median > 0 && L > 0 && density[i] < median * 0.25)
        out.push({ stage: "ocr", level: "warn", code: "sparse", unitId: u.id, message: `${n(u.id)} 말풍선 크기에 비해 글자가 적음 — 일부 줄 누락 가능` });
    }
    if (o.cer != null && o.cer > 0.1)
      out.push({ stage: "ocr", level: "warn", code: "cer", unitId: u.id, message: `${n(u.id)} 원본과 다름 (문자 오류율 ${(o.cer * 100).toFixed(0)}%) — 정답: "${o.truth}"` });
    else if (o.agreement != null && o.agreement < 0.8 && o.reread)
      out.push({ stage: "ocr", level: "info", code: "reread", unitId: u.id, message: `${n(u.id)} 두 모델의 판독이 달라 확대해 다시 읽음 — "${o.text.replace(/\n/g, " ")}" 로 정함 (다른 판독: "${o.altText}")` });
    else if (o.agreement != null && o.agreement < 0.8)
      out.push({ stage: "ocr", level: "warn", code: "disagree", unitId: u.id, message: `${n(u.id)} 두 모델의 판독이 다름 (일치도 ${o.agreement}) — 다른 판독: "${o.altText}"` });
    if (/(.)\1{5,}/.test(o.text.replace(/[.…!?~ㅋㅎー\s]/g, "")))
      out.push({ stage: "ocr", level: "warn", code: "repeat", unitId: u.id, message: `${n(u.id)} 같은 글자가 길게 반복됨 — 환각 가능` });
  });

  // ───── 화자 ─────
  if (r.cast?.length) {
    for (const u of r.units) {
      const o = ocrOf.get(u.id);
      if ((o?.type === "dialogue" || o?.type === "thought") && !o.speaker)
        out.push({ stage: "speaker", level: "warn", code: "unknown", unitId: u.id, message: `${n(u.id)} ${o.type === "thought" ? "속마음" : "대사"}인데 화자를 정하지 못함 — 말투가 일관되지 않을 수 있음` });
      // 그림(꼬리·위치)이 아니라 대사 내용이나 추측으로 정한 화자는 틀릴 가능성이 높다
      if (o?.speaker && (o.speakerBasis === "content" || o.speakerBasis === "offscreen"))
        out.push({ stage: "speaker", level: "info", code: `weak_basis:${o.speakerBasis}:${o.speaker}`, unitId: u.id, message: `${n(u.id)} 화자를 그림이 아니라 ${o.speakerBasis === "content" ? "대사 내용" : "화면 밖 추정"}으로 정함 — 확인 필요` });
      if (o?.speaker && r.castBoxes?.length && !r.castBoxes.some((b) => b.id === o.speaker && b.segment === u.segment) && o.speakerBasis !== "offscreen")
        out.push({ stage: "speaker", level: "warn", code: "not_located", unitId: u.id, message: `${n(u.id)} 화자로 지정된 인물이 이 장면에서 발견되지 않음` });
    }
    for (const c of r.cast) {
      if (c.maybe) out.push({ stage: "speaker", level: "warn", code: "maybe_same", message: `${c.name} (${c.id}) — 새로 등록했지만 ${r.cast.find((x) => x.id === c.maybe)?.name ?? c.maybe} 와 같은 인물일 수 있음. 등록부에서 확정 필요` });
      if (c.tentative)
        out.push({ stage: "speaker", level: "warn", code: "tentative", message: `${c.name} (${c.id}) — 등록부의 이 인물로 보고 붙였지만 확신이 없음. 말투는 이어 썼다. 등록부에서 '같은 인물 맞음' 또는 '다른 인물'로 확정 필요${c.matchReason ? ` (근거: ${c.matchReason})` : ""}` });
      else if (c.match === "known" && c.confidence === "low") out.push({ stage: "speaker", level: "info", code: "low_match", message: `${c.name} (${c.id}) — 등록부의 인물과 일치한다고 봤지만 확신이 낮음` });
    }
    const names = r.cast.map((c) => c.name.trim());
    names.forEach((nm, i) => {
      if (names.indexOf(nm) !== i) out.push({ stage: "speaker", level: "warn", code: "dup", message: `"${nm}" 이름의 등장인물이 둘 이상 — 같은 인물이 나뉘었을 수 있음` });
    });
  } else if (r.variants.length) {
    out.push({ stage: "speaker", level: "info", code: "off", message: "장면 분석이 꺼져 있거나 실패해 화자 정보 없이 번역함" });
  }

  // ───── 번역 · Judge (설정별) ─────
  for (const v of r.variants) {
    const tag = r.variants.length > 1 ? `[${v.label}] ` : "";
    const evOf = new Map((v.evaluation?.bubbles ?? []).map((b) => [b.bubble_id, b]));
    for (const c of v.newTerms ?? [])
      out.push({ stage: "translate", level: "warn", code: "new_term", unitId: c.bubble_id, variant: v.label, message: `${tag}용어집에 없는 "${c.source}" 를 "${c.target}" (으)로 옮김 — 표기를 확정해 용어집에 넣어야 다음에도 같게 나온다` });
    for (const t of v.translations) {
      const id = t.bubble_id;
      const tr = t.translation;
      const add = (stage: DiagStage, level: Finding["level"], code: string, message: string) =>
        out.push({ stage, level, code, unitId: id, variant: v.label, message: `${tag}${n(id)} ${message}` });

      if (t.skipped) continue;
      // 역주가 확정을 요청하는 경우: 번역 모델이 스스로 불확실하다고 한 줄이다
      if (/미확정|확정 (후|필요)|확인 (필요|요망)|불확실|임의로|추정/.test(t.notes))
        add("translate", "warn", "note_flag", `역주가 확인을 요청함 — "${t.notes.slice(0, 80)}"`);
      if (t.failed) add("translate", "warn", "failed", `번역 호출이 실패해 비어 있음 — ${t.notes}`);
      else if (!tr) add("translate", "warn", "empty", "번역이 비어 있음 (모델 출력에서 누락)");
      else {
        if (tr.trim() === t.source.trim() && letters(tr) > 1) add("translate", "warn", "copied", "번역문이 원문과 동일");
        else if (scriptsDiffer && srcLang.scriptFamily !== "latin" && srcLang.scriptFamily !== "han" && count(tr, srcLang.script) >= 2) add("translate", "warn", "untranslated", `번역문에 원문 언어(${src}) 문자가 남아 있음`);
        const ratio = lengthRatio(t.source, tr);
        if (t.splitRepairedFrom) add("translate", "info", "split_repaired", `여러 말풍선에 걸친 문장을 다시 나눔 — 전: "${t.splitRepairedFrom}"`);
        if (t.splitIssue) add("translate", "warn", "split_issue", `여러 말풍선에 걸친 문장이 제대로 나뉘지 않음 (${t.splitIssue.slice(0, 120)})`);
        if (t.shortenedFrom) add("translate", "info", "shortened", `너무 길어 다시 번역함 (원문의 ${lengthRatio(t.source, t.shortenedFrom).toFixed(1)}배 → ${ratio.toFixed(1)}배) — 전: "${t.shortenedFrom.replace(/\n/g, " ")}"`);
        if (tooLong(t.source, tr)) add("translate", "warn", "too_long", `표시 폭이 원문의 ${ratio.toFixed(1)}배 — 말풍선에 안 들어갈 수 있음${t.shortenedFrom ? " (다시 번역한 뒤에도)" : ""}`);
        else if (ratio < 0.35 && letters(t.source) > 6) add("translate", "warn", "too_short", `표시 폭이 원문의 ${ratio.toFixed(1)}배 — 내용 누락 가능`);
      }
      const ev = evOf.get(id);
      if (!ev) continue;
      // 빈 번역은 위에서 이미 표시했으므로 규칙 검사의 같은 항목은 건너뛴다
      for (const e of ev.errors.filter((e) => e.origin === "rule" && !(e.subtype === "omission" && !tr)))
        add("translate", "warn", "rule", e.explanation);

      // Judge 자체에 대한 신호
      if (ev.runs && Math.max(...ev.runs) - Math.min(...ev.runs) >= 30)
        add("judge", "warn", "unstable", `Judge 를 ${ev.runs.length}번 돌린 점수가 ${ev.runs.join(" / ")} 로 갈림 — 이 말풍선의 판정은 불안정`);
      if (!ev.judged) add("judge", "warn", "not_judged", "Judge 출력에 이 말풍선이 없음 — 점수 100 은 '평가 안 됨'");
      for (const e of ev.errors.filter((e) => e.origin === "judge")) {
        const q = e.evidence.trim();
        if (q && !t.source.includes(q) && !tr.includes(q))
          add("judge", "warn", "bad_evidence", `근거로 든 구절 "${q.slice(0, 30)}" 이 원문·번역문에 없음 — 환각 가능`);
        if (!q) add("judge", "info", "no_evidence", `근거 구절 없이 ${e.category}/${e.severity} 판정`);
      }
      const ref = r.reference?.items[id];
      if (ref && tr && ev.judged) {
        const c = chrF(tr, ref);
        if (ev.score <= 50 && c >= 60) add("judge", "warn", "disagree_low", `Judge ${ev.score}점인데 공식 번역과 chrF ${c} 로 가까움 — Judge 오판 후보`);
        if (ev.score === 100 && c < 15 && letters(ref) > 4) add("judge", "info", "disagree_high", `Judge 100점인데 공식 번역과 chrF ${c} 로 많이 다름 — 의역이거나 Judge 가 놓친 오류`);
      }
    }
  }
  // A/B 점수 차이가 Judge 반복 편차 안쪽이면 차이를 믿기 어렵다
  if (r.variants.length === 2 && r.variants.every((v) => v.evaluation)) {
    const [ea, eb] = r.variants.map((v) => v.evaluation!);
    const spread = Math.max(...[ea, eb].map((e) => (e.pageScoreRuns ? Math.max(...e.pageScoreRuns) - Math.min(...e.pageScoreRuns) : 0)));
    const diff = Math.abs(ea.pageScore - eb.pageScore);
    if (!ea.pageScoreRuns)
      out.push({ stage: "judge", level: "info", code: "no_variance", message: `A/B 점수 차 ${diff.toFixed(1)}점 — Judge 를 한 번만 돌려서 이 차이가 편차보다 큰지 알 수 없음 (설정 → Judge 반복 횟수)` });
    else if (diff <= spread)
      out.push({ stage: "judge", level: "warn", code: "within_noise", message: `A/B 점수 차 ${diff.toFixed(1)}점이 Judge 반복 편차 ${spread.toFixed(1)}점 이내 — 두 설정의 차이로 보기 어려움` });
  }
  // 같은 번역문에 다른 점수 = Judge 비일관
  if (r.variants.length === 2 && r.variants.every((v) => v.evaluation)) {
    const [a, b] = r.variants;
    const eb = new Map(b.evaluation!.bubbles.map((x) => [x.bubble_id, x]));
    const tb = new Map(b.translations.map((x) => [x.bubble_id, x.translation]));
    for (const ea of a.evaluation!.bubbles) {
      const ta = a.translations.find((t) => t.bubble_id === ea.bubble_id)?.translation;
      const other = eb.get(ea.bubble_id);
      if (ta && other && ta === tb.get(ea.bubble_id)) {
        const ja = ea.errors.filter((e) => e.origin === "judge").length;
        const jb = other.errors.filter((e) => e.origin === "judge").length;
        if (ja !== jb)
          out.push({ stage: "judge", level: "warn", code: "inconsistent", unitId: ea.bubble_id, message: `${n(ea.bubble_id)} A·B 번역문이 같은데 Judge 오류 수가 다름 (${ja} vs ${jb}) — Judge 비일관` });
      }
    }
  }
  if (r.judgeProbe && !probeTooSmall(r.judgeProbe)) {
    const p = r.judgeProbe;
    const caught = p.items.filter((x) => x.caught).length;
    const missed = p.items.filter((x) => !x.caught);
    out.push({
      stage: "judge",
      level: missed.length || p.controls.flagged ? "warn" : "info",
      code: "probe",
      message: `오류 주입 검사: 넣은 오류 ${p.items.length}개 중 ${caught}개를 잡음 · 손대지 않은 ${p.controls.total}줄 중 ${p.controls.flagged}줄에 오류를 보고` + (missed.length ? ` — 놓친 것: ${missed.map((x) => `${n(x.bubble_id)} ${x.kind}`).join(", ")}` : ""),
    });
  }

  // 같은 사유가 여러 줄에 붙으면 한 줄로 묶는다 (같은 말이 열 번 나오면 다른 신호가 묻힌다)
  const FOLD: Record<string, (ids: string, count: number, key: string) => string> = {
    weak_basis: (ids, c, key) => {
      const [, basis, who] = key.split(":");
      return `화자 ${r.cast?.find((x) => x.id === who)?.name ?? who} 를 그림이 아니라 ${basis === "content" ? "대사 내용" : "화면 밖 추정"}으로 정한 줄 ${c}개 (${ids}) — 그 컷에 화자가 그려지지 않았을 때 생긴다. 맞는지 확인 필요`;
    },
    disagree_high: (ids, c) => `Judge 100점인데 공식 번역과 chrF 가 낮은 줄 ${c}개 (${ids}) — 공식 번역이 의역이면 정상이다. 짧은 문장은 표현만 달라도 chrF 가 낮게 나온다`,
    too_long: (ids, c) => `표시 폭이 원문의 1.6배를 넘는 줄 ${c}개 (${ids}) — 말풍선에 안 들어갈 수 있음`,
  };
  const folded: Finding[] = [];
  const groups = new Map<string, Finding[]>();
  for (const f of out) {
    const base = f.code.split(":")[0];
    if (!FOLD[base] || !f.unitId) folded.push(f);
    else {
      const k = `${f.stage}|${f.code}|${f.variant ?? ""}`;
      if (!groups.has(k)) {
        groups.set(k, []);
        folded.push(f); // 자리 표시: 아래에서 묶음으로 바꾼다
      }
      groups.get(k)!.push(f);
    }
  }
  return folded.map((f) => {
    const g = groups.get(`${f.stage}|${f.code}|${f.variant ?? ""}`);
    if (!g || g[0] !== f || g.length < 3) return f;
    const tag = f.variant && r.variants.length > 1 ? `[${f.variant}] ` : "";
    return { ...f, unitId: undefined, message: tag + FOLD[f.code.split(":")[0]](g.map((x) => n(x.unitId!)).join(", "), g.length, f.code) };
  }).concat([...groups.values()].filter((g) => g.length < 3).flatMap((g) => g.slice(1)));

}

/** 사람 판정(annotations)을 관찰 로그용 Markdown 으로 */
export function annotationsMarkdown(r: RunResult): string {
  const ann = r.annotations ?? {};
  const ids = Object.keys(ann);
  const counts = Object.fromEntries(DIAG_STAGES.map((s) => [s, ids.filter((id) => ann[id].stage === s).length]));
  const ocrOf = new Map(r.ocr.map((o) => [o.id, o.text]));
  const lines = [
    `### ${r.image.name} (${r.direction}, ${r.createdAt.slice(0, 10)})`,
    `- 모델: OCR ${r.ocrModel.model}${r.variants.map((v) => ` · 번역 ${v.label} ${v.config.translate.model} · Judge ${v.config.judge.model}`).join("")}`,
    `- 말풍선 ${r.units.length}개 중 문제 표시 ${ids.length}개 — ${DIAG_STAGES.map((s) => `${STAGE_KO[s]} ${counts[s]}`).join(" · ")}`,
    "",
    "| # | 문제 단계 | 원문 | 번역 | 메모 |",
    "|---|---|---|---|---|",
  ];
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  for (const u of r.units) {
    const a = ann[u.id];
    if (!a) continue;
    const tr = r.variants.map((v) => v.translations.find((t) => t.bubble_id === u.id)?.translation ?? "").join(" / ");
    lines.push(`| ${u.order + 1} | ${STAGE_KO[a.stage]} | ${cell(ocrOf.get(u.id) ?? "")} | ${cell(tr)} | ${cell(a.note)} |`);
  }
  return lines.join("\n");
}

/** 오류 주입 검사의 표본이 너무 작은가. 줄이 몇 개 없는 쪽은 주입 4개·대조 1개 같은 결과가 나오는데, 그 숫자는 아무것도 말해 주지 않는다 */
export function probeTooSmall(p: NonNullable<RunResult["judgeProbe"]>): boolean {
  return p.items.length < 5 || p.controls.total < 3;
}
