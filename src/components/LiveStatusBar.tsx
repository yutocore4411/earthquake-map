import { memo, useEffect, useState } from "react";
import type { AnomalyIssue, ConnectionHealth } from "../types/quake";
import { PUBLIC_DISTRIBUTION } from "../publicMode";

interface LiveStatusBarProps {
  statusText?: string;
  connHealth: ConnectionHealth;
  activeMonitorIssues: AnomalyIssue[];
}

export const LiveStatusBar = memo(function LiveStatusBar({
  connHealth,
  activeMonitorIssues,
}: LiveStatusBarProps) {
  const [online, setOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine
  );
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    update();
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  const dmdataOk =
    PUBLIC_DISTRIBUTION ||
    !connHealth.dmdataConfigured ||
    connHealth.dmdataWs === "open";
  const allStreamsHealthy =
    dmdataOk &&
    connHealth.wolfxWs === "open" &&
    connHealth.wolfxVerified !== false &&
    connHealth.p2pWs === "open" &&
    (PUBLIC_DISTRIBUTION || connHealth.jmaSse === "open");

  // 観測点辞書が極端に少ない場合（1000地点未満）も異常として検知
  const isStationLow =
    typeof connHealth.stationCount === "number" &&
    connHealth.stationCount > 0 &&
    connHealth.stationCount < 1000;

  const hasMonitorAlert =
    !online || !allStreamsHealthy || activeMonitorIssues.length > 0 || isStationLow;
  const monitorAlertSummary = activeMonitorIssues.map((x) => x.message).join(" / ");

  // 正常時は何も表示しない（接続異常・観測点不足・警告発生時のみ表示）
  if (!hasMonitorAlert) return null;

  const dmdataTitlePart = connHealth.dmdataConfigured
    ? `DMDATA WS: ${connHealth.dmdataWs || "closed"}${connHealth.dmdataError ? ` (${connHealth.dmdataError})` : ""} / `
    : "";

  return (
    <div className="live-status">
      <i className="live-dot is-warn" />
      {!online && (
        <span
          className="source-status-text"
          style={{ color: "#ffd166" }}
          title="通信が切断されています。表示は最後に取得した情報で、新しい発表ではありません"
        >
          ⚠ オフライン（表示は最後に取得した情報です）
        </span>
      )}
      {isStationLow && (
        <span
          className="source-status-text"
          style={{ color: "#ffd166" }}
          title="観測点座標データの読み込み件数が通常より少ない状態です"
        >
          ⚠ 観測点データ不足 ({connHealth.stationCount}地点)
        </span>
      )}
      {activeMonitorIssues.length > 0 && (
        <span
          className="source-status-text"
          style={{ color: activeMonitorIssues.some((x) => x.severity === "error") ? "#ff8a8a" : "#ffd166" }}
          title={monitorAlertSummary}
        >
          ⚠ {activeMonitorIssues[0].message}
          {activeMonitorIssues.length > 1 ? ` 他${activeMonitorIssues.length - 1}件` : ""}
        </span>
      )}
      <span
        className="source-status-text tabular-nums"
        title={`${PUBLIC_DISTRIBUTION ? "" : dmdataTitlePart}Wolfx EEW WS: ${connHealth.wolfxWs} / P2P WS: ${connHealth.p2pWs}${PUBLIC_DISTRIBUTION ? "" : ` / 気象庁公式 SSE: ${connHealth.jmaSse}`} / 観測点辞書: ${connHealth.stationCount}点${monitorAlertSummary ? ` / ${monitorAlertSummary}` : ""}`}
      >
        {!PUBLIC_DISTRIBUTION && connHealth.dmdataConfigured
          ? `DMDATA:${connHealth.dmdataWs === "open" ? "○" : "×"} · `
          : ""}
        Wolfx:{connHealth.wolfxWs === "open" ? "○" : "×"} · P2P:
        {connHealth.p2pWs === "open" ? "○" : "×"}
        {!PUBLIC_DISTRIBUTION &&
          ` · JMA公式:${connHealth.jmaSse === "open" ? "○" : "×"}`}
      </span>
    </div>
  );
});
