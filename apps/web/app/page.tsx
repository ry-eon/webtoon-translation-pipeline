"use client";

import { useEffect, useRef, useState } from "react";
import PipelineFlow from "@/components/PipelineFlow";
import ReaderView from "@/components/ReaderView";
import RegistryPanel from "@/components/RegistryPanel";
import ResultView, { type Tab } from "@/components/ResultView";
import StageEditor, { type StepId } from "@/components/StageEditor";
import SettingsModal, { ModelPicker, type ModelCache } from "@/components/SettingsModal";
import { baseFromResult, extractReference, runBase, runDetect, runJudgeProbe, runConsistency, runPairwise, runVariant, type DetectRun, variantFromSettings, type VariantConfig } from "@/lib/pipeline";
import { directionOf, LANGUAGES, parseDirection, VERIFIED_DIRECTIONS } from "@/lib/languages";
import { matchTruth, orderAgreement, snapToTruth } from "@/lib/scoring";
import { createWork, listWorks, openWork, type WorkInfo } from "@/lib/registry";
import { loadSettings, saveSettings, defaultSettings } from "@/lib/settings";
import type { Annotation, Progress, RunResult, Settings } from "@/lib/types";

type Mode = "simple" | "detail" | "read";

interface Sample {
  id: string;
  title: string;
  image: string;
  reference?: string;
  result?: string;
  direction?: string;
  credits: string;
  /** 원본 텍스트(정답) 파일: { ko: string[], ja: string[], en: string[] } */
  truth?: string;
  /** 원문 이미지의 출처에 대한 주의 (번역본을 원문으로 쓴 경우 등) */
  provenance?: string;
  /** 샘플용 용어집 (공식 번역의 고유명사). 사용자가 직접 넣은 용어집이 없을 때만 적용 */
  glossary?: { source: string; target: string; note?: string }[];
}

