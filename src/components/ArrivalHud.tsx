import { memo, useEffect, useMemo, useSyncExternalStore } from "react";
import type { AnomalyIssue, QuakeEvent, UserLocation } from "../types/quake";
import { syncedNowMs } from "../utils/clockSync";
import {
  distanceKm,
  estimateScaleAt,
  estimateWaveArrivalTimes,
  formatArrivalCountdownDigital,
  formatJstTime,
  n,
  parseJstTimeMs,
  resolveArrivalHudSeverityTier,
  resolveEewIntensityHypo,
  resolveHudLocationLabel,
  scaleName,
  scaleValue,
} from "../utils/quakeUtils";
import { arrivalTickStore } from "../utils/uiStores";

export interface ActiveEewHypoState {
  name: string;
  latitude: number;
  longitude: number;
  depth: number;
  magnitude: number | null;
  maxScale: number | null;
  originTime: string;
  replay: boolean;
  isAssumption: boolean;
  areas?: QuakeEvent["areas"];
}

interface ArrivalHudProps {
  userLoc: UserLocation;
  userArv?: number | null;
  currentEewHypo: ActiveEewHypoState | null;
  replayElapsedRef: React.MutableRefObject<number>;
  eventAnomalies: AnomalyIssue[];
  onExpire: (expiredHypo: ActiveEewHypoState) => void;
}

function formatPredictedShindoLabel(sc: number): string {
  const s = scaleName(sc);
  return s.startsWith("震度") ? `予想震度 ${s.slice(2)}` : `予想震度 ${s}`;
}

export const ArrivalHud = memo(function ArrivalHud({
  userLoc,
  userArv,
  currentEewHypo,
  replayElapsedRef,
  eventAnomalies,
  onExpire,
}: ArrivalHudProps) {
  void eventAnomalies;
  const tick = useSyncExternalStore(arrivalTickStore.subscribe, arrivalTickStore.get);
  void tick;

  const isActive = Boolean(
    userLoc.enabled && userLoc.lat !== null && userLoc.lon !== null && currentEewHypo
  );

  // Fallback timer only when live EEW HUD is active (e.g. if wave already expired at 900s)
  useEffect(() => {
    if (!isActive || !currentEewHypo || currentEewHypo.replay) return;
    const timer = setInterval(() => {
      arrivalTickStore.bump();
    }, 500);
    return () => clearInterval(timer);
  }, [isActive, currentEewHypo]);

  const baseMetrics = useMemo(() => {
    if (!userLoc.enabled || userLoc.lat === null || userLoc.lon === null || !currentEewHypo) {
      return null;
    }
    const hLat = currentEewHypo.latitude;
    const hLon = currentEewHypo.longitude;
    const uLat = userLoc.lat;
    const uLon = userLoc.lon;
    if (
      !Number.isFinite(hLat) ||
      !Number.isFinite(hLon) ||
      Math.abs(hLat) > 90 ||
      Math.abs(hLon) > 180 ||
      !Number.isFinite(uLat) ||
      !Number.isFinite(uLon) ||
      Math.abs(uLat) > 90 ||
      Math.abs(uLon) > 180
    ) {
      return null;
    }
    const epiKm = distanceKm({ lat: hLat, lng: hLon }, { lat: uLat, lng: uLon });
    if (!Number.isFinite(epiKm)) return null;
    const { s: sTravelSec } = estimateWaveArrivalTimes(currentEewHypo.depth, epiKm);
    if (!Number.isFinite(sTravelSec)) return null;
    const originMs = parseJstTimeMs(currentEewHypo.originTime);
    if (!currentEewHypo.replay && !Number.isFinite(originMs)) {
      return null;
    }
    const arrivalMs = Number.isFinite(originMs) ? originMs + sTravelSec * 1000 : NaN;
    const estHypo = resolveEewIntensityHypo(
      currentEewHypo,
      currentEewHypo.maxScale,
      currentEewHypo.isAssumption
    );
    const estScale = estimateScaleAt(estHypo, uLat, uLon, currentEewHypo.maxScale, {
      arv: userArv,
    });
    const capScale = scaleValue(currentEewHypo.maxScale);
    const hasValidMag = n(estHypo?.magnitude) !== null && n(estHypo?.magnitude)! > 0;
    let estText: string;
    let badgeScale: number | null = estScale;
    if (estScale !== null) {
      estText = formatPredictedShindoLabel(estScale);
    } else if (currentEewHypo.depth > 150) {
      estText = "異常震域";
      badgeScale = null;
    } else if (currentEewHypo.isAssumption) {
      if (capScale !== null && capScale >= 10 && epiKm <= 30) {
        estText = `${formatPredictedShindoLabel(capScale)}程度`;
        badgeScale = capScale;
      } else {
        estText = "予想震度 不明";
        badgeScale = null;
      }
    } else if (!hasValidMag) {
      estText = "予想震度 不明";
      badgeScale = null;
    } else {
      estText = "予想震度 1未満";
      badgeScale = 0;
    }
    const locName = resolveHudLocationLabel(userLoc.label, userLoc.query);
    const arrStr = formatJstTime(arrivalMs);
    const severityTier = resolveArrivalHudSeverityTier(badgeScale);
    return {
      sTravelSec,
      originMs,
      estText,
      severityTier,
      locName,
      arrStr,
    };
  }, [userLoc, userArv, currentEewHypo]);

  const elapsedSec =
    baseMetrics && currentEewHypo
      ? currentEewHypo.replay
        ? replayElapsedRef.current
        : Number.isFinite(baseMetrics.originMs)
          ? (syncedNowMs() - baseMetrics.originMs) / 1000
          : 0
      : 0;
  const remainSec = baseMetrics && Number.isFinite(elapsedSec) ? baseMetrics.sTravelSec - elapsedSec : 0;
  const expired = Boolean(baseMetrics && currentEewHypo && !currentEewHypo.replay && remainSec <= -240);

  useEffect(() => {
    if (expired && currentEewHypo) {
      onExpire(currentEewHypo);
    }
  }, [expired, currentEewHypo, onExpire]);

  if (!baseMetrics || expired || !Number.isFinite(remainSec)) return null;

  const isImminent = remainSec > 0 && remainSec <= 20;
  const isArrived = remainSec <= 0;

  return (
    <div
      className={`arrival-hud ${baseMetrics.severityTier}${
        isImminent ? " is-imminent" : isArrived ? " is-arrived" : ""
      }`}
      aria-live="polite"
    >
      <div className="arrival-hud-header">
        <span className="arrival-hud-loc">{baseMetrics.locName}</span>
        <span className="arrival-hud-scale-badge">{baseMetrics.estText}</span>
      </div>
      <div className="arrival-hud-main tabular-nums">
        <span className="arrival-hud-eta">
          主要動到達予想 <strong>{baseMetrics.arrStr}</strong>
        </span>
        {remainSec > 0 ? (
          <strong className="arrival-hud-countdown">
            あと {formatArrivalCountdownDigital(remainSec)}
          </strong>
        ) : (
          <strong className="arrival-hud-countdown is-arrived-badge">主要動到達済</strong>
        )}
      </div>
    </div>
  );
});

