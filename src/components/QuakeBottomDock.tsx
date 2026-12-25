declare const __APP_VERSION__: string;
import { Fragment, memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EewEntry, EewGroup, PastEvent, QuakeEvent } from "../types/quake";
import {
  areConfirmedSiblingReports,
  buildConfirmedSideReports,
  type ConfirmedSideReportItem,
  consolidateConfirmedHistoryList,
  formatJstYmdHm,
  hmOf,
  idOf,
  jpDateOf,
  n,
  qmShortScale,
  reportLabelOf,
  resolveAdjacentDateStep,
} from "../utils/quakeUtils";
import { zoomReadoutStore } from "../utils/uiStores";

function detectTopVisibleDateLabel(listEl: HTMLElement | null): string | null {
  if (!listEl) return null;
  const listRect = listEl.getBoundingClientRect();
  const rows = listEl.querySelectorAll<HTMLElement>(".qm-ev-row[data-date-label]");
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.getBoundingClientRect().bottom > listRect.top + 2) {
      return row.dataset.dateLabel || null;
    }
  }
  return rows.length > 0 ? rows[0].dataset.dateLabel || null : null;
}

function scrollListToDateLabel(listEl: HTMLElement | null, targetDateLabel: string): void {
  if (!listEl) return;
  const nodes = listEl.querySelectorAll<HTMLElement>(
    ".qm-divider[data-date-label], .qm-ev-row[data-date-label]"
  );
  let target: HTMLElement | null = null;
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].dataset.dateLabel === targetDateLabel) {
      target = nodes[i];
      break;
    }
  }
  if (!target) return;
  const listRect = listEl.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  listEl.scrollTop += targetRect.top - listRect.top;
}

const ZoomReadout = memo(function ZoomReadout() {
  const zoomReadout = useSyncExternalStore(zoomReadoutStore.subscribe, zoomReadoutStore.get);
  return <span className="qm-zoom-val tabular-nums">{zoomReadout}</span>;
});

interface QuakeBottomDockProps {
  history: QuakeEvent[];
  selected: QuakeEvent | null;
  eewGroups: EewGroup[];
  selectedEewKey: string | null;
  historicalRun: {
    event: PastEvent | null;
    index: number;
    phase: string;
  };
  pastEewReplay?: {
    groupKey: string;
    reports: EewEntry[];
    activeKey: string;
    confirmedReports?: ConfirmedSideReportItem[];
    activeConfirmedKey?: string | null;
  } | null;
  settingsOpen: boolean;
  onToggleSettingsDrawer: () => void;
  onStartReplay: (id: string) => void;
  historySearchOpen: boolean;
  onToggleHistorySearchDrawer: () => void;
  onSelectConfirmed: (index: number, ev?: QuakeEvent) => void;
  onSelectConfirmedSideReport?: (item: ConfirmedSideReportItem, index: number) => void;
  onStepPrevConfirmed: (highOnly: boolean, fromDateLabel?: string) => void;
  onSelectPastEvent: (ev: PastEvent) => void;
  onSelectEewReport: (entry: EewEntry, groupKey: string) => void;
  onSelectTestReport: (event: PastEvent, idx: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onJapanFit: () => void;
  onFitPlots: () => void;
  onCenterEpicenter: () => void;
  geoSourceKind: "topojson" | "fallback";
  attributionOpen: boolean;
  onToggleAttributionDrawer: () => void;
  appVersion?: string;
}

export const QuakeBottomDock = memo(function QuakeBottomDock({
  history,
  selected,
  eewGroups,
  selectedEewKey,
  historicalRun,
  pastEewReplay,
  settingsOpen,
  onToggleSettingsDrawer,
  onStartReplay,
  historySearchOpen,
  onToggleHistorySearchDrawer,
  onSelectConfirmed,
  onSelectConfirmedSideReport,
  onStepPrevConfirmed,
  onSelectPastEvent,
  onSelectEewReport,
  onSelectTestReport,
  onZoomIn,
  onZoomOut,
  onJapanFit,
  onFitPlots,
  onCenterEpicenter,
  geoSourceKind,
  attributionOpen,
  onToggleAttributionDrawer,
  appVersion,
}: QuakeBottomDockProps) {
  const displayedVersion =
    typeof appVersion === "string" && appVersion.trim()
      ? appVersion.trim()
      : typeof __APP_VERSION__ !== "undefined" && __APP_VERSION__.trim()
        ? __APP_VERSION__.trim()
        : "2.0.2.0";
  const dockRef = useRef<HTMLDivElement | null>(null);
  const confirmedListRef = useRef<HTMLDivElement | null>(null);
  const estimatedListRef = useRef<HTMLDivElement | null>(null);
  const confirmedProgScrollUntilRef = useRef(0);
  const estimatedProgScrollUntilRef = useRef(0);
  const pendingPrevStepFromDateRef = useRef<string | null>(null);
  const pendingPrevStepExpiresAtRef = useRef(0);
  const [confirmedCollapsed, setConfirmedCollapsed] = useState(false);
  const [estimatedCollapsed, setEstimatedCollapsed] = useState(false);
  const [confirmedHighOnly, setConfirmedHighOnly] = useState(false);
  const [estimatedHighOnly, setEstimatedHighOnly] = useState(false);
  const [confirmedTopDate, setConfirmedTopDate] = useState<string | null>(null);
  const [estimatedTopDate, setEstimatedTopDate] = useState<string | null>(null);

  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const stop = (e: Event) => e.stopPropagation();
    const events = ["click", "dblclick", "mousedown", "touchstart", "wheel"] as const;
    for (const ev of events) el.addEventListener(ev, stop);
    return () => {
      for (const ev of events) el.removeEventListener(ev, stop);
    };
  }, []);

