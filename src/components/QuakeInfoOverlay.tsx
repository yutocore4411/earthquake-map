import { memo, useMemo } from "react";
import type { QuakeEvent } from "../types/quake";
import type { AssociatedQuakeDetails } from "../utils/quakeUtils";
import { buildEewHeadline } from "../utils/eewHeadline";
import {
  cityNameOf,
  formatEewMaxIntensityText,
  formatQuakeDepthText,
  n,
  scaleName,
  scaleValue,
  shortOriginTime,
  shouldShowPromptHypoCard,
} from "../utils/quakeUtils";

interface QuakeInfoOverlayProps {
  layoutMode: "eew" | "prompt" | "detail";
  intensityTagLabel: string;
  pointPrecisionLabel: string;
  selected: QuakeEvent | null;
  relatedInfo: AssociatedQuakeDetails;
}

export const QuakeInfoOverlay = memo(function QuakeInfoOverlay({
  layoutMode,
  intensityTagLabel,
  pointPrecisionLabel,
  selected,
  relatedInfo,
}: QuakeInfoOverlayProps) {
  const eq = selected?.earthquake || {};
  const h = eq.hypocenter || {};
  const isAssumption = Boolean(
    selected?.isAssumption ||
      (selected as any)?.earthquake?.condition?.includes?.("仮定") ||
      (n(h.magnitude) !== null && n(h.magnitude)! <= 1.0 && (scaleValue(eq.maxScale) ?? 0) >= 30)
  );
  const rawHMag = n(h.magnitude);
  const safeHMag =
    (isAssumption && rawHMag !== null && rawHMag <= 1.0) || (rawHMag !== null && rawHMag <= 1.0)
      ? null
      : rawHMag;
  const rawDerivedMag = relatedInfo.magnitude !== null ? relatedInfo.magnitude : safeHMag;
  const mag =
    (isAssumption && rawDerivedMag !== null && rawDerivedMag <= 1.0) ||
    (rawDerivedMag !== null && rawDerivedMag <= 1.0)
      ? null
      : rawDerivedMag;
  const dep = relatedInfo.depth !== null ? relatedInfo.depth : n(h.depth);
  const maxLabel = relatedInfo.maxLabel;
  const tsunamiText = relatedInfo.tsunamiText;
  const isTsunamiWarning = relatedInfo.isTsunamiWarning;
  const isTsunamiSafe = relatedInfo.isTsunamiSafe;

  const panelSourcePoints = useMemo(() => {
    if (!selected) return [];
    if (layoutMode === "prompt") {
      const raw: Array<Record<string, any>> = Array.isArray(selected.points)
        ? selected.points
        : Array.isArray(selected.areas)
          ? selected.areas
          : [];
      return raw
        .filter((p) => p && typeof p === "object")
        .map((p) => ({
          addr: String(p.addr || p.name || p.region || p.pref || ""),
          scale: n(p.scale ?? p.scaleTo ?? p.maxScale),
        }))
        .filter((p) => p.addr && p.scale !== null);
    }
    if (layoutMode === "detail") {
      const pts = Array.isArray(selected.panelPoints)
        ? selected.panelPoints
        : Array.isArray(selected.points)
          ? selected.points
          : [];
      return pts
        .filter((p) => p && typeof p === "object")
        .map((p) => ({
          addr: cityNameOf(p.addr || p.pref),
          scale: n(p.scale),
        }))
        .filter((p) => p.addr && p.scale !== null);
    }
    return [];
  }, [selected, layoutMode]);

  const panelGroups = useMemo(() => {
    const levels = [70, 60, 55, 50, 45, 46, 40, 30, 20, 10];
    const groups = levels
      .map((sc) => {
        const names = [
          ...new Set(panelSourcePoints.filter((r) => r.scale === sc).map((r) => r.addr)),
        ];
        return { scale: sc, names };
      })
      .filter((g) => g.names.length > 0);

    if (layoutMode !== "detail" || groups.length <= 1) return groups;

    const picked: typeof groups = [];
    let totalCities = 0;
    for (const g of groups) {
      if (picked.length >= 2 && totalCities >= 4) break;
      if (picked.length >= 3) break;
      const sliced = g.names.slice(0, 6);
      picked.push({
        scale: g.scale,
        names: g.names.length > 6 ? [...sliced, `他${g.names.length - 6}地点`] : sliced,
      });
      totalCities += sliced.length;
    }
    return picked;
  }, [layoutMode, panelSourcePoints]);

  const promptTimeText = useMemo(() => {
    const raw = String(selected?.earthquake?.time || selected?.issue?.time || selected?.time || "").trim();
    if (!raw || raw === "NaN" || raw === "undefined" || raw === "null" || raw === "不明") {
      return "時刻不明";
    }
    const hm = raw.match(/(\d{1,2}):(\d{2})/);
    if (hm) return `${Number(hm[1])}時${hm[2]}分`;
    const jp = raw.match(/(\d{1,2})時(\d{1,2})分/);
    if (jp) return `${Number(jp[1])}時${jp[2]}分`;
    return raw;
  }, [selected]);

  // イベント切り替え時はパネル DOM を作り直し、古い情報表示が残像として重ならないようにする
  const panelKey = `${layoutMode}:${selected?.id ?? ""}:${selected?.issue?.type ?? ""}:${selected?.time ?? ""}`;

  const showOnePointBadge = Boolean(
    layoutMode === "eew" &&
      intensityTagLabel === "予測震度" &&
      selected?.isOnePoint &&
      !(
        selected?.detectedStations !== undefined &&
        selected?.detectedStations !== null &&
        selected.detectedStations >= 2
      )
  );

  return (
    <>
      {layoutMode === "eew" && (
        <div className="estimate-tag">
          {intensityTagLabel}
          {showOnePointBadge && <span className="estimate-one-point">1点観測・暫定</span>}
        </div>
      )}

      {(layoutMode === "prompt" || layoutMode === "detail") && (
        <div className="scale-prompt-tag">
          <span className="prompt-highlight">地震発生 </span>
          <strong>{promptTimeText}</strong>
        </div>
      )}

      {(layoutMode === "prompt" || (layoutMode === "detail" && panelGroups.length > 0)) && (
        <section
          key={`prompt-panel-${panelKey}`}
          className={`scale-prompt-panel${layoutMode === "detail" ? " detail-list" : ""}`}
          aria-live="polite"
        >
          {panelGroups.map((g) => (
            <div key={g.scale} className="scale-prompt-row">
              <strong>
                【
                {layoutMode === "detail"
                  ? scaleName(g.scale).replace(/[0-9]/g, (d) =>
                      String.fromCharCode(d.charCodeAt(0) + 0xfee0)
                    )
                  : scaleName(g.scale)}
                】
              </strong>
              {g.names.map((nm, nmIdx) => (
                <div key={nm + "_" + nmIdx} className="scale-prompt-city">
                  {nm}
                </div>
              ))}
            </div>
          ))}
        </section>
      )}

            {shouldShowPromptHypoCard(layoutMode, selected, relatedInfo) &&
        relatedInfo.hasHypo &&
        relatedInfo.hypoSourceKind === "confirmed" && (
        <section key={`hypo-card-${panelKey}`} className="quake-card detail-mode prompt-hypo-card" aria-live="polite">
          <dl className="detail-dl">
            <dt>震源</dt>
            <dd>
              {relatedInfo.hasHypo
                ? relatedInfo.hypoName +
                  (relatedInfo.supplementSource ? `（${relatedInfo.supplementSource}）` : "")
                : "震源調査中"}
            </dd>
            <dt>深さ</dt>
            <dd className="tabular-nums">
              {formatQuakeDepthText(dep, "未発表")}
            </dd>
            <dt>規模</dt>
            <dd className="tabular-nums">
              {mag === null || !Number.isFinite(mag) || mag <= 0 ? "未発表" : `M ${mag.toFixed(1)}`}
            </dd>
          </dl>
          {tsunamiText ? (
            <div
              className={`tsunami-note${
                isTsunamiWarning ? " is-warning" : isTsunamiSafe ? " is-safe" : ""
              }`}
            >
              {tsunamiText}
            </div>
          ) : (
            <div className="tsunami-note is-unknown">津波情報: 調査中</div>
          )}
          <div className="detail-meta-line">
            <span>{selected?.issue?.type === "Destination" ? "震源情報" : "震度速報"}</span>
            <span>{selected?.receivedVia || selected?.issue?.source || "気象庁公式"}</span>
            {selected?.conflicts && selected.conflicts.length > 0 && (
              <span
                title={selected.conflicts
                  .map((c) => `${c.field}: ${c.existingSource}(${c.existingValue}) vs ${c.incomingSource}(${c.incomingValue})`)
                  .join(" / ")}
              >
                情報源間に差異あり({selected.conflicts.length}件)
              </span>
            )}
          </div>
        </section>
      )}

      {layoutMode !== "prompt" && (
        <section
          key={`quake-card-${panelKey}`}
          className={`quake-card${layoutMode === "detail" ? " detail-mode" : ""}`}
          aria-live="polite"
        >
          {layoutMode !== "detail" ? (
            <div className="eew-card-body">
              {(() => {
                const headline = buildEewHeadline({
                  isWarn: selected?.isWarn,
                  cancelled: selected?.cancelled,
                  isFinal: selected?.isFinal ?? selected?.issue?.isFinal,
                  serial: selected?.serial ?? selected?.issue?.serial ?? selected?.issue?.report,
                  issueTime: selected?.issue?.time,
                });
                return (
                  <div className="eew-headline">
                    <div className="eew-headline-kind">
                      <strong>{headline.kindLabel}</strong>
                      <span>{headline.reportLabel}</span>
                    </div>
                    <div className="eew-headline-meta tabular-nums">
                      <span>{headline.issueTimeLabel}</span>
                      <span>{headline.followUpLabel}</span>
                    </div>
                  </div>
                );
              })()}
              <div className="max-line">
                <span>最大震度</span>
                <strong>{formatEewMaxIntensityText(relatedInfo.maxScale ?? eq.maxScale, maxLabel)}</strong>
              </div>
              <div className="magnitude-line tabular-nums">
                マグニチュード <strong>{mag === null || !Number.isFinite(mag) || mag <= 0 ? "不明" : mag.toFixed(1)}</strong>
              </div>
              <dl>
                <dt>発生時刻</dt>
                <dd className="tabular-nums">
                  {shortOriginTime(eq.originTime || eq.time || selected?.time)}
                </dd>
                <dt>震源地</dt>
                <dd>
                  {relatedInfo.hasHypo
                    ? relatedInfo.hypoName +
                      (relatedInfo.supplementSource ? `（${relatedInfo.supplementSource}）` : "")
                    : h.name || "地震情報を取得中"}
                </dd>
                <dt>震源の深さ</dt>
                <dd className="tabular-nums">
                  {formatQuakeDepthText(dep)}
                </dd>
              </dl>
              
            </div>
          ) : (
            <div className="detail-card-body">
              <dl className="detail-dl">
                <dt>震源</dt>
                <dd>{relatedInfo.hasHypo ? relatedInfo.hypoName : h.name || "震源情報なし"}</dd>
                <dt>深さ</dt>
                <dd className="tabular-nums">
                  {formatQuakeDepthText(dep)}
                </dd>
                <dt>規模</dt>
                <dd className="tabular-nums">
                  {mag === null || !Number.isFinite(mag) || mag <= 0 ? "不明" : `M ${mag.toFixed(1)}`}
                </dd>
              </dl>
              {selected?.conflicts && selected.conflicts.length > 0 && (
                <div
                  className="detail-meta-line"
                  title={selected.conflicts
                    .map((c) => `${c.field}: ${c.existingSource}(${c.existingValue}) vs ${c.incomingSource}(${c.incomingValue})`)
                    .join(" / ")}
                >
                  <span>情報源間に差異あり({selected.conflicts.length}件)</span>
                </div>
              )}
            </div>
          )}

          {layoutMode==="detail"&&tsunamiText && (
            <div
              className={`tsunami-note${
                isTsunamiWarning ? " is-warning" : isTsunamiSafe ? " is-safe" : ""
              }`}
            >
              {tsunamiText}
            </div>
          )}
        </section>
      )}
    </>
  );
});
