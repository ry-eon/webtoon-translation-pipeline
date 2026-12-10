"use client";

import { useEffect, useMemo, useState } from "react";
import { castLabel } from "@/lib/registry";
import LetterLayer from "./LetterLayer";
import { directionLabel, parseDirection } from "@/lib/languages";
import type { RunResult } from "@/lib/types";

const pct = (n: number, d: number) => `${(n / d) * 100}%`;

/**
 * 결과물 보기. 단계별 분석이 아니라 '독자가 보게 될 쪽'을 보여준다:
 * 원문 쪽, 이 파이프라인의 번역을 말풍선에 넣은 쪽, 공식 번역본을 나란히 놓는다.
 * 메인 화면의 보기 방식 가운데 하나라서, 왼쪽에서 고른 샘플·방금 실행한 결과를 그대로 쓴다.
 */
export default function ReaderView({
  result,
  imageUrl,
  refUrl,
  onAnalyse,
}: {
  result: RunResult;
  imageUrl: string;
  /** 공식 번역본(참조) 이미지. 없으면 그 칸을 빼고 보여준다 */
  refUrl?: string;
  /** 분석 화면(간단히 보기)으로 넘어가기 */
  onAnalyse?: () => void;
}) {
  const [variant, setVariant] = useState(0);
  const [showSrc, setShowSrc] = useState(true);
  const [showRef, setShowRef] = useState(true);
  const [layout, setLayout] = useState<"page" | "list">("page");
  const [hover, setHover] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);

  useEffect(() => {
    setVariant(0);
    setPinned(null);
    setHover(null);
  }, [result.image.width, result.image.height, result.variants.length]);

  const v = result.variants[Math.min(variant, result.variants.length - 1)];
  const tr = useMemo(() => new Map((v?.translations ?? []).map((t) => [t.bubble_id, t])), [v]);
  const ev = useMemo(() => new Map((v?.evaluation?.bubbles ?? []).map((b) => [b.bubble_id, b])), [v]);
  const ocr = useMemo(() => new Map((result.ocr ?? []).map((o) => [o.id, o])), [result.ocr]);
  const units = useMemo(() => [...result.units].sort((a, b) => a.order - b.order), [result.units]);
  const dir = parseDirection(result.direction);
  const W = result.image.width;
  const H = result.image.height;
  const active = hover ?? pinned;
  const cur = active ? units.find((u) => u.id === active) : undefined;
  const speaker = (id: string) => {
    const s = ocr.get(id)?.speaker;
    const c = s ? result.cast?.find((x) => x.id === s) : undefined;
    return c ? castLabel(c) : undefined;
  };

  const hits = (
    <>
      {units.map((u) => (
        <button
          key={u.id}
          className={`hit ${active === u.id ? "on" : ""} ${pinned === u.id ? "pinned" : ""}`}
          style={{ left: pct(u.box.x1, W), top: pct(u.box.y1, H), width: pct(u.box.x2 - u.box.x1, W), height: pct(u.box.y2 - u.box.y1, H) }}
          aria-label={`${u.order + 1}번 대사`}
          aria-pressed={pinned === u.id}
          onMouseEnter={() => setHover(u.id)}
          onMouseLeave={() => setHover(null)}
          onFocus={() => setHover(u.id)}
          onBlur={() => setHover(null)}
          onClick={() => setPinned(pinned === u.id ? null : u.id)}
        />
      ))}
    </>
  );

  const cols = 1 + (showSrc ? 1 : 0) + (showRef && refUrl ? 1 : 0);

  return (
    <div className="reader">
      <div className="reader-bar">
        <div className="seg" role="group" aria-label="배치">
          <button className={layout === "page" ? "active" : ""} aria-pressed={layout === "page"} onClick={() => setLayout("page")}>
            쪽으로 보기
          </button>
          <button className={layout === "list" ? "active" : ""} aria-pressed={layout === "list"} onClick={() => setLayout("list")}>
            대사 목록
          </button>
        </div>
        {result.variants.length > 1 && (
          <div className="seg" role="group" aria-label="번역 설정">
            {result.variants.map((x, i) => (
              <button key={x.label} className={i === variant ? "active" : ""} aria-pressed={i === variant} onClick={() => setVariant(i)}>
                설정 {x.label}
              </button>
            ))}
          </div>
        )}
        {layout === "page" && (
          <>
            <label className="check">
              <input type="checkbox" checked={showSrc} onChange={(e) => setShowSrc(e.target.checked)} /> 원문
            </label>
            {refUrl && (
              <label className="check">
                <input type="checkbox" checked={showRef} onChange={(e) => setShowRef(e.target.checked)} /> 공식 번역본
              </label>
            )}
          </>
        )}
        <span className="grow" />
        {v && (
          <span className="small muted">
            {directionLabel(result.direction)} · {v.config.translate.model} · 대사 {v.translations.filter((t) => !t.skipped).length}개
            {v.evaluation && (
              <>
                {" "}
                · 자동 평가 <strong className="reader-score">{v.evaluation.pageScore}</strong>점
              </>
            )}
          </span>
        )}
      </div>

      {!v ? (
        <p className="muted pad">아직 번역 결과가 없습니다. 왼쪽에서 [실행]을 누르면 번역문을 말풍선에 넣은 쪽이 여기에 나옵니다.</p>
      ) : layout === "page" ? (
        <div className="reader-scroll">
          <div className="reader-cols" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, maxWidth: cols === 1 ? 720 : cols === 2 ? 1300 : undefined }}>
            {showSrc && (
              <figure>
                <figcaption>
                  원문 <span className="muted">{dir.src.label}</span>
                </figcaption>
                <div className="canvas">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={imageUrl} alt="원문 쪽" />
                  {hits}
                </div>
              </figure>
            )}
            <figure className="main-col">
              <figcaption>
                이 파이프라인의 번역 <span className="muted">{dir.tgt.label} · 자동 식자 미리보기</span>
              </figcaption>
              <div className="canvas">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={imageUrl} alt="번역문을 넣은 쪽" />
                <LetterLayer lang={parseDirection(result.direction).tgt.code} width={W} height={H} units={result.units} translations={tr} ocr={ocr} imageUrl={imageUrl} />
                {hits}
              </div>
            </figure>
            {showRef && refUrl && (
              <figure>
                <figcaption>
                  공식 번역본 <span className="muted">{dir.tgt.label} · 사람이 번역·식자</span>
                </figcaption>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={refUrl} alt="공식 번역본 쪽" />
              </figure>
            )}
          </div>
          <p className="reader-note small muted">
            가운데 칸은 미리보기입니다. 말풍선 안쪽에서 원문 글자를 바탕색으로 지우고 번역문을 자동 크기로 얹은 것이라 글꼴·줄 나눔은 실제 식자와 다릅니다. 그림 위에 그려진
            효과음은 지울 수 없어 원문 그대로 두고, 번역을 검은 꼬리표로만 옆에 붙였습니다.
          </p>
        </div>
      ) : (
        <div className="reader-scroll">
          <table className="reader-table">
            <thead>
              <tr>
                <th>#</th>
                <th>화자</th>
                <th>원문 ({dir.src.label})</th>
                <th>번역 ({dir.tgt.label})</th>
                {result.reference && <th>공식 번역</th>}
                {v.evaluation && <th>점수</th>}
              </tr>
            </thead>
            <tbody>
              {units.map((u) => (
                <tr key={u.id} className={pinned === u.id ? "selected" : ""} onClick={() => setPinned(pinned === u.id ? null : u.id)}>
                  <td>{u.order + 1}</td>
                  <td className="muted">{speaker(u.id) ?? ""}</td>
                  <td className="pre muted">{ocr.get(u.id)?.text}</td>
                  <td className="pre">{tr.get(u.id)?.translation}</td>
                  {result.reference && <td className="pre muted">{result.reference.items[u.id] ?? ""}</td>}
                  {v.evaluation && <td>{ev.get(u.id)?.score ?? ""}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {v && layout === "page" && (
        <div className="reader-detail" aria-live="polite">
          {cur ? (
            <>
              <div className="num">
                {cur.order + 1}
                {speaker(cur.id) && <span className="muted small">{speaker(cur.id)}</span>}
              </div>
              <dl>
                <div>
                  <dt>원문</dt>
                  <dd className="muted">{ocr.get(cur.id)?.text.replace(/\n/g, " ")}</dd>
                </div>
                <div>
                  <dt>번역</dt>
                  <dd>{tr.get(cur.id)?.translation.replace(/\n/g, " ") || "(번역하지 않은 줄)"}</dd>
                </div>
                {result.reference?.items[cur.id] && (
                  <div>
                    <dt>공식 번역</dt>
                    <dd className="muted">{result.reference.items[cur.id].replace(/\n/g, " ")}</dd>
                  </div>
                )}
              </dl>
              {ev.get(cur.id) && <div className="score">{ev.get(cur.id)!.score}점</div>}
              {onAnalyse && pinned === cur.id && <button onClick={onAnalyse}>분석 화면으로</button>}
            </>
          ) : (
            <span className="muted small">말풍선에 마우스를 올리면 원문·번역·공식 번역이 여기에 나란히 나옵니다. 누르면 고정됩니다.</span>
          )}
        </div>
      )}
    </div>
  );
}