  const historyIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < history.length; i++) {
      const id = idOf(history[i]);
      if (!map.has(id)) map.set(id, i);
    }
    return map;
  }, [history]);

  const consolidatedConfirmed = useMemo(
    () => consolidateConfirmedHistoryList(history),
    [history]
  );

  const filteredConfirmed = useMemo(
    () =>
      confirmedHighOnly
        ? consolidatedConfirmed.filter((d) => (n(d.earthquake?.maxScale) || 0) >= 50)
        : consolidatedConfirmed,
    [consolidatedConfirmed, confirmedHighOnly]
  );

  const visibleConfirmed = useMemo(
    () =>
      filteredConfirmed.filter((data) => {
        const rowId = idOf(data);
        return !String(rowId || "").startsWith("HIST_") && !data.test && !(data as any).isTest;
      }),
    [filteredConfirmed]
  );

  const confirmedDates = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const d of visibleConfirmed) {
      const lbl = jpDateOf(d.earthquake?.time || d.time, 0);
      if (lbl && lbl !== "地震情報" && !seen.has(lbl)) {
        seen.add(lbl);
        out.push(lbl);
      }
    }
    return out;
  }, [visibleConfirmed]);

  const filteredEewGroups = useMemo(
    () =>
      estimatedHighOnly
        ? eewGroups.filter((g) => (n(g.scale) || 0) >= 50)
        : eewGroups,
    [eewGroups, estimatedHighOnly]
  );

  const estimatedDates = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    if (historicalRun.event) {
      const lbl = jpDateOf(historicalRun.event.originTime, 0);
      if (lbl && lbl !== "地震情報") {
        seen.add(lbl);
        out.push(lbl);
      }
    }
    for (const g of filteredEewGroups) {
      const lbl = jpDateOf(g.time, 0);
      if (lbl && lbl !== "地震情報" && !seen.has(lbl)) {
        seen.add(lbl);
        out.push(lbl);
      }
    }
    return out;
  }, [filteredEewGroups, historicalRun.event]);

  const newestTime =
    visibleConfirmed[0]?.earthquake?.time ||
    visibleConfirmed[0]?.time ||
    (selected?.issue?.type !== "EEW"
      ? selected?.earthquake?.time || selected?.time
      : consolidatedConfirmed[0]?.earthquake?.time ||
        consolidatedConfirmed[0]?.time ||
        history[0]?.earthquake?.time ||
        history[0]?.time);

  const defaultConfirmedTopDate = jpDateOf(newestTime, 0);
  const displayedConfirmedTopDate =
    confirmedTopDate && confirmedDates.includes(confirmedTopDate)
      ? confirmedTopDate
      : defaultConfirmedTopDate;

  const selConfirmed =
    selected && selected.issue?.type !== "EEW"
      ? selected
      : visibleConfirmed[0] || consolidatedConfirmed[0] || history[0];
  const selectedId = selected ? idOf(selected) : "";

  const confirmedSideState = useMemo(
    () =>
      buildConfirmedSideReports({
        selConfirmed,
        selected,
        history,
        replayConfirmedReports: pastEewReplay?.confirmedReports,
        replayActiveConfirmedKey: pastEewReplay?.activeConfirmedKey,
      }),
    [
      history,
      pastEewReplay?.activeConfirmedKey,
      pastEewReplay?.confirmedReports,
      selConfirmed,
      selected,
    ]
  );

  // Side panel data for EEW
  let sideEewTime = "EEW 待機中";
  const selectedEewGroup = useMemo(
    () =>
      selectedEewKey
        ? filteredEewGroups.find((g) => g.reports.some((r) => r.data.id === selectedEewKey)) ||
          eewGroups.find((g) => g.reports.some((r) => r.data.id === selectedEewKey))
        : undefined,
    [filteredEewGroups, eewGroups, selectedEewKey]
  );
  const activeEewGroup = selectedEewGroup || filteredEewGroups[0] || eewGroups[0];
  if (historicalRun.event?.reports?.length) {
    const announcedCount = Math.max(
      1,
      Math.min(historicalRun.event.reports.length, historicalRun.index)
    );
    const curRep = historicalRun.event.reports[announcedCount - 1];
    sideEewTime = formatJstYmdHm(curRep?.time || historicalRun.event.originTime, "EEW 待機中");
  } else if (pastEewReplay?.reports?.length) {
    sideEewTime = formatJstYmdHm(pastEewReplay.reports[0]?.time, "EEW 待機中");
  } else if (activeEewGroup) {
    sideEewTime = formatJstYmdHm(activeEewGroup.time, "--");
  }

  const defaultEstimatedTopDate = historicalRun.event
    ? jpDateOf(historicalRun.event.originTime, 0)
    : filteredEewGroups.length
      ? jpDateOf(filteredEewGroups[0].time, 0)
      : "EEW 待機中";
  const displayedEstimatedTopDate =
    estimatedTopDate && estimatedDates.includes(estimatedTopDate)
      ? estimatedTopDate
      : defaultEstimatedTopDate;

  useEffect(() => {
    const pendingFrom = pendingPrevStepFromDateRef.current;
    if (pendingFrom && Date.now() <= pendingPrevStepExpiresAtRef.current) {
      const steppedDate = resolveAdjacentDateStep(confirmedDates, pendingFrom, "prev");
      if (steppedDate) {
        pendingPrevStepFromDateRef.current = null;
        confirmedProgScrollUntilRef.current = Date.now() + 180;
        scrollListToDateLabel(confirmedListRef.current, steppedDate);
        setConfirmedTopDate(steppedDate);
        return;
      }
    } else if (pendingFrom) {
      pendingPrevStepFromDateRef.current = null;
    }
    const el = confirmedListRef.current;
    if (!el || el.scrollTop <= 2) {
      setConfirmedTopDate(null);
      return;
    }
    setConfirmedTopDate(detectTopVisibleDateLabel(el));
  }, [visibleConfirmed, confirmedDates]);

  useEffect(() => {
    const el = estimatedListRef.current;
    if (!el || el.scrollTop <= 2) {
      setEstimatedTopDate(null);
      return;
    }
    setEstimatedTopDate(detectTopVisibleDateLabel(el));
  }, [filteredEewGroups, historicalRun.event]);

  return (
    <div ref={dockRef} className="qm-bottom-dock" aria-label="地震情報コントロール">
      <div className="qm-left-actions">
        <button
          type="button"
          className="qm-btn-silver"
          aria-expanded={settingsOpen}
          title="設定（テスト再生・音声設定）"
          onClick={onToggleSettingsDrawer}
        >
          設定
        </button>
      </div>

      <button
        type="button"
        className={`qm-btn-navy qm-mid-search${historySearchOpen ? " is-on" : ""}`}
        aria-expanded={historySearchOpen}
        onClick={onToggleHistorySearchDrawer}
      >
        過去検索
      </button>

      <div className="qm-windows">
        {/* 確定震度ウィンドウ */}
        <section className={`qm-window confirmed-win${confirmedCollapsed ? " is-collapsed" : ""}`}>
          <div className="qm-side-col">
            <div className="qm-side-time tabular-nums">
              {formatJstYmdHm(selConfirmed?.earthquake?.time || selConfirmed?.time, "--/-- --:--")}
            </div>
            <div className="qm-side-list qm-classic-scroll">
              {confirmedSideState.items.map((item, itemIdx) => {
                const isActive = item.key === confirmedSideState.activeKey;
                const origIdx = historyIndexById.get(idOf(item.event)) ?? 0;
                return (
                  <button
                    key={item.key + "_" + itemIdx}
                    type="button"
                    className={`qm-side-row${isActive ? " is-confirmed-active" : ""}`}
                    onClick={() => {
                      pendingPrevStepFromDateRef.current = null;
                      if (onSelectConfirmedSideReport) {
                        onSelectConfirmedSideReport(item, origIdx);
                      } else {
                        onSelectConfirmed(origIdx, item.event);
                      }
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="qm-main-col">
            <div className="qm-date-bar">{displayedConfirmedTopDate}</div>
            <div className="qm-col-head">
              <span>時刻</span>
              <span>震源地・地域</span>
              <span>最大震度</span>
            </div>
            <div
              ref={confirmedListRef}
              className="qm-event-list qm-classic-scroll"
              onScroll={(e) => {
                if (Date.now() < confirmedProgScrollUntilRef.current) return;
                pendingPrevStepFromDateRef.current = null;
                const label = detectTopVisibleDateLabel(e.currentTarget);
                if (label) setConfirmedTopDate(label);
              }}
            >
              {visibleConfirmed.map((data, idx) => {
                const rowId = idOf(data);
                const origIdx = historyIndexById.get(rowId) ?? idx;
                const isSelected = Boolean(
                  selected &&
                    selected.issue?.type !== "EEW" &&
                    (rowId === selectedId || areConfirmedSiblingReports(data, selected))
                );
                const evTime = data.earthquake?.time || data.time;
                const curDateLabel = jpDateOf(evTime, 0);
                const prevDateLabel =
                  idx > 0
                    ? jpDateOf(
                        visibleConfirmed[idx - 1].earthquake?.time || visibleConfirmed[idx - 1].time,
                        0
                      )
                    : curDateLabel;
                const showDateDivider =
                  idx > 0 && curDateLabel !== "地震情報" && curDateLabel !== prevDateLabel;
                return (
                  <Fragment key={rowId + "_" + idx}>
                    {showDateDivider && (
                      <div className="qm-divider" data-date-label={curDateLabel}>
                        {curDateLabel}
                      </div>
                    )}
                    <button
                      type="button"
                      data-date-label={curDateLabel}
                      className={`qm-ev-row${isSelected ? " selected" : ""}`}
                      onClick={() => {
                        pendingPrevStepFromDateRef.current = null;
                        onSelectConfirmed(origIdx, data);
                      }}
                    >
                      <time className="tabular-nums">{hmOf(evTime)}</time>
                      <span>{data.earthquake?.hypocenter?.name || "震源情報"}</span>
                      <b className="tabular-nums">{qmShortScale(data.earthquake?.maxScale)}</b>
                    </button>
                  </Fragment>
                );
              })}
              {visibleConfirmed.length === 0 && (
                <div style={{ padding: "18px 8px", textAlign: "center", color: "#64748b", fontSize: "12px" }}>
                  履歴なし
                </div>
              )}
            </div>
          </div>

          <div className="qm-tool-col">
            <div
              className="qm-badge-title"
              title="クリックで表示／非表示を切り替え"
              onClick={() => setConfirmedCollapsed((v) => !v)}
            >
              確定震度
            </div>
            <label className="qm-high-chk">
              <input
                type="checkbox"
                checked={confirmedHighOnly}
                onChange={(e) => setConfirmedHighOnly(e.target.checked)}
              />
              <span>
                5強以上の一覧<small>(該当日より)</small>
              </span>
            </label>
            <div className="qm-nav-btns">
              <button
                type="button"
                title="前日へ移動"
                onClick={() => {
                  const targetDate = resolveAdjacentDateStep(
                    confirmedDates,
                    displayedConfirmedTopDate,
                    "prev"
                  );
                  if (targetDate) {
                    pendingPrevStepFromDateRef.current = null;
                    const targetEv = visibleConfirmed.find(
                      (d) => jpDateOf(d.earthquake?.time || d.time, 0) === targetDate
                    );
                    if (targetEv) {
                      const origIdx = historyIndexById.get(idOf(targetEv)) ?? 0;
                      onSelectConfirmed(origIdx, targetEv);
                    }
                    confirmedProgScrollUntilRef.current = Date.now() + 180;
                    scrollListToDateLabel(confirmedListRef.current, targetDate);
                    setConfirmedTopDate(targetDate);
                    return;
                  }
                  pendingPrevStepFromDateRef.current = displayedConfirmedTopDate || null;
                  pendingPrevStepExpiresAtRef.current = Date.now() + 8000;
                  onStepPrevConfirmed(confirmedHighOnly, displayedConfirmedTopDate);
                }}
              >
                ‹
              </button>
              <button
                type="button"
                title="最新ライブへ戻る"
                onClick={() => {
                  pendingPrevStepFromDateRef.current = null;
                  confirmedProgScrollUntilRef.current = Date.now() + 180;
                  if (confirmedListRef.current) confirmedListRef.current.scrollTop = 0;
                  setConfirmedTopDate(confirmedDates[0] || null);
                  const newestEv = visibleConfirmed[0];
                  const newestOrigIdx = newestEv
                    ? (historyIndexById.get(idOf(newestEv)) ?? 0)
                    : 0;
                  onSelectConfirmed(newestOrigIdx, newestEv);
                }}
              >
                今日
              </button>
            </div>
          </div>
        </section>

        {/* 予測震度（気象庁発表）ウィンドウ */}
        <section className={`qm-window estimated-win${estimatedCollapsed ? " is-collapsed" : ""}`}>
          <div className="qm-side-col">
            <div className="qm-side-time tabular-nums">{sideEewTime}</div>
            <div className="qm-side-list qm-classic-scroll">
              {historicalRun.event?.reports?.length ? (
                <>
                  {historicalRun.phase === "cancelled" && (
                    <button type="button" className="qm-side-row is-eew-active">
                      取消
                    </button>
                  )}
                  {historicalRun.event.reports
                    .slice(
                      0,
                      Math.max(1, Math.min(historicalRun.event.reports.length, historicalRun.index))
                    )
                    .slice()
                    .reverse()
                    .map((r) => {
                      const origIdx = historicalRun.event!.reports.indexOf(r);
                      const curIdx =
                        Math.max(
                          1,
                          Math.min(historicalRun.event!.reports.length, historicalRun.index)
                        ) - 1;
                      const isActive =
                        historicalRun.phase !== "cancelled" && origIdx === curIdx;
                      const rLabel = reportLabelOf({
                        serial: r.serial,
                        isFinal: r.isFinal,
                        cancelled: false,
                      });
                      return (
                        <button
                          key={r.serial + "_" + origIdx}
                          type="button"
                          className={`qm-side-row${isActive ? " is-eew-active" : ""}`}
                          onClick={() => onSelectTestReport(historicalRun.event!, origIdx)}
                        >
                          {r.warning ? "警" : "予"} {rLabel} {qmShortScale(r.maxScale)}
                        </button>
                      );
                    })}
                </>
              ) : pastEewReplay?.reports?.length ? (
                pastEewReplay.reports.map((item, itemIdx) => {
                  const isActive = item.key === pastEewReplay.activeKey;
                  const rLabel = reportLabelOf({
                    serial: item.serial,
                    isFinal: item.isFinal,
                    cancelled: item.data.cancelled,
                  });
                  return (
                    <button
                      key={item.key + "_" + itemIdx}
                      type="button"
                      className={`qm-side-row${isActive ? " is-eew-active" : ""}`}
                      onClick={() => onSelectEewReport(item, pastEewReplay.groupKey)}
                    >
                      {item.data.cancelled
                        ? "取消"
                        : `${item.isWarn ? "警" : "予"} ${rLabel} ${qmShortScale(item.scale)}`}
                    </button>
                  );
                })
              ) : (
                activeEewGroup?.reports.map((item, idx) => {
                  const isActive =
                    item.data.id === selectedEewKey || (!selectedEewKey && idx === 0);
                  const rLabel = reportLabelOf({
                    serial: item.serial,
                    isFinal: item.isFinal,
                    cancelled: item.data.cancelled,
                  });
                  return (
                    <button
                      key={item.key + "_" + idx}
                      type="button"
                      className={`qm-side-row${isActive ? " is-eew-active" : ""}`}
                      onClick={() => onSelectEewReport(item, activeEewGroup.key)}
                    >
                      {item.data.cancelled
                        ? "取消"
                        : `${item.isWarn ? "警" : "予"} ${rLabel} ${qmShortScale(item.scale)}`}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="qm-main-col">
            <div className="qm-date-bar">{displayedEstimatedTopDate}</div>
            <div className="qm-col-head">
              <span>時刻</span>
              <span>震源地・報数</span>
              <span>最大震度</span>
            </div>
            <div
              ref={estimatedListRef}
              className="qm-event-list qm-classic-scroll"
              onScroll={(e) => {
                if (Date.now() < estimatedProgScrollUntilRef.current) return;
                const label = detectTopVisibleDateLabel(e.currentTarget);
                if (label) setEstimatedTopDate(label);
              }}
            >
              {historicalRun.event && (() => {
                const curIdx = Math.max(
                  0,
                  Math.min(historicalRun.event.reports.length - 1, historicalRun.index - 1)
                );
                const curR = historicalRun.event.reports[curIdx];
                const tag =
                  historicalRun.phase === "cancelled"
                    ? "取消"
                    : reportLabelOf({
                        serial: curR?.serial,
                        isFinal: curR?.isFinal,
                        cancelled: false,
                      });
                const kind = curR?.warning ? "警" : "予";
                const replayDateLabel = jpDateOf(historicalRun.event.originTime, 0);
                return (
                  <button
                    type="button"
                    data-date-label={replayDateLabel}
                    className="qm-ev-row selected"
                    onClick={() => onStartReplay(historicalRun.event!.id)}
                  >
                    <time className="tabular-nums">{hmOf(historicalRun.event.originTime)}</time>
                    <span>{`[${kind}]${historicalRun.event.name}(${tag})`}</span>
                    <b className="tabular-nums">
                      {qmShortScale(curR?.maxScale || historicalRun.event.maxScale)}
                    </b>
                  </button>
                );
              })()}

              {!historicalRun.event && filteredEewGroups.length === 0 ? (
                <div className="qm-divider">EEW履歴なし</div>
              ) : (
                filteredEewGroups.map((g, idx) => {
                  const latestRep = g.reports[0];
                  const tag = reportLabelOf({
                    serial: latestRep.serial,
                    isFinal: latestRep.isFinal,
                    cancelled: latestRep.data.cancelled,
                  });
                  const kind = latestRep.isWarn ? "警" : "予";
                  const isSelected =
                    !historicalRun.event && g.reports.some((r) => r.data.id === selectedEewKey);
                  const curDateLabel = jpDateOf(g.time, 0);
                  const prevDateLabel =
                    idx === 0
                      ? historicalRun.event
                        ? jpDateOf(historicalRun.event.originTime, 0)
                        : curDateLabel
                      : jpDateOf(filteredEewGroups[idx - 1].time, 0);
                  const showDateDivider =
                    curDateLabel !== "地震情報" && curDateLabel !== prevDateLabel;
                  return (
                    <Fragment key={g.key + "_" + idx}>
                      {showDateDivider && (
                        <div className="qm-divider" data-date-label={curDateLabel}>
                          {curDateLabel}
                        </div>
                      )}
                      <button
                        type="button"
                        data-date-label={curDateLabel}
                        className={`qm-ev-row${isSelected ? " selected" : ""}`}
                        onClick={() => onSelectEewReport(latestRep, g.key)}
                      >
                        <time className="tabular-nums">{hmOf(g.time)}</time>
                        <span>{`[${kind}]${g.label}(${tag})`}</span>
                        <b className="tabular-nums">{qmShortScale(g.scale)}</b>
                      </button>
                    </Fragment>
                  );
                })
              )}
            </div>
          </div>

          <div className="qm-tool-col">
            <div
              className="qm-badge-title"
              title="クリックで表示／非表示を切り替え"
              onClick={() => setEstimatedCollapsed((v) => !v)}
            >
              予測震度
            </div>
            <label className="qm-high-chk">
              <input
                type="checkbox"
                checked={estimatedHighOnly}
                onChange={(e) => setEstimatedHighOnly(e.target.checked)}
              />
              <span>
                5強以上の一覧<small>(該当日より)</small>
              </span>
            </label>
            <div className="qm-nav-btns">
              <button
                type="button"
                title="前日へ移動"
                onClick={() => {
                  if (!filteredEewGroups.length) return;
                  const targetDate = resolveAdjacentDateStep(
                    estimatedDates,
                    displayedEstimatedTopDate,
                    "prev"
                  );
                  if (targetDate) {
                    const targetGroup = filteredEewGroups.find(
                      (g) => jpDateOf(g.time, 0) === targetDate
                    );
                    if (targetGroup) {
                      onSelectEewReport(targetGroup.reports[0], targetGroup.key);
                    }
                    estimatedProgScrollUntilRef.current = Date.now() + 180;
                    scrollListToDateLabel(estimatedListRef.current, targetDate);
                    setEstimatedTopDate(targetDate);
                    return;
                  }
                  const cur = filteredEewGroups.findIndex((x) =>
                    x.reports.some((r) => r.data.id === selectedEewKey)
                  );
                  const next =
                    filteredEewGroups[cur < 0 ? 0 : Math.min(filteredEewGroups.length - 1, cur + 1)];
                  if (next) onSelectEewReport(next.reports[0], next.key);
                }}
              >
                ‹
              </button>
              <button
                type="button"
                title="最新のEEWへ戻る"
                onClick={() => {
                  estimatedProgScrollUntilRef.current = Date.now() + 180;
                  if (estimatedListRef.current) estimatedListRef.current.scrollTop = 0;
                  setEstimatedTopDate(null);
                  const first = filteredEewGroups[0];
                  if (first) onSelectEewReport(first.reports[0], first.key);
                }}
              >
                今日
              </button>
            </div>
          </div>
        </section>
      </div>

      <div className="qm-right-tools">
        <div className="qm-right-grid">
          <ZoomReadout />
          <button type="button" className="qm-btn-navy" onClick={onJapanFit}>
            全国表示
          </button>
          <button type="button" className="qm-btn-navy qm-zoom-btn" aria-label="拡大" onClick={onZoomIn}>
            ＋
          </button>
          <button type="button" className="qm-btn-navy" onClick={onFitPlots}>
            プロット全体
          </button>
          <button type="button" className="qm-btn-navy qm-zoom-btn" aria-label="縮小" onClick={onZoomOut}>
            −
          </button>
          <button type="button" className="qm-btn-navy" onClick={onCenterEpicenter}>
            震源地中心
          </button>
        </div>
        <div className="qm-ver-row" role="contentinfo" aria-label="地図データの出典・ライセンス">
          <button
            type="button"
            className={`qm-attribution-btn${attributionOpen ? " is-active" : ""}`}
            aria-expanded={attributionOpen}
            data-geo-source={geoSourceKind}
            title="地図データ：気象庁，Natural Earth・P2P・Wolfx・MapLibre の出典とライセンス詳細を表示"
            onClick={onToggleAttributionDrawer}
          >
            地図：気象庁，Natural Earth／地震情報：気象庁発表（P2P地震情報・Wolfx経由）
          </button>
          <span className="qm-ver">
            EarthQuake Map Version {displayedVersion}
          </span>
        </div>
      </div>
    </div>
  );
});