export default function Home() {
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [loaded, setLoaded] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [models, setModels] = useState<ModelCache>({});

  const [samples, setSamples] = useState<Sample[]>([]);
  const [sample, setSample] = useState<Sample | null>(null);
  const [image, setImage] = useState<Blob | null>(null);
  const [imageName, setImageName] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [refImage, setRefImage] = useState<Blob | null>(null);

  const [compare, setCompare] = useState(false);
  const [vb, setVb] = useState<VariantConfig | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const refFileRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<Tab>("detect");
  // 간단히 보기(처음 보는 사람용) / 단계별 분석(문제를 파고드는 사람용)
  const [mode, setModeState] = useState<Mode>("read");
  const [refUrl, setRefUrl] = useState("");
  const [introOpen, setIntroOpen] = useState(true);
  const [editStep, setEditStep] = useState<StepId | null>(null);
  const simple = mode !== "detail";
  const reading = mode === "read";
  // 캐릭터 등록부 (로컬 전용). 작품을 고르면 화자·캐릭터 단계가 인물을 등록부와 대조한다
  const [worksOn, setWorksOn] = useState(false);
  const [works, setWorks] = useState<WorkInfo[]>([]);
  const [workId, setWorkIdState] = useState("");
  const [showRegistry, setShowRegistry] = useState(false);
  const work = works.find((w) => w.id === workId);
  function setWorkId(id: string) {
    setWorkIdState(id);
    try {
      localStorage.setItem("wtp.work", id);
    } catch {
      /* 이번 세션에만 적용 */
    }
  }
  async function refreshWorks() {
    const r = await listWorks();
    setWorksOn(r.available);
    setWorks(r.works);
    return r.works;
  }
  async function addWork() {
    const name = window.prompt("작품 이름 (캐릭터 등록부를 이 이름으로 만듭니다)")?.trim();
    if (!name) return;
    try {
      const w = await createWork(name);
      await refreshWorks();
      setWorkId(w.id);
    } catch (e) {
      setProgress({ stage: "error", message: (e as Error).message });
    }
  }
  function setMode(m: Mode) {
    setModeState(m);
    // 주소로 들어온 보기 방식·샘플 지정은 한 번만 쓴다
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
    try {
      localStorage.setItem("wtp.mode", m);
    } catch {
      /* 저장소 사용 불가 — 이번 세션에만 적용 */
    }
  }
  // 비동기 콜백(샘플 선택 직후의 검출 미리보기)에서 최신 설정을 읽기 위한 참조
  const samplesRef = useRef<Sample[]>([]);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  /** OCR·번역·Judge 에 지정된 제공자의 키가 모두 있는가 (직접 지정 제공자는 키 없는 로컬 서버일 수 있다) */
  const hasKeys = (["ocr", "translate", "judge"] as const).every((st) => {
    const p = settings.stages[st].provider;
    return p === "claude-cli" || (p === "custom" ? !!settings.providers[p].baseUrl : !!settings.providers[p].apiKey);
  });

  /** 검출까지만 끝난 결과. LLM 을 쓰지 않으므로 키 없이 만들 수 있다 */
  function detectOnlyResult(d: DetectRun, s: Settings, name: string, smp: Sample | null): RunResult {
    return {
      schema: "webtoon-pipeline-result/v1",
      createdAt: new Date().toISOString(),
      image: { name, width: d.detection.image.width, height: d.detection.image.height, src: smp?.image },
      direction: s.options.direction,
      detection: d.detection,
      units: d.units,
      segments: d.segments,
      ocr: [],
      ocrModel: s.stages.ocr,
      baseTimings: [d.timing],
      baseCalls: [],
      variants: [],
      credits: smp?.credits,
    };
  }

  /** 이미지를 고르면 바로 검출 단계까지 보여준다 (키 불필요) */
  async function previewDetect(blob: Blob, name: string, smp: Sample | null) {
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    try {
      const d = await runDetect(blob, settingsRef.current, setProgress, ac.signal);
      d.bitmap.close();
      if (ac.signal.aborted) return;
      setResult(detectOnlyResult(d, settingsRef.current, name, smp));
      setTab("detect");
      setProgress({ stage: "done", message: "검출까지 완료. OCR 부터는 [실행]을 누르세요." });
    } catch (e) {
      if ((e as Error).name !== "AbortError") setProgress({ stage: "error", message: (e as Error).message });
    } finally {
      if (abortRef.current === ac) setRunning(false);
    }
  }

  useEffect(() => {
    const initial = loadSettings();
    settingsRef.current = initial;
    setSettings(initial);
    setLoaded(true);
    try {
      const q = new URLSearchParams(window.location.search).get("mode");
      const m = q ?? localStorage.getItem("wtp.mode");
      if (m === "detail" || m === "read" || m === "simple") setModeState(m);
    } catch {
      /* ignore */
    }
    void refreshWorks().then((list) => {
      try {
        const saved = localStorage.getItem("wtp.work") ?? "";
        if (list.some((w) => w.id === saved)) setWorkIdState(saved);
      } catch {
        /* ignore */
      }
    });
    fetch("/samples/index.json")
      .then((r) => (r.ok ? r.json() : []))
      .then(async (raw: Sample[]) => {
        // 저장된 결과 파일이 실제로 있는 샘플만 '결과 포함'으로 표시한다
        const list = await Promise.all(
          raw.map(async (s) => {
            if (!s.result) return s;
            const ok = await fetch(s.result, { method: "HEAD" }).then((r) => r.ok).catch(() => false);
            return { ...s, result: ok ? s.result : undefined };
          }),
        );
        samplesRef.current = list;
        setSamples(list);
        const want = new URLSearchParams(window.location.search).get("sample");
        if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
        const first = list.find((s) => s.id === want) ?? list[0];
        if (first) pickSample(first);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (loaded) saveSettings(settings);
  }, [settings, loaded]);

  useEffect(() => {
    if (!refImage) return setRefUrl("");
    const u = URL.createObjectURL(refImage);
    setRefUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [refImage]);

  function setImageBlob(blob: Blob, name: string) {
    setImageUrl((old) => {
      if (old.startsWith("blob:")) URL.revokeObjectURL(old);
      return URL.createObjectURL(blob);
    });
    setImage(blob);
    setImageName(name);
  }

  async function pickSample(s: Sample) {
    abortRef.current?.abort();
    setSample(s);
    setResult(null);
    setProgress(null);
    setRefImage(null);
    setSettings((cur) => {
      // 용어집이 비어 있거나 다른 샘플의 것이면 이 샘플의 용어집으로 바꾼다 (사용자가 만든 용어집은 건드리지 않는다)
      // 표시가 없는 예전 저장분은, 모든 항목이 어느 샘플의 용어집에 들어 있으면 샘플에서 온 것으로 본다
      const key = (g: { source: string; target: string }) => `${g.source}→${g.target}`;
      const legacy = samplesRef.current.some((x) => cur.options.glossary.every((g) => (x.glossary ?? []).some((y) => key(y) === key(g))));
      const fromSample = !cur.options.glossary.length || !!cur.options.glossarySample || legacy;
      return {
        ...cur,
        options: {
          ...cur.options,
          direction: s.direction ?? cur.options.direction,
          glossary: fromSample ? (s.glossary ?? []) : cur.options.glossary,
          glossarySample: fromSample ? (s.glossary ? s.id : undefined) : cur.options.glossarySample,
        },
      };
    });
    const [img, ref, res] = await Promise.all([
      fetch(s.image).then((r) => r.blob()),
      s.reference ? fetch(s.reference).then((r) => r.blob()) : null,
      s.result ? fetch(s.result).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null,
    ]);
    setImageBlob(img, s.title);
    setRefImage(ref);
    if (res) {
      setResult(res);
      setTab(res.variants?.length > 1 ? "compare" : "translate");
    } else void previewDetect(img, s.title, s);
  }

  function onUpload(f: File | undefined) {
    if (!f) return;
    abortRef.current?.abort();
    setSample(null);
    setResult(null);
    setProgress(null);
    setRefImage(null);
    // 샘플의 용어집은 그 샘플의 것이다: 내 이미지에는 따라오지 않게 한다
    setSettings((cur) => (cur.options.glossarySample ? { ...cur, options: { ...cur.options, glossary: [], glossarySample: undefined } } : cur));
    setImageBlob(f, f.name);
    void previewDetect(f, f.name, null);
  }

  const variantB = (): VariantConfig =>
    // B 의 기본값은 '맥락 없는 번역': 이전 대사·컷 이미지·화자 정보를 모두 뺀다. A 와의 차이가 맥락의 기여다
    vb ?? { ...variantFromSettings(settings, "B"), contextN: 0, useImage: false, useSpeakers: false };

  /** 실제 실행 순서. 표시줄에서는 묶기·순서가 2번이지만, VLM 순서 보정은 OCR 뒤에 돈다 */
  const CHAIN: StepId[] = ["detect", "ocr", "order", "scene", "translate", "judge"];

  /**
   * from 단계부터 to 단계까지 실행한다. 앞 단계 결과는 화면에 있는 것을 그대로 쓴다.
   * 어떤 단계를 다시 돌리면 그 결과에 의존하는 뒤 단계 결과는 지운다 (낡은 결과가 섞여 보이지 않게).
   */
  async function runStages(from: StepId = "detect", to: StepId = "judge") {
    if (!image) return;
    const want = (st: StepId) => CHAIN.indexOf(st) >= CHAIN.indexOf(from) && CHAIN.indexOf(st) <= CHAIN.indexOf(to);
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    let bitmap: ImageBitmap | undefined;
    try {
      let cur = want("detect") ? null : result;
      let det: DetectRun | undefined;
      if (want("detect")) {
        setResult(null);
        det = await runDetect(image, settings, setProgress, ac.signal);
        bitmap = det.bitmap;
        cur = detectOnlyResult(det, settings, imageName, sample);
        setResult(cur);
        setTab("detect");
      }
      if (!cur) throw new Error("검출 결과가 없습니다. 1단계(검출)부터 실행하세요.");
      if (to === "detect") {
        setProgress({ stage: "done", message: "검출 완료" });
        return;
      }
      if (!hasKeys) {
        setProgress({ stage: "error", message: "검출까지만 실행했습니다. OCR 부터는 ⚙️ 설정에서 API 키를 넣어야 합니다." });
        return;
      }
      // 검출을 새로 하지 않았으면 결과에 기록된 번역 방향을 그대로 쓴다
      const st: Settings = det ? settings : { ...settings, options: { ...settings.options, direction: cur.direction } };
      const [srcLang, tgtLang] = st.options.direction.split("-");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const truthData: (Record<string, string[]> & { order?: any }) | null = sample?.truth
        ? await fetch(sample.truth).then((r) => (r.ok ? r.json() : null)).catch(() => null)
        : null;
      bitmap ??= await createImageBitmap(image);

      // 3·2·4단계: OCR → 순서 보정 → 화자
      const baseStages = new Set((["ocr", "order", "scene"] as const).filter(want));
      let base = det ? null : baseFromResult(cur, bitmap);
      if (baseStages.size) {
        if (baseStages.has("scene") && !baseStages.has("ocr") && !cur.ocr.length) throw new Error("OCR 결과가 없습니다. 3단계(OCR)를 먼저 실행하세요.");
        // 작품을 골랐으면 디스크의 등록부를 새로 읽어 대조한다 (다른 창에서 고친 내용 반영)
        const reg = work && baseStages.has("scene") ? { session: await openWork(work.id), imageName } : undefined;
        base = await runBase(image, st, setProgress, ac.signal, undefined, det, { stages: baseStages, prev: base ?? undefined }, reg);
        if (reg) void refreshWorks();
        // 샘플에 원본 텍스트가 있으면 OCR 오류율과 누락을 정답 기준으로 잰다
        let truth: RunResult["truth"];
        if (truthData?.[srcLang] && base.ocr.length) {
          const m = matchTruth(base.ocr, truthData[srcLang]);
          for (const x of base.ocr) {
            const hit = m.perItem.get(x.id);
            if (hit) Object.assign(x, hit);
          }
          // 읽는 순서 검증. 원본 SVG 의 텍스트 순서는 작업 순서라서 읽는 순서가 아니다(이름 말풍선이 따로 묶여 있는 등).
          // 그래서 샘플에 사람이 확인한 읽는 순서(order: 원본 블록 번호의 나열)가 있을 때만 비교한다
          const reading: number[] | undefined = truthData.order?.[srcLang];
          const rank = new Map((reading ?? []).map((t, i) => [t, i]));
          const idx = new Map(base.ocr.map((x) => [x.id, x.truthIndex != null ? rank.get(x.truthIndex) : undefined]));
          const final = orderAgreement(base.units.map((u) => idx.get(u.id)));
          const geo = orderAgreement([...base.units].sort((a, b) => a.geoOrder - b.geoOrder).map((u) => idx.get(u.id)));
          truth = {
            total: m.total,
            matched: m.matched,
            cer: m.cer,
            cerRaw: m.cerRaw,
            unmatched: m.unmatched,
            absorbed: m.absorbed,
            source: "Pepper&Carrot 원본 SVG 의 텍스트",
            ...(reading ? { order: { geo: geo.rate, final: final.rate, pairs: final.pairs } } : {}),
          };
        }
        // 번역 단위·원문·화자가 바뀌었으므로 번역·평가·사람 판정은 지운다
        cur = {
          ...cur,
          direction: st.options.direction,
          units: base.units,
          segments: base.segments,
          ocr: base.ocr,
          ocrModel: st.stages.ocr,
          baseTimings: base.baseTimings,
          baseCalls: base.baseCalls,
          dropped: base.dropped,
          cast: base.cast,
          work: reg ? { id: reg.session.work.id, name: reg.session.work.name, notes: reg.session.work.notes } : baseStages.has("scene") ? undefined : cur.work,
          castBoxes: base.castBoxes,
          missedText: base.missedText,
          truth,
          variants: [],
          reference: undefined,
          annotations: undefined,
          ocrEdited: undefined,
          judgeProbe: undefined,
          pairwise: undefined,
          consistency: undefined,
        };
        setResult(cur);
        setTab(from === "scene" && base.cast.length ? "cast" : "ocr");
        if (!base.units.length) {
          setProgress({ stage: "done", message: "텍스트가 있는 영역을 찾지 못했습니다." });
          return;
        }
      }

      // 5·6단계: 번역 → 평가
      if (want("translate") || want("judge")) {
        if (!base || !cur.ocr.length) throw new Error("OCR 결과가 없습니다. 3단계(OCR)를 먼저 실행하세요.");
        let variants;
        if (want("translate")) {
          const configs = [variantFromSettings(st, "A"), ...(compare && !simple ? [{ ...variantB(), label: "B", judge: st.stages.judge }] : [])];
          // A/B 는 병렬 실행. 같은 Judge 로 평가해야 점수를 비교할 수 있다.
          variants = await Promise.all(configs.map((c) => runVariant(base!, c, st, setProgress, ac.signal, !want("judge"))));
        } else {
          if (!cur.variants.length) throw new Error("번역 결과가 없습니다. 5단계(번역)를 먼저 실행하세요.");
          // 평가만: 번역은 그대로 두고 현재 Judge 설정으로 다시 채점
          variants = await Promise.all(
            cur.variants.map((v) =>
              runVariant(base!, { label: v.label, ...v.config, useSpeakers: v.config.useSpeakers ?? true, judge: st.stages.judge }, st, setProgress, ac.signal, false, v),
            ),
          );
        }
        cur = { ...cur, variants, judgeProbe: undefined, pairwise: undefined, consistency: undefined };
        setResult(cur);
        setTab(from === "judge" ? "judge" : variants.length > 1 ? "compare" : "translate");

        if (refImage && !cur.reference) {
          try {
            const ref = await extractReference(refImage, base, st, setProgress, ac.signal);
            // 참조 번역의 OCR 오류를 원본 텍스트로 교정
            const tgtTruth = truthData?.[tgtLang];
            if (tgtTruth) for (const id of Object.keys(ref.items)) ref.items[id] = snapToTruth(ref.items[id], tgtTruth);
            cur = {
              ...cur,
              reference: {
                source: tgtTruth ? "공식 번역본 (말풍선 위치로 매칭, 원본 텍스트로 교정)" : "공식 번역본 이미지에서 OCR 로 추출 (말풍선 위치로 매칭)",
                items: ref.items,
              },
              baseCalls: [...cur.baseCalls, ...ref.calls.map((c) => ({ ...c, note: "참조 번역본" }))],
            };
            setResult(cur);
          } catch (e) {
            if ((e as Error).name === "AbortError") throw e;
            console.warn("참조 번역 추출 실패", (e as Error).message);
          }
        }
      }
      // 일부 호출이 실패해도 끝까지 가지만, 끝났다고만 말하지 않는다
      const failed = cur.variants.reduce((n, v) => n + v.translations.filter((t) => t.failed).length, 0);
      const unjudged = cur.variants.reduce((n, v) => n + (v.evaluation?.bubbles.filter((b) => !b.judged).length ?? 0), 0) - failed;
      if (failed || unjudged > 0)
        setProgress({
          stage: "error",
          message: `끝났지만 실패한 호출이 있습니다: ${failed ? `번역 실패 ${failed}줄` : ""}${failed && unjudged > 0 ? ", " : ""}${unjudged > 0 ? `평가 안 된 ${unjudged}줄` : ""}. 번역·평가 탭과 호출 기록에서 원인을 확인하세요.`,
        });
      else setProgress({ stage: "done", message: from === "detect" && to === "judge" ? "완료" : `${from === to ? "이 단계" : "선택한 단계"} 실행 완료` });
    } catch (e) {
      if ((e as Error).name === "AbortError") setProgress({ stage: "error", message: "중단됨" });
      else setProgress({ stage: "error", message: (e as Error).message });
    } finally {
      bitmap?.close();
      if (abortRef.current === ac) setRunning(false);
    }
  }
  const run = () => runStages("detect", "judge");

  /** 사람이 고친 OCR 원문으로 번역·평가만 다시 실행 (검출·OCR·순서는 그대로) */
  async function rerunDownstream(edits: Record<string, { text?: string; speaker?: string | null }>) {
    if (!result || !image) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    try {
      const ocr = result.ocr.map((o) => {
        const e = edits[o.id];
        if (!e) return o;
        return { ...o, ...(e.text != null ? { text: e.text.trim() } : {}), ...(e.speaker !== undefined ? { speaker: e.speaker } : {}) };
      });
      const ocrEdited = { ...result.ocrEdited };
      for (const o of result.ocr) if (edits[o.id]?.text != null && ocrEdited[o.id] == null) ocrEdited[o.id] = o.text;
      const bitmap = await createImageBitmap(image);
      const base = baseFromResult(result, bitmap, ocr);
      const variants = await Promise.all(
        result.variants.map((v) =>
          runVariant(
            base,
            { label: v.label, translate: v.config.translate, judge: v.config.judge, contextN: v.config.contextN, useImage: v.config.useImage, useGlossary: v.config.useGlossary, useSpeakers: v.config.useSpeakers ?? true, extraPrompt: v.config.extraPrompt },
            { ...settings, options: { ...settings.options, direction: result.direction } },
            setProgress,
            ac.signal,
          ),
        ),
      );
      bitmap.close();
      setResult({ ...result, ocr, ocrEdited, variants });
      setProgress({ stage: "done", message: "수정한 원문으로 번역·평가 완료" });
    } catch (e) {
      setProgress({ stage: "error", message: (e as Error).name === "AbortError" ? "중단됨" : (e as Error).message });
    } finally {
      setRunning(false);
    }
  }

  /**
   * 점검 실행. 평소 실행은 번역과 점수까지만 내고, Judge 자체를 점검하는 호출은 여기서 따로 돌린다:
   *  - 짝 비교: A/B 의 번역이 다른 줄을 Judge 가 나란히 놓고 고른다 (비교 모드일 때)
   *  - 오류 주입: 번역문에 오류를 넣고 Judge 가 잡는지 본다
   */
  async function runChecks(which: { pairwise?: boolean; probe?: boolean; consistency?: boolean } = { pairwise: true, probe: true }) {
    if (!result?.variants[0]?.evaluation || !image) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(image);
      const st = { ...settings, options: { ...settings.options, direction: result.direction } };
      const base = baseFromResult(result, bitmap);
      if (which.pairwise && result.variants.length > 1) {
        const pw = await runPairwise(base, result.variants[0], result.variants[1], st, setProgress, ac.signal);
        setResult((r) => (r ? { ...r, pairwise: pw.pairwise, baseCalls: [...r.baseCalls.filter((c) => c.note !== "점검: A/B 짝 비교"), ...pw.calls.map((c) => ({ ...c, note: "점검: A/B 짝 비교" }))] } : r));
        setTab("compare");
      }
      if (which.probe) {
        const judgeProbe = await runJudgeProbe(base, result.variants[0], st, setProgress, ac.signal);
        setResult((r) => (r ? { ...r, judgeProbe } : r));
        setTab("judge");
      }
      if (which.consistency) {
        const c = await runConsistency(base, result.variants, st, setProgress, ac.signal);
        setResult((r) => (r ? { ...r, consistency: c.consistency, baseCalls: [...r.baseCalls.filter((x) => x.note !== "점검: 반복 일관성"), ...c.calls.map((x) => ({ ...x, note: "점검: 반복 일관성" }))] } : r));
        setTab(result.variants.length > 1 ? "compare" : "translate");
      }
      setProgress({ stage: "done", message: "점검 실행 완료" });
    } catch (e) {
      setProgress({ stage: "error", message: (e as Error).name === "AbortError" ? "중단됨" : (e as Error).message });
    } finally {
      bitmap?.close();
      if (abortRef.current === ac) setRunning(false);
    }
  }

  function addGlossary(source: string, target: string) {
    setSettings((cur) =>
      cur.options.glossary.some((g) => g.source === source) ? cur : { ...cur, options: { ...cur.options, glossarySample: undefined, glossary: [...cur.options.glossary, { source, target, note: "번역 중 제안" }] } },
    );
  }

  function annotate(id: string, a: Annotation | null) {
    setResult((r) => {
      if (!r) return r;
      const annotations = { ...r.annotations };
      if (a) annotations[id] = a;
      else delete annotations[id];
      return { ...r, annotations };
    });
  }

  function exportResult() {
    if (!result) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${sample?.id ?? "result"}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const B = variantB();
  const pctDone = progress?.total ? Math.round(((progress.done ?? 0) / progress.total) * 100) : null;

  return (
    <div className="app">
      <header className="topbar">
        <h1>웹툰 번역 파이프라인</h1>
        <span className="muted small">검출 → OCR → 맥락 번역 → 자동 평가</span>
        <span className="grow" />
        <div className="seg" role="group" aria-label="보기 방식">
          <button className={mode === "detail" ? "active" : ""} aria-pressed={mode === "detail"} onClick={() => setMode("detail")}>
            단계별 분석
          </button>
          <button className={mode === "read" ? "active" : ""} aria-pressed={mode === "read"} onClick={() => setMode("read")}>
            결과물 보기
          </button>
          <button className={mode === "simple" ? "active" : ""} aria-pressed={mode === "simple"} onClick={() => setMode("simple")}>
            간단히 보기
          </button>
        </div>
        <button className="icon big" onClick={() => setShowSettings(true)} aria-label="설정" title="설정">
          ⚙️
        </button>
      </header>

      <div className="main">
        <aside className="sidebar">
          <section>
            <h3>{simple ? "샘플 보기" : "입력"}</h3>
            {samples.map((s) => (
              <button key={s.id} className={`sample ${sample?.id === s.id ? "active" : ""}`} onClick={() => pickSample(s)}>
                {s.title}
                {s.result && <span className="tag">결과 포함</span>}
              </button>
            ))}
            {simple && <h3 className="sub">내 이미지로 해보기</h3>}
            <button onClick={() => fileRef.current?.click()}>이미지 업로드</button>
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => onUpload(e.target.files?.[0])} />
            <p className="hint">
              업로드한 이미지는 검출 서버와 선택한 LLM 제공자에만 전송되고 어디에도 저장되지 않습니다. 본인에게 권리가 있는 이미지만 사용하세요.
            </p>
            <div className="row small" hidden={simple}>
              <button onClick={() => refFileRef.current?.click()}>참조 번역본 이미지{refImage ? " ✓" : " (선택)"}</button>
              {refImage && (
                <button className="icon" onClick={() => setRefImage(null)} aria-label="참조 제거">
                  ✕
                </button>
              )}
            </div>
            <input ref={refFileRef} type="file" accept="image/*" hidden onChange={(e) => setRefImage(e.target.files?.[0] ?? null)} />
          </section>

          <section>
            <h3>번역 방향</h3>
            {(() => {
              const { src, tgt } = parseDirection(settings.options.direction);
              const set = (a: string, b: string) => setSettings({ ...settings, options: { ...settings.options, direction: directionOf(a, b) } });
              const others = (not: string) => LANGUAGES.filter((l) => l.code !== not);
              return (
                <>
                  <div className="row dir">
                    <select aria-label="원문 언어" value={src.code} onChange={(e) => set(e.target.value, e.target.value === tgt.code ? src.code : tgt.code)}>
                      {LANGUAGES.map((l) => (
                        <option key={l.code} value={l.code}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                    <button className="icon" onClick={() => set(tgt.code, src.code)} aria-label="원문과 번역 언어 바꾸기" title="원문과 번역 언어 바꾸기">
                      ⇄
                    </button>
                    <select aria-label="번역 언어" value={tgt.code} onChange={(e) => set(src.code, e.target.value)}>
                      {others(src.code).map((l) => (
                        <option key={l.code} value={l.code}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  {!VERIFIED_DIRECTIONS.includes(settings.options.direction) && (
                    <p className="hint">이 방향은 실제로 돌려 확인하지 않았습니다. 실행해 본 방향은 한국어 → 일본어, 영어 → 한국어입니다.</p>
                  )}
                </>
              );
            })()}
          </section>

          {worksOn && (
            <section hidden={simple}>
              <h3>작품 · 캐릭터 등록부</h3>
              <select aria-label="작품" value={workId} onChange={(e) => setWorkId(e.target.value)}>
                <option value="">없음 (이 이미지 안에서만 인물 구분)</option>
                {works.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} (인물 {w.characters}명)
                  </option>
                ))}
              </select>
              <div className="row small">
                <button onClick={addWork}>새 작품</button>
                <button disabled={!work} onClick={() => setShowRegistry(true)}>
                  등록부 열기
                </button>
              </div>
              <p className="hint">
                작품을 고르면 인물이 이미지를 넘어 같은 id 로 이어집니다. 등록부와 기준 이미지(업로드 이미지에서 잘라낸 인물 영역)는 이 컴퓨터의 data/works 폴더에만 저장됩니다.
              </p>
            </section>
          )}

          <section hidden={simple}>
            <h3>모델</h3>
            <dl className="kv small">
              {(["ocr", "translate", "judge"] as const).map((st) => (
                <div key={st}>
                  <dt>{st === "ocr" ? "OCR" : st === "translate" ? "번역" : "Judge"}</dt>
                  <dd className="mono">{settings.stages[st].model || "미지정"}</dd>
                </div>
              ))}
            </dl>
            <button onClick={() => setShowSettings(true)}>설정 열기</button>
          </section>

          <section hidden={simple}>
            <label className="check">
              <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
              <strong>비교 모드 (A/B)</strong>
            </label>
            {compare && (
              <div className="variant">
                <p className="hint">
                  A 는 현재 설정. B 는 아래 값만 바꿔서 같은 검출·OCR 결과 위에서 실행하고, 같은 Judge 로 평가합니다. 기본값은 맥락(이전 대사·이미지·화자)을 모두 뺀
                  번역입니다. 점수가 같게 나오면 [점검 실행]의 짝 비교로 번역이 다른 줄을 Judge 가 나란히 놓고 고르게 할 수 있습니다.
                </p>
                <ModelPicker value={B.translate} onChange={(m) => setVb({ ...B, translate: m })} models={models} idPrefix="variant-b" />
                <label className="field">
                  <span>이전 대사 개수 (A: {settings.options.contextN})</span>
                  <input type="number" min={0} max={50} value={B.contextN} onChange={(e) => setVb({ ...B, contextN: Number(e.target.value) })} />
                </label>
                <label className="check">
                  <input type="checkbox" checked={B.useImage} onChange={(e) => setVb({ ...B, useImage: e.target.checked })} />컷 이미지 사용
                </label>
                <label className="check">
                  <input type="checkbox" checked={B.useGlossary} onChange={(e) => setVb({ ...B, useGlossary: e.target.checked })} />
                  용어집 사용
                </label>
                <label className="check">
                  <input type="checkbox" checked={B.useSpeakers} onChange={(e) => setVb({ ...B, useSpeakers: e.target.checked })} />
                  화자 정보 사용
                </label>
                <label className="field">
                  <span>추가 지시 (프롬프트 가설)</span>
                  <textarea rows={3} value={B.extraPrompt} onChange={(e) => setVb({ ...B, extraPrompt: e.target.value })} />
                </label>
              </div>
            )}
          </section>

          <section>
            {running ? (
              <button className="danger wide" onClick={() => abortRef.current?.abort()}>
                중단
              </button>
            ) : (
              <button className="primary wide" disabled={!image} onClick={run}>
                실행
              </button>
            )}
            {progress && (
              <div className={`progress ${progress.stage}`} role="status">
                <div>
                  {progress.message}
                  {progress.total ? ` ${progress.done}/${progress.total}` : ""}
                </div>
                {running && (
                  <div className="bar">
                    <div style={pctDone == null ? undefined : { width: `${pctDone}%` }} className={pctDone == null ? "indeterminate" : ""} />
                  </div>
                )}
              </div>
            )}
            {!hasKeys && !running && (
              <p className="hint">
                API 키가 없으면 검출(1·2단계)까지만 보입니다. <button className="link" onClick={() => setShowSettings(true)}>⚙️ 설정에서 키 넣기</button>
              </p>
            )}
            {!simple && result?.variants[0]?.evaluation && !running && hasKeys && (
              <>
                <button onClick={() => void runChecks()} title="평소 실행에는 들어가지 않는, Judge 를 점검하는 호출입니다">
                  점검 실행 ({result.variants.length > 1 ? "짝 비교 · " : ""}오류 주입)
                </button>
                <p className="hint">평소 실행은 번역과 점수까지만 냅니다. Judge 가 차이를 가르는지 보는 호출은 여기서 따로 돌립니다(평가 한두 번 정도의 비용).</p>
                {result.variants.length > 1 && (
                  <>
                    <button onClick={() => void runChecks({ consistency: true })} title="각 설정으로 번역만 3번 더 돌려, 인물의 말투가 실행마다 같은지 셉니다">
                      반복 일관성 점검 (번역 3회 추가)
                    </button>
                    <p className="hint">한 번의 실행에서는 두 설정이 우연히 같은 말투를 고를 수 있습니다. 번역만 3번씩 더 돌려 A/B 비교 탭에 실행별 말투를 보여 줍니다(번역 호출이 설정마다 3배).</p>
                  </>
                )}
              </>
            )}
            {!simple && result && result.variants.length > 0 && !running && <button onClick={exportResult}>결과 JSON 내보내기</button>}
          </section>
        </aside>

        <main className="content">
          {reading && result && <ReaderView result={result} imageUrl={imageUrl} refUrl={refUrl || undefined} onAnalyse={() => setMode("simple")} />}
          {!reading && simple && introOpen && (
            <div className="intro">
              <div>
                <strong>웹툰 한 쪽을 자동으로 번역하고 채점하는 데모입니다.</strong> 위 6단계를 차례로 거칩니다. 왼쪽에서 샘플을 고르면 말풍선을 찾은 결과가 바로
                보이고, [실행]을 누르면 번역과 점수까지 나옵니다. 이미지의 말풍선을 누르면 그 대사의 원문·번역·감점 이유를 볼 수 있습니다. 어느 단계에서 틀렸는지
                파고들려면 오른쪽 위 <em>단계별 분석</em>으로 바꾸세요.
              </div>
              <button className="icon" onClick={() => setIntroOpen(false)} aria-label="안내 닫기">
                ✕
              </button>
            </div>
          )}
          {!reading && <PipelineFlow result={result} progress={progress} running={running} settings={settings} hasKeys={hasKeys} tab={tab} onTab={setTab} onEdit={simple ? undefined : setEditStep} onRun={simple || !image ? undefined : (stp, only) => void runStages(stp, only ? stp : "judge")} />}
          {reading && result ? null : result ? (
            <ResultView result={result} imageUrl={imageUrl} busy={running} onAnnotate={annotate} onRerun={rerunDownstream} onProbe={hasKeys ? () => void runChecks({ probe: true }) : undefined} onPairwise={hasKeys ? () => void runChecks({ pairwise: true }) : undefined} onAddGlossary={addGlossary} glossary={settings.options.glossary} currentWorkId={worksOn ? workId : undefined} tab={tab} setTab={setTab} simple={simple} />
          ) : imageUrl ? (
            <div className="preview">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={imageUrl} alt="입력 이미지 미리보기" />
              <p className="muted">
                {running ? "말풍선 검출 중…" : "검출 서버에 연결되면 1·2단계(검출, 묶기·순서)는 키 없이 바로 보입니다. OCR 부터는 ⚙️ 에서 API 키를 넣고 [실행]을 누르세요."}
              </p>
            </div>
          ) : (
            <p className="muted pad">샘플을 고르거나 이미지를 업로드하세요.</p>
          )}
          {(sample?.credits || result?.credits) && (
            <footer className="credits small">
              {sample?.credits ?? result?.credits}
              {sample?.provenance && <div>{sample.provenance}</div>}
            </footer>
          )}
        </main>
      </div>

      {editStep && (
        <StageEditor
          step={editStep}
          settings={settings}
          onChange={setSettings}
          onClose={() => setEditStep(null)}
          canRerun={!!result?.variants.length && !running}
          onRerun={() => {
            setEditStep(null);
            void rerunDownstream({});
          }}
        />
      )}
      {showRegistry && work && <RegistryPanel workId={work.id} onClose={() => setShowRegistry(false)} onSaved={() => void refreshWorks()} />}
      {showSettings && (
        <SettingsModal settings={settings} onChange={setSettings} onClose={() => setShowSettings(false)} models={models} setModels={setModels} />
      )}
    </div>
  );
}
