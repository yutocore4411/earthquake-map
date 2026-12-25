import { forwardRef, memo, useEffect, useImperativeHandle, useRef } from "react";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// @ts-ignore - vite ?url asset
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { feature as topoFeature } from "topojson-client";
type Topology = any;
import { zoomReadoutStore, arrivalTickStore } from "../utils/uiStores";
import { japanFraming, MIN_FRAMING_ZOOM } from "../utils/mapFraming";
import { syncedNowMs } from "../utils/clockSync";
import { PUBLIC_FEATURES } from "../publicMode";
import {
  JMA_AREA_BY_CODE,
  resolveJmaAreaByCode,
  resolveJmaAreaCentroid,
} from "../data/jmaAreas";
import { FALLBACK_POLY } from "../data/pastEvents";
import type {
  IntensityDisplayMode,
  IntensitySourceKind,
  QuakeHypocenter,
  QuakePoint,
  RegionIntensitySummary,
  RenderedStationPoint,
  StationRegistry,
  UiTheme,
  UserLocation,
} from "../types/quake";
import {
  aggregateRegionIntensities,
  concreteScaleValue,
  cullOverlappingScreenLabels,
  distanceKm,
  distanceKmCoords,
  estimateWaveArrivalTimes,
  evaluatePromptViewportFollowup,
  featCode,
  featName,
  getWaveCircleEdgeStyle,
  mergeRenderedStationPoints,
  n,
  norm,
  normalizePrefName,
  parseJstTimeMs,
  resolveIntensityCircleStyle,
  resolveMapLayerThemeStyles,
  resolvePointLocationMeta,
  resolvePointPosition,
  scaleColors,
  scaleDigit,
  scaleName,
  scaleValue,
  subdivisionAreaIdentityKey,
  travelWaveFront,
} from "../utils/quakeUtils";

type ArcCoord = number[];

// MapLibre GL 版（配布版）。見た目・色・文言・計算は Leaflet 版と同一に保ち、
// 描画エンジンだけを GPU 描画に置き換えてドラッグ・ズームを滑らかにする。
// ズーム値は内部では Leaflet 基準（世界幅256px）で扱い、MapLibre へ渡す際に
// -1 換算する（MapLibre は世界幅512px基準）。
const MIN_MAP_ZOOM = MIN_FRAMING_ZOOM; // Leaflet基準（横向きスマホで日本全体を収めるため）
const MAX_MAP_ZOOM = 11;
const FLY_DURATION_MS = 700;
const mlZoom = (leafletZoom: number) => Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, leafletZoom)) - 1;
const leafletZoomOf = (map: maplibregl.Map) => map.getZoom() + 1;

let workerConfigured = false;
function ensureWorker() {
  if (workerConfigured) return;
  workerConfigured = true;
  try {
    maplibregl.setWorkerUrl(new URL(maplibreWorkerUrl as string, window.location.href).href);
  } catch {
    /* worker URL 設定に失敗しても既定動作に任せる */
  }
}

const EMPTY_FC: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };
const SCALES = [10, 20, 30, 40, 45, 46, 50, 55, 60, 70];

function simplifyTopoArc(arc: ArcCoord[], sx: number, sy: number, tolDeg: number, deltaEncoded: boolean): ArcCoord[] {
  const n = arc.length;
  if (n <= 6) return arc;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  if (deltaEncoded) {
    let x = 0;
    let y = 0;
    for (let i = 0; i < n; i++) {
      x += arc[i][0];
      y += arc[i][1];
      xs[i] = x * sx;
      ys[i] = y * sy;
    }
  } else {
    for (let i = 0; i < n; i++) {
      xs[i] = arc[i][0] * sx;
      ys[i] = arc[i][1] * sy;
    }
  }
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const tolSq = tolDeg * tolDeg;
  const stack: number[] = [0, n - 1];
  while (stack.length > 0) {
    const end = stack.pop()!;
    const start = stack.pop()!;
    const ax = xs[start];
    const ay = ys[start];
    const bx = xs[end];
    const by = ys[end];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let maxD = 0;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      let dSq: number;
      if (lenSq === 0) {
        const ex = xs[i] - ax;
        const ey = ys[i] - ay;
        dSq = ex * ex + ey * ey;
      } else {
        let t = ((xs[i] - ax) * dx + (ys[i] - ay) * dy) / lenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const px = ax + t * dx - xs[i];
        const py = ay + t * dy - ys[i];
        dSq = px * px + py * py;
      }
      if (dSq > maxD) {
        maxD = dSq;
        maxIdx = i;
      }
    }
    if (maxD > tolSq && maxIdx >= 0) {
      keep[maxIdx] = 1;
      stack.push(start, maxIdx, maxIdx, end);
    }
  }
  const out: ArcCoord[] = [];
  if (deltaEncoded) {
    let prevX = 0;
    let prevY = 0;
    let curX = 0;
    let curY = 0;
    for (let i = 0; i < n; i++) {
      curX += arc[i][0];
      curY += arc[i][1];
      if (keep[i]) {
        out.push([curX - prevX, curY - prevY]);
        prevX = curX;
        prevY = curY;
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      if (keep[i]) out.push(arc[i]);
    }
  }
  return out;
}

function extractTopoFeatures(raw: unknown, simplifyTolDeg = 0): GeoJSON.Feature[] {
  const topology = raw as Topology & {
    transform?: { scale?: [number, number]; translate?: [number, number] };
    arcs?: ArcCoord[][];
  } | null | undefined;
  if (!topology || topology.type !== "Topology" || !topology.objects) return [];
  const objKey = Object.keys(topology.objects)[0];
  if (!objKey) return [];
  const obj = topology.objects[objKey];
  if (!obj) return [];

  let targetTopology: Topology = topology;
  if (simplifyTolDeg > 0 && Array.isArray(topology.arcs) && topology.arcs.length > 0) {
    const sx = topology.transform?.scale?.[0] ?? 1;
    const sy = topology.transform?.scale?.[1] ?? 1;
    const deltaEncoded = Boolean(topology.transform);
    const simplifiedArcs = (topology.arcs as ArcCoord[][]).map((arc: ArcCoord[]) =>
      simplifyTopoArc(arc, sx, sy, simplifyTolDeg, deltaEncoded)
    );
    targetTopology = {
      ...topology,
      arcs: simplifiedArcs as unknown as Topology["arcs"],
    };
  }

  const res = topoFeature(targetTopology, obj) as any;
  if (res.type === "FeatureCollection" && Array.isArray(res.features)) {
    return res.features.filter((f: unknown): f is GeoJSON.Feature => Boolean((f as GeoJSON.Feature | null)?.geometry));
  }
  if (res.type === "Feature" && res.geometry) {
    return [res];
  }
  return [];
}

export interface QuakeMapHandle {
  flyTo: (lat: number, lon: number, zoom?: number, duration?: number) => void;
  setView: (lat: number, lon: number, zoom: number, animate?: boolean) => void;
  fitJapan: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  fitBoundsToPlots: (fallbackHypo?: { latitude?: number | null; longitude?: number | null } | null) => void;
  fitOrExpandPromptView: (options?: { isFollowup?: boolean }) => void;
  centerOnEpicenter: (
    lat: number | null,
    lon: number | null,
    waveRadiusKm?: number | null
  ) => boolean;
  optimizeEewView: (opts: {
    lat: number;
    lon: number;
    isInitial: boolean;
    waveRadiusKm?: number | null;
  }) => void;
  renderPromptMarkers: (
    points: QuakePoint[],
    hypo: QuakeHypocenter,
    registry: StationRegistry,
    showAreaMarkers: boolean,
    options?: { incremental?: boolean; preservePopup?: boolean }
  ) => number;
  renderStationPoints: (
    points: QuakePoint[],
    registry: StationRegistry,
    options?: { incremental?: boolean; preservePopup?: boolean }
  ) => { total: number; exact: number };
  renderEewZones: (
    zones: Array<{
      code?: string;
      areaCode?: string;
      name?: string;
      area?: string;
      region?: string;
      pref?: string;
      scaleTo?: number | string | null;
      scaleFrom?: number | string | null;
      maxScale?: number | string | null;
      scale?: number | string | null;
      latitude?: number | null;
      longitude?: number | null;
      lat?: number | null;
      lon?: number | null;
      lng?: number | null;
    }>,
    hypocenter: QuakeHypocenter | null | undefined,
    fallbackScale: number | null,
    expandAllAreas: boolean,
    registry: StationRegistry,
    options?: { preservePopup?: boolean; training?: boolean }
  ) => number;
  setEpicenter: (lat: number | null, lon: number | null, name?: string) => void;
  clearIntensity: () => void;
  clearEventMarkers: (keepWaves?: boolean, onlyReplayWaves?: boolean, keepEpicenter?: boolean) => void;
  addWave: (
    key: string,
    lat: number,
    lon: number,
    depth: number,
    originTimeRaw: string,
    replay: boolean,
    initialElapsed?: number
  ) => void;
  removeWave: (key: string) => void;
  clearWaves: (onlyReplay?: boolean) => void;
  setLandCancelled: (cancelled: boolean) => void;
  setAreaMarkersVisible: (visible: boolean) => void;
  syncUserMarker: (userLoc: UserLocation) => void;
  getFeatures: () => GeoJSON.Feature[];
  getEewGrid: () => Array<{ lat: number; lng: number; name: string; areaCode: string; pref?: string }>;
}

interface QuakeMapViewProps {
  displayMode: IntensityDisplayMode;
  epicenterBlink?: boolean;
  uiTheme?: UiTheme;
  showPWave: boolean;
  showSWave: boolean;
  replayActive: boolean;
  replayActiveRef?: React.MutableRefObject<boolean>;
  replaySpeed: number;
  replayElapsedRef: React.MutableRefObject<number>;
  replayLastRef: React.MutableRefObject<number>;
  onReplayProgress?: (elapsedSec: number) => void;
  onFrameStall?: (lagMs: number) => void;
  onReplayEnd: () => void;
  onGeoLoaded: (features: GeoJSON.Feature[]) => void;
  onUserInteract?: () => void;
}

interface WaveEntry {
  lat: number;
  lon: number;
  depth: number;
  origin: number;
  replay: boolean;
  pRadiusKm?: number;
  sRadiusKm?: number;
  pExtrapolated?: boolean;
  sExtrapolated?: boolean;
  pActive?: boolean;
  sActive?: boolean;
}

const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;
const FOUR_PI = Math.PI * 4;
const MAX_MERCATOR_LAT = 85.0511287798;
const WAVE_SEGMENTS = 72;
const WAVE_SIN_BEARINGS = new Float64Array(WAVE_SEGMENTS);
const WAVE_COS_BEARINGS = new Float64Array(WAVE_SEGMENTS);
for (let i = 0; i < WAVE_SEGMENTS; i++) {
  const theta = (i * 2 * Math.PI) / WAVE_SEGMENTS;
  WAVE_SIN_BEARINGS[i] = Math.sin(theta);
  WAVE_COS_BEARINGS[i] = Math.cos(theta);
}


const spriteCache = new Map<string, { sp: HTMLCanvasElement; box: number }>();

function getIntensitySprite(
  scale: number,
  radius: number,
  dpr: number,
  theme: UiTheme = "blue",
  kind?: IntensitySourceKind
) {
  const style = resolveIntensityCircleStyle(theme, kind);
  const kindKey = style.variant === "blue" ? "std" : kind === "predicted" ? "pred" : "obs";
  const key = `${scale}_${radius}_${dpr}_${style.variant}_${kindKey}`;
  const existing = spriteCache.get(key);
  if (existing) return existing;

  const box = Math.ceil((radius + (style.variant === "blue" ? 3 : 4)) * 2);
  const cx = box / 2;
  const cy = box / 2;
  const font = Math.round(radius * 1.28);
  const sp = document.createElement("canvas");
  sp.width = Math.round(box * dpr);
  sp.height = Math.round(box * dpr);
  const ctx = sp.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  if (style.variant === "slate") {
    ctx.save();
    if (style.dropShadowColor) {
      ctx.shadowColor = style.dropShadowColor;
      ctx.shadowBlur = 2.2;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0.9;
    }
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = scaleColors[scale] || "#526dce";
    ctx.fill();
    ctx.restore();

    if (style.innerRimColor) {
      const topSheen = ctx.createLinearGradient(cx, cy - radius, cx, cy + radius);
      topSheen.addColorStop(0, style.innerRimColor);
      topSheen.addColorStop(0.48, "rgba(255,255,255,0)");
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(1, radius - 0.8), 0, Math.PI * 2);
      ctx.fillStyle = topSheen;
      ctx.fill();
    }

    ctx.beginPath();
    ctx.arc(cx, cy, radius + 0.65, 0, Math.PI * 2);
    ctx.lineWidth = 0.7;
    ctx.strokeStyle = "rgba(24, 38, 56, 0.52)";
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.lineWidth = radius < 7 ? 1.45 : 1.7;
    ctx.strokeStyle = style.outerStrokeColor;
    ctx.stroke();
  } else if (style.variant === "dark") {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = scaleColors[scale] || "#526dce";
    ctx.fill();

    const tacticalSheen = ctx.createLinearGradient(cx, cy - radius, cx, cy + radius);
    tacticalSheen.addColorStop(0, "rgba(255,255,255,0.18)");
    tacticalSheen.addColorStop(0.5, "rgba(255,255,255,0)");
    tacticalSheen.addColorStop(1, "rgba(0,0,0,0.34)");
    ctx.fillStyle = tacticalSheen;
    ctx.fill();

    if (style.innerRimColor) {
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(1, radius - 1.25), 0, Math.PI * 2);
      ctx.lineWidth = 1.05;
      ctx.strokeStyle = style.innerRimColor;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.lineWidth = radius < 7 ? 1.4 : 1.65;
    ctx.strokeStyle = style.outerStrokeColor;
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = scaleColors[scale] || "#526dce";
    ctx.fill();

    const shine = ctx.createRadialGradient(cx - radius * 0.25, cy - radius * 0.35, 0.5, cx, cy, radius);
    shine.addColorStop(0, "rgba(255,255,255,0.4)");
    shine.addColorStop(0.55, "rgba(255,255,255,0.02)");
    shine.addColorStop(1, "rgba(0,0,0,0.28)");
    ctx.fillStyle = shine;
    ctx.fill();

    ctx.lineWidth = radius < 7 ? 1.2 : 1.5;
    ctx.strokeStyle = "#0e151f";
    ctx.stroke();
  }

  const digit = scaleDigit(scale);
  const isWeak = scale === 45 || scale === 46 || scale === 55;
  const isStrong = scale === 50 || scale === 60;
  const textY = isWeak ? cy - radius * 0.08 : isStrong ? cy + radius * 0.1 : cy + 0.5;
  ctx.font = `900 ${font}px 'Hiragino Sans','Meiryo',sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(1.8, font * 0.28);
  ctx.strokeStyle = style.textStrokeColor;
  ctx.strokeText(digit, cx, textY);
  ctx.fillStyle = "#ffffff";
  ctx.fillText(digit, cx, textY);

  if (isWeak || isStrong) {
    const barW = radius * 0.92;
    const barH = Math.max(1.3, radius * 0.16);
    const barY = isWeak ? cy + radius * 0.52 : cy - radius * 0.56;
    ctx.fillStyle = style.textStrokeColor;
    ctx.fillRect(cx - barW / 2 - 0.7, barY - barH / 2 - 0.7, barW + 1.4, barH + 1.4);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(cx - barW / 2, barY - barH / 2, barW, barH);
  }

  const entry = { sp, box };
  if (spriteCache.size >= 160) {
    const oldest = spriteCache.keys().next().value;
    if (oldest !== undefined) spriteCache.delete(oldest);
  }
  spriteCache.set(key, entry);
  return entry;
}

function buildStationPopupElement(pt: RenderedStationPoint): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "qm-map-popup";

  const kindEl = document.createElement("div");
  kindEl.className = `qm-popup-kind ${pt.kind === "predicted" ? "is-predicted" : "is-observed"}`;
  kindEl.textContent = pt.kind === "predicted" ? "予測震度（EEW）" : "観測震度（確定）";
  wrap.appendChild(kindEl);

  const areaParts: string[] = [];
  if (pt.pref) areaParts.push(pt.pref);
  if (
    pt.areaName &&
    pt.areaName !== pt.pref &&
    pt.areaName !== pt.addr &&
    !pt.addr.startsWith(pt.areaName)
  ) {
    areaParts.push(pt.areaName);
  }
  if (pt.city && pt.city !== pt.pref && !pt.addr.startsWith(pt.city)) {
    areaParts.push(pt.city);
  }
  if (areaParts.length > 0) {
    const adminEl = document.createElement("div");
    adminEl.className = "qm-popup-admin";
    adminEl.textContent = areaParts.join(" ");
    wrap.appendChild(adminEl);
  }

  const mainEl = document.createElement("div");
  mainEl.className = "qm-popup-main";
  mainEl.textContent = `${pt.addr}　${scaleName(pt.scale)}`;
  wrap.appendChild(mainEl);

  return wrap;
}
function buildEewHoverTooltipElement(
  pt: RenderedStationPoint,
  waves: Map<string, WaveEntry>,
  replayElapsedSec: number
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "qm-eew-hover-box";

  const titleEl = document.createElement("div");
  titleEl.className = "qm-eew-hover-title";
  titleEl.textContent = pt.addr.replace(/（公式予想区域）|（推定）/, "");
  wrap.appendChild(titleEl);

  const scaleEl = document.createElement("div");
  scaleEl.className = "qm-eew-hover-line";
  scaleEl.textContent = `予想震度 ${scaleName(pt.scale).replace(/^震度/, "")}`;
  wrap.appendChild(scaleEl);

  const arrivalEl = document.createElement("div");
  arrivalEl.className = "qm-eew-hover-line";

  let chosenWave: WaveEntry | undefined;
  let chosenRemainSec = Infinity;
  let chosenS = 0;
  for (const w of waves.values()) {
    const dKm = distanceKmCoords(w.lat, w.lon, pt.lat, pt.lng);
    const { s: sSec } = estimateWaveArrivalTimes(w.depth, dKm);
    const elapsedSec = w.replay
      ? replayElapsedSec
      : Math.max(0, (syncedNowMs() - w.origin) / 1000);
    const rem = sSec - elapsedSec;
    if (!chosenWave || (rem > 0 && (chosenRemainSec <= 0 || rem < chosenRemainSec))) {
      chosenWave = w;
      chosenRemainSec = rem;
      chosenS = sSec;
    }
  }
  if (chosenWave) {
    void chosenS;
    const remainSec = Math.ceil(chosenRemainSec);
    // Public build: arrived / not-arrived only. Do not show a locally
    // calculated arrival countdown for the hovered place.
    arrivalEl.textContent = remainSec > 0 ? "主要動未到達" : "主要動到達済";
  } else {
    arrivalEl.textContent = "主要動到達予測";
  }
  wrap.appendChild(arrivalEl);

  return wrap;
}


function buildPrefFillPopupElement(summary: RegionIntensitySummary): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "qm-map-popup";

  const kindEl = document.createElement("div");
  kindEl.className = `qm-popup-kind ${summary.kind === "predicted" ? "is-predicted" : "is-observed"}`;
  kindEl.textContent =
    summary.kind === "predicted" ? "予測震度（細分区域内最大）" : "観測震度（細分区域内最大）";
  wrap.appendChild(kindEl);

  const areaMeta = resolveJmaAreaByCode(summary.regionKey);
  if (areaMeta && areaMeta.pref && areaMeta.pref !== summary.regionName) {
    const adminEl = document.createElement("div");
    adminEl.className = "qm-popup-admin";
    adminEl.textContent = `${areaMeta.pref}（区域コード ${summary.regionKey}）`;
    wrap.appendChild(adminEl);
  }

  const mainEl = document.createElement("div");
  mainEl.className = "qm-popup-main";
  mainEl.textContent = `${summary.regionName}　最大 ${scaleName(summary.maxScale)}`;
  wrap.appendChild(mainEl);

  const countEl = document.createElement("div");
  countEl.className = "qm-popup-admin";
  countEl.textContent = `対象データ数: ${summary.pointCount}件`;
  wrap.appendChild(countEl);

  const noteEl = document.createElement("div");
  noteEl.className = "qm-popup-note";
  noteEl.textContent = "※気象庁・細分区域内最大震度の集約表示（全域が同一震度ではありません）";
  wrap.appendChild(noteEl);

  return wrap;
}


function getResponsivePadding(map: maplibregl.Map): {
  topLeft: [number, number];
  bottomRight: [number, number];
} {
  const el = map.getContainer();
  const w = el.clientWidth;
  if (w < 680) {
    return { topLeft: [24, 110], bottomRight: [24, 150] };
  }
  return {
    topLeft: [Math.min(280, Math.round(w * 0.24)), 76],
    bottomRight: [110, 128],
  };
}

function paddingOf(pad: { topLeft: [number, number]; bottomRight: [number, number] }) {
  return {
    top: pad.topLeft[1],
    left: pad.topLeft[0],
    bottom: pad.bottomRight[1],
    right: pad.bottomRight[0],
  };
}

// 速報の四角アイコン画像（index.css .intensity-square と同仕様を Canvas で再現）
function getPromptSquareImage(scale: number, theme: UiTheme, dpr: number) {
  const box = 38;
  const sp = document.createElement("canvas");
  sp.width = Math.round(box * dpr);
  sp.height = Math.round(box * dpr);
  const ctx = sp.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const x = 2;
  const y = 2;
  const size = 34;
  const radius = theme === "dark" ? 3 : theme === "slate" ? 4 : 5;
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.45)";
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1;
  ctx.beginPath();
  ctx.roundRect(x, y, size, size, radius);
  ctx.fillStyle = scaleColors[scale] || "#526dce";
  ctx.fill();
  ctx.restore();
  const sheen = ctx.createLinearGradient(x, y, x, y + size);
  sheen.addColorStop(0, "rgba(255,255,255,0.35)");
  sheen.addColorStop(0.5, "rgba(255,255,255,0)");
  sheen.addColorStop(1, "rgba(0,0,0,0.18)");
  ctx.beginPath();
  ctx.roundRect(x, y, size, size, radius);
  ctx.fillStyle = sheen;
  ctx.fill();
  ctx.beginPath();
  ctx.roundRect(x + 1, y + 1, size - 2, size - 2, Math.max(1, radius - 1));
  ctx.lineWidth = theme === "dark" ? 1.5 : theme === "slate" ? 2.5 : 2;
  ctx.strokeStyle = theme === "dark" ? "#060a12" : "#ffffff";
  ctx.stroke();
  const digit = scaleDigit(scale);
  const isWeak = scale === 45 || scale === 46 || scale === 55;
  const isStrong = scale === 50 || scale === 60;
  const cx = box / 2;
  const cy = box / 2;
  const textY = isWeak ? cy - 2 : isStrong ? cy + 2 : cy + 0.5;
  ctx.font = `900 22px 'Hiragino Sans','Meiryo',sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 2.8;
  ctx.strokeStyle = "#0b1118";
  ctx.strokeText(digit, cx, textY);
  ctx.fillStyle = "#ffffff";
  ctx.fillText(digit, cx, textY);
  if (isWeak || isStrong) {
    const barW = 16;
    const barH = 2.5;
    const barY = isWeak ? cy + 10 : cy - 11;
    ctx.fillStyle = "#0b1118";
    ctx.fillRect(cx - barW / 2 - 0.7, barY - barH / 2 - 0.7, barW + 1.4, barH + 1.4);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(cx - barW / 2, barY - barH / 2, barW, barH);
  }
  return { sp, box };
}

function wavePolygonFeature(
  w: WaveEntry,
  radiusKm: number,
  waveType: "P" | "S",
  extrapolated: boolean
): GeoJSON.Feature | null {
  if (!radiusKm || !(radiusKm > 0)) return null;
  const angularDist = Math.min(Math.PI - 1e-4, radiusKm / EARTH_RADIUS_KM);
  const sinAd = Math.sin(angularDist);
  const cosAd = Math.cos(angularDist);
  const lat1Rad = w.lat * DEG_TO_RAD;
  const lon1Rad = w.lon * DEG_TO_RAD;
  const sinLat1 = Math.sin(lat1Rad);
  const cosLat1 = Math.cos(lat1Rad);
  const coords: number[][] = [];
  let previousLonRad = lon1Rad;
  for (let i = 0; i <= WAVE_SEGMENTS; i++) {
    const idx = i % WAVE_SEGMENTS;
    const sinLat2 = Math.max(
      -1,
      Math.min(1, sinLat1 * cosAd + cosLat1 * sinAd * WAVE_COS_BEARINGS[idx])
    );
    const lat2Rad = Math.asin(sinLat2);
    const dLonRad = Math.atan2(
      WAVE_SIN_BEARINGS[idx] * sinAd * cosLat1,
      cosAd - sinLat1 * sinLat2
    );
    let lon2Rad = lon1Rad + dLonRad;
    while (lon2Rad - previousLonRad > Math.PI) lon2Rad -= 2 * Math.PI;
    while (lon2Rad - previousLonRad < -Math.PI) lon2Rad += 2 * Math.PI;
    previousLonRad = lon2Rad;
    const lat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat2Rad / DEG_TO_RAD));
    coords.push([lon2Rad / DEG_TO_RAD, lat]);
  }
  return {
    type: "Feature",
    properties: { waveType, extrapolated: extrapolated ? 1 : 0 },
    geometry: { type: "Polygon", coordinates: [coords] },
  };
}

interface PromptEntry {
  scale: number;
  lat: number;
  lng: number;
  point: RenderedStationPoint;
}

export const QuakeMapView = memo(forwardRef<QuakeMapHandle, QuakeMapViewProps>(function QuakeMapView(
  {
    displayMode,
    epicenterBlink = true,
    uiTheme = "blue",
    showPWave,
    showSWave,
    replayActive,
    replayActiveRef: externalReplayActiveRef,
    replaySpeed,
    replayElapsedRef,
    replayLastRef,
    onReplayProgress,
    onFrameStall,
    onReplayEnd,
    onGeoLoaded,
    onUserInteract,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const mapReadyRef = useRef(false);
  const landCancelledRef = useRef(false);
  const featuresRef = useRef<GeoJSON.Feature[]>([]);
  const prefBoundsCacheRef = useRef<Map<string, any>>(new Map());
  const prefPointCacheRef = useRef<Map<string, { lat: number; lng: number }>>(new Map());
  const featureLayersRef = useRef<Map<string, any[]>>(new Map());

  const promptMarkerMapRef = useRef<Map<string, PromptEntry>>(new Map());
  const visiblePromptKeysRef = useRef<Set<string>>(new Set());
  const areaMarkersVisibleFlagRef = useRef(true);
  const lastRenderedPointsRef = useRef<RenderedStationPoint[]>([]);
  const stationPointsRef = useRef<RenderedStationPoint[]>([]);
  const lastSourceKindRef = useRef<IntensitySourceKind>("observed");
  const lastRenderModeRef = useRef<"eew" | "prompt" | "detail" | null>(null);
  const prefSummariesRef = useRef<Map<string, RegionIntensitySummary>>(new Map());
  const activePrefCodesRef = useRef<Set<string>>(new Set());

  const epicenterMarkerRef = useRef<maplibregl.Marker | null>(null);
  const epicenterPosRef = useRef<{ lat: number; lng: number } | null>(null);
  const epicenterBlinkRef = useRef(epicenterBlink);

  const wavesRef = useRef<Map<string, WaveEntry>>(new Map());
  const isFlyingRef = useRef(false);
  const ensureTickLoopRef = useRef<() => void>(() => {});
  const popupRef = useRef<maplibregl.Popup | null>(null);
  const hoverPopupRef = useRef<maplibregl.Popup | null>(null);
  const hoverPointRef = useRef<RenderedStationPoint | null>(null);

  const displayModeRef = useRef<IntensityDisplayMode>(displayMode);
  const uiThemeRef = useRef<UiTheme>(uiTheme);
  const showPWaveRef = useRef(showPWave);
  const showSWaveRef = useRef(showSWave);
  const replayActiveRef = useRef(replayActive);
  const externalReplayActiveRefRef = useRef(externalReplayActiveRef);
  const replaySpeedRef = useRef(replaySpeed);
  const onReplayProgressRef = useRef(onReplayProgress);
  const onFrameStallRef = useRef(onFrameStall);
  const onReplayEndRef = useRef(onReplayEnd);
  const onGeoLoadedRef = useRef(onGeoLoaded);
  const onUserInteractRef = useRef(onUserInteract);
  const lastArrivalUiAtRef = useRef(0);
  const programmaticUntilRef = useRef(0);
  // 初期表示・全国表示のフレーミング中だけ保持する。回転・リサイズ時に
  // ユーザーが動かしていなければ新しい画面サイズへ再フィットするために使う。
  const framingViewRef = useRef<{
    centerLat: number;
    centerLon: number;
    zoom: number;
    capZoom: number;
    defaultCenterLat: number;
  } | null>(null);
  const lastEewOptimizeSpanKmRef = useRef<number | null>(null);
  const newlyAddedPromptCoordsRef = useRef<Array<{ lat: number; lng: number }>>([]);
  const promptTargetViewRef = useRef<{ centerLat: number; centerLng: number; zoom: number } | null>(null);

  displayModeRef.current = displayMode;
  epicenterBlinkRef.current = epicenterBlink;
  uiThemeRef.current = uiTheme;
  showPWaveRef.current = showPWave;
  showSWaveRef.current = showSWave;
  replayActiveRef.current = replayActive;
  externalReplayActiveRefRef.current = externalReplayActiveRef;
  replaySpeedRef.current = replaySpeed;
  onReplayProgressRef.current = onReplayProgress;
  onFrameStallRef.current = onFrameStall;
  onReplayEndRef.current = onReplayEnd;
  onGeoLoadedRef.current = onGeoLoaded;
  onUserInteractRef.current = onUserInteract;

  const markProgrammatic = (ms = 950) => {
    programmaticUntilRef.current = Date.now() + ms;
  };

  const coarsePointer = () =>
    typeof window !== "undefined" &&
    window.matchMedia("(pointer: coarse)").matches;

  const setSourceData = (id: string, data: GeoJSON.FeatureCollection) => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;
    const src = map.getSource(id) as maplibregl.GeoJSONSource | undefined;
    if (src) src.setData(data as any);
  };

  const stationFeatureCollection = (): GeoJSON.FeatureCollection => {
    const theme = uiThemeRef.current;
    const mode = displayModeRef.current;
    const showIcons = mode === "icons" || mode === "both";
    const isPromptActive = lastRenderModeRef.current === "prompt";
    if (!showIcons || isPromptActive) return EMPTY_FC;
    return {
      type: "FeatureCollection",
      features: stationPointsRef.current.map((pt, i) => ({
        type: "Feature",
        properties: {
          idx: i,
          scale: pt.scale,
          icon: `qm-circle-${theme}-${pt.kind === "predicted" ? "pred" : "obs"}-${pt.scale}`,
        },
        geometry: { type: "Point", coordinates: [pt.lng, pt.lat] },
      })),
    };
  };

  const syncStationSource = () => setSourceData("qm-stations", stationFeatureCollection());

  const syncPromptSource = () => {
    const map = mapRef.current;
    const mode = displayModeRef.current;
    const isPromptActive = lastRenderModeRef.current === "prompt";
    const showIcons =
      isPromptActive && (mode === "icons" || mode === "both") && areaMarkersVisibleFlagRef.current;
    if (!map || !showIcons) {
      visiblePromptKeysRef.current = new Set();
      setSourceData("qm-prompt", EMPTY_FC);
      closeHoverIfHidden();
      return;
    }
    const candidates: Array<{ item: PromptEntry & { key: string }; x: number; y: number; scale: number }> = [];
    for (const [key, entry] of promptMarkerMapRef.current.entries()) {
      const p = map.project([entry.lng, entry.lat]);
      candidates.push({ item: { ...entry, key }, x: p.x, y: p.y, scale: entry.scale });
    }
    const { visible } = cullOverlappingScreenLabels(candidates as any, 36, 36) as any;
    const visibleKeys = new Set((visible as any[]).map((v: any) => v.key));
    visiblePromptKeysRef.current = visibleKeys;
    const theme = uiThemeRef.current;
    setSourceData("qm-prompt", {
      type: "FeatureCollection",
      features: Array.from(promptMarkerMapRef.current.entries())
        .filter(([key]) => visibleKeys.has(key))
        .sort((a, b) => a[1].scale - b[1].scale)
        .map(([key, entry]) => ({
          type: "Feature",
          properties: {
            key,
            scale: entry.scale,
            icon: `qm-square-${theme}-${entry.scale}`,
          },
          geometry: { type: "Point", coordinates: [entry.lng, entry.lat] },
        })),
    });
  };

  const updatePrefFillStyles = () => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;
    const mode = displayModeRef.current;
    const summaries = prefSummariesRef.current;
    if (mode === "icons" || !featuresRef.current.length || summaries.size === 0) {
      activePrefCodesRef.current.clear();
      if (map.getLayer("qm-pref-fill")) map.setFilter("qm-pref-fill", ["==", ["get", "__code"], "__none__"] as any);
      if (map.getLayer("qm-pref-line")) map.setFilter("qm-pref-line", ["==", ["get", "__code"], "__none__"] as any);
      return;
    }
    const fillOpacity = mode === "prefecture" ? 0.8 : 0.44;
    const borderWeight = mode === "prefecture" ? 1.1 : 1.2;
    const codes: string[] = [];
    const matchExpr: any[] = ["match", ["get", "__code"]];
    for (const [code, summary] of summaries.entries()) {
      codes.push(code);
      matchExpr.push(code, scaleColors[summary.maxScale] || "#526dce");
    }
    matchExpr.push("#526dce");
    activePrefCodesRef.current = new Set(codes);
    const filter: any = ["in", ["get", "__code"], ["literal", codes]];
    if (map.getLayer("qm-pref-fill")) {
      map.setFilter("qm-pref-fill", filter);
      map.setPaintProperty("qm-pref-fill", "fill-color", matchExpr as any);
      map.setPaintProperty("qm-pref-fill", "fill-opacity", fillOpacity);
    }
    if (map.getLayer("qm-pref-line")) {
      map.setFilter("qm-pref-line", filter);
      map.setPaintProperty(
        "qm-pref-line",
        "line-color",
        resolveMapLayerThemeStyles(uiThemeRef.current, landCancelledRef.current).prefBorderColor
      );
      map.setPaintProperty("qm-pref-line", "line-width", borderWeight);
    }
  };

  const applyDisplayModeVisibility = () => {
    syncStationSource();
    syncPromptSource();
    updatePrefFillStyles();
    closeHoverIfHidden();
  };

  const closePopup = () => {
    popupRef.current?.remove();
    popupRef.current = null;
  };
  const closeHover = () => {
    hoverPopupRef.current?.remove();
    hoverPopupRef.current = null;
    hoverPointRef.current = null;
  };

  // 表示中のアイコンだけが当たり判定・ホバーの対象。
  const isPointVisible = (pt: RenderedStationPoint): boolean => {
    const mode = displayModeRef.current;
    if (mode !== "icons" && mode !== "both") return false;
    if (lastRenderModeRef.current === "prompt") {
      if (!areaMarkersVisibleFlagRef.current) return false;
      for (const [key, entry] of promptMarkerMapRef.current.entries()) {
        if (entry.point === pt) return visiblePromptKeysRef.current.has(key);
      }
      return false;
    }
    return stationPointsRef.current.includes(pt);
  };

  const closeHoverIfHidden = () => {
    const hp = hoverPointRef.current;
    if (hp && !isPointVisible(hp)) closeHover();
  };

  const openPopup = (content: HTMLElement, lngLat: [number, number]) => {
    const map = mapRef.current;
    if (!map) return;
    closePopup();
    closeHover();
    popupRef.current = new maplibregl.Popup({ closeButton: true, closeOnClick: true, maxWidth: "260px" })
      .setLngLat(lngLat)
      .setDOMContent(content)
      .addTo(map);
  };

  const drawWaves = () => {
    const features: GeoJSON.Feature[] = [];
    const showP = showPWaveRef.current;
    const showS = showSWaveRef.current;
    for (const w of wavesRef.current.values()) {
      if (showP && w.pActive) {
        const f = wavePolygonFeature(w, w.pRadiusKm || 0, "P", Boolean(w.pExtrapolated));
        if (f) features.push(f);
      }
      if (showS && w.sActive) {
        const f = wavePolygonFeature(w, w.sRadiusKm || 0, "S", Boolean(w.sExtrapolated));
        if (f) features.push(f);
      }
    }
    setSourceData("qm-waves", { type: "FeatureCollection", features });
    const el = containerRef.current;
    if (el) {
      let maxP = 0;
      let maxS = 0;
      for (const w of wavesRef.current.values()) {
        if (showP && w.pActive) maxP = Math.max(maxP, w.pRadiusKm || 0);
        if (showS && w.sActive) maxS = Math.max(maxS, w.sRadiusKm || 0);
      }
      el.dataset.activeWaves = String(wavesRef.current.size);
      el.dataset.pKm = maxP.toFixed(1);
      el.dataset.sKm = maxS.toFixed(1);
    }
  };

  const clearPromptMarkersOnly = () => {
    promptMarkerMapRef.current.clear();
    newlyAddedPromptCoordsRef.current = [];
    promptTargetViewRef.current = null;
    setSourceData("qm-prompt", EMPTY_FC);
  };

  const clearIntensityInternal = (skipDisplayRefresh = false, preservePopup = false) => {
    if (!preservePopup) closePopup();
    closeHover();
    clearPromptMarkersOnly();
    stationPointsRef.current = [];
    syncStationSource();
    lastRenderedPointsRef.current = [];
    lastRenderModeRef.current = null;
    if (prefSummariesRef.current.size > 0) prefSummariesRef.current = new Map();
    if (!skipDisplayRefresh) updatePrefFillStyles();
  };

  const clearIntensity = () => clearIntensityInternal(false);

  const clearWaves = (onlyReplay = false) => {
    if (!onlyReplay) wavesRef.current.clear();
    else {
      for (const [key, w] of wavesRef.current.entries()) {
        if (w.replay) wavesRef.current.delete(key);
      }
    }
    drawWaves();
  };

  const removeWave = (key: string) => {
    if (!wavesRef.current.delete(key)) return;
    drawWaves();
  };

  const cancelAnimations = () => {
    isFlyingRef.current = false;
    promptTargetViewRef.current = null;
    mapRef.current?.stop();
  };

  const easeToLeaflet = (lat: number, lon: number, zoom: number, durationMs: number) => {
    const map = mapRef.current;
    if (!map) return;
    framingViewRef.current = null;
    map.easeTo({
      center: [lon, lat],
      zoom: mlZoom(zoom),
      duration: Math.min(durationMs, FLY_DURATION_MS),
      essential: true,
    });
  };

  const fitBoundsLeaflet = (
    bounds: { south: number; west: number; north: number; east: number },
    pad: { topLeft: [number, number]; bottomRight: [number, number] },
    maxZoomLeaflet: number,
    durationMs: number
  ) => {
    const map = mapRef.current;
    if (!map) return;
    framingViewRef.current = null;
    map.fitBounds(
      [
        [bounds.west, bounds.south],
        [bounds.east, bounds.north],
      ],
      {
        padding: paddingOf(pad),
        maxZoom: mlZoom(maxZoomLeaflet),
        duration: Math.min(durationMs, FLY_DURATION_MS),
        essential: true,
      }
    );
  };

  useImperativeHandle(ref, () => ({
    flyTo(lat, lon, zoom = 6.0, duration = 1.0) {
      const map = mapRef.current;
      if (!map || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
      const cur = map.getCenter();
      if (Math.abs(cur.lat - lat) < 0.001 && Math.abs(cur.lng - lon) < 0.001 && Math.abs(leafletZoomOf(map) - zoom) < 0.01) return;
      cancelAnimations();
      isFlyingRef.current = true;
      markProgrammatic(Math.round(duration * 1000) + 200);
      easeToLeaflet(lat, lon, zoom, duration * 1000);
    },
    setView(lat, lon, zoom, animate = true) {
      const map = mapRef.current;
      if (!map || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
      cancelAnimations();
      framingViewRef.current = null;
      markProgrammatic(animate ? 350 : 150);
      if (animate) map.easeTo({ center: [lon, lat], zoom: mlZoom(zoom), duration: 250, essential: true });
      else map.jumpTo({ center: [lon, lat], zoom: mlZoom(zoom) });
    },
    fitJapan() {
      const map = mapRef.current;
      onUserInteractRef.current?.();
      if (!map) return;
      cancelAnimations();
      const el = map.getContainer();
      const framing = japanFraming(el.clientWidth, el.clientHeight, 5.1, 36.5, {
        coarsePointer: coarsePointer(),
      });
      framingViewRef.current = {
        centerLat: framing.centerLat,
        centerLon: framing.centerLon,
        zoom: framing.zoom,
        capZoom: 5.1,
        defaultCenterLat: 36.5,
      };
      markProgrammatic(350);
      map.easeTo({ center: [framing.centerLon, framing.centerLat], zoom: mlZoom(framing.zoom), duration: 250, essential: true });
    },
    zoomIn() {
      const map = mapRef.current;
      onUserInteractRef.current?.();
      if (!map) return;
      cancelAnimations();
      framingViewRef.current = null;
      markProgrammatic(350);
      map.zoomTo(Math.min(mlZoom(MAX_MAP_ZOOM), map.getZoom() + 0.5), { duration: 250 });
    },
    zoomOut() {
      const map = mapRef.current;
      onUserInteractRef.current?.();
      if (!map) return;
      cancelAnimations();
      framingViewRef.current = null;
      markProgrammatic(350);
      map.zoomTo(Math.max(mlZoom(MIN_MAP_ZOOM), map.getZoom() - 0.5), { duration: 250 });
    },
    fitBoundsToPlots(fallbackHypo = null) {
      const map = mapRef.current;
      if (!map) return;
      const coords: Array<{ lat: number; lng: number }> = [];
      const mode = displayModeRef.current;
      const includeIcons = mode === "icons" || mode === "both";
      const includeFills = mode === "prefecture" || mode === "both";
      const hasActiveFills = mode !== "icons" && activePrefCodesRef.current.size > 0;
      if (includeIcons || !hasActiveFills) {
        for (const pt of lastRenderedPointsRef.current) {
          if (Math.abs(pt.lat) <= 90 && Math.abs(pt.lng) <= 180) coords.push({ lat: pt.lat, lng: pt.lng });
        }
        for (const entry of promptMarkerMapRef.current.values()) coords.push({ lat: entry.lat, lng: entry.lng });
      }
      let south = Infinity, west = Infinity, north = -Infinity, east = -Infinity;
      const extend = (lat: number, lng: number) => {
        south = Math.min(south, lat); north = Math.max(north, lat);
        west = Math.min(west, lng); east = Math.max(east, lng);
      };
      for (const c of coords) extend(c.lat, c.lng);
      if (includeFills && hasActiveFills) {
        for (const feat of featuresRef.current) {
          const code = featCode(feat);
          if (!code || !activePrefCodesRef.current.has(code)) continue;
          const geom: any = feat.geometry;
          const polys = geom?.type === "Polygon" ? [geom.coordinates] : geom?.type === "MultiPolygon" ? geom.coordinates : [];
          for (const poly of polys) for (const ring of poly) for (const pt of ring) extend(pt[1], pt[0]);
        }
      }
      if (Number.isFinite(south)) {
        const spanLat = Math.abs(north - south);
        const spanLng = Math.abs(east - west);
        if (spanLat < 0.08 && spanLng < 0.08 && coords.length <= 1) {
          cancelAnimations();
          isFlyingRef.current = true;
          markProgrammatic(1200);
          easeToLeaflet((south + north) / 2, (west + east) / 2, 6.8, 1000);
          return;
        }
        cancelAnimations();
        isFlyingRef.current = true;
        markProgrammatic(1200);
        fitBoundsLeaflet({ south, west, north, east }, getResponsivePadding(map), 8.2, 1000);
        return;
      }
      const ep = epicenterPosRef.current;
      const fLat = n(fallbackHypo?.latitude);
      const fLon = n(fallbackHypo?.longitude);
      const targetLat = ep?.lat ?? fLat;
      const targetLon = ep?.lng ?? fLon;
      if (targetLat !== null && targetLat !== undefined && targetLon !== null && targetLon !== undefined &&
          Math.abs(targetLat) <= 90 && Math.abs(targetLon) <= 180) {
        cancelAnimations();
        isFlyingRef.current = true;
        markProgrammatic(1200);
        easeToLeaflet(targetLat, targetLon, 6.5, 1000);
      }
    },
    fitOrExpandPromptView(options) {
      const map = mapRef.current;
      if (!map) return;
      const el = map.getContainer();
      const sz = { x: el.clientWidth, y: el.clientHeight };
      if (sz.x < 10 || sz.y < 10) return;
      const allCoords: Array<{ lat: number; lng: number }> = [];
      for (const entry of promptMarkerMapRef.current.values()) {
        if (Number.isFinite(entry.lat) && Number.isFinite(entry.lng)) allCoords.push({ lat: entry.lat, lng: entry.lng });
      }
      if (allCoords.length === 0) {
        for (const pt of lastRenderedPointsRef.current) allCoords.push({ lat: pt.lat, lng: pt.lng });
      }
      if (allCoords.length === 0) return;
      const isFollowup = Boolean(options?.isFollowup);
      const rawPad = getResponsivePadding(map);
      const addedCoords = newlyAddedPromptCoordsRef.current;
      const tv = isFlyingRef.current ? promptTargetViewRef.current : null;
      const addedScreenPoints: Array<{ x: number; y: number }> = [];
      if (isFollowup && addedCoords.length > 0) {
        if (tv) {
          // 目標ビュー基準の画面座標をメルカトル換算で近似する
          const scale = 256 * Math.pow(2, tv.zoom);
          const proj = (lat: number, lng: number) => {
            const s = Math.sin((lat * Math.PI) / 180);
            return {
              x: scale * (0.5 + lng / 360),
              y: scale * (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)),
            };
          };
          const c = proj(tv.centerLat, tv.centerLng);
          for (const co of addedCoords) {
            const p = proj(co.lat, co.lng);
            addedScreenPoints.push({ x: p.x - c.x + sz.x / 2, y: p.y - c.y + sz.y / 2 });
          }
        } else {
          for (const co of addedCoords) {
            const p = map.project([co.lng, co.lat]);
            addedScreenPoints.push({ x: p.x, y: p.y });
          }
        }
      }
      const curGeoBoundsObj = !tv && isFollowup
        ? (() => {
            const b = map.getBounds();
            return { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() };
          })()
        : null;
      const evalRes = evaluatePromptViewportFollowup({
        allCoords,
        addedCoords,
        isFollowup,
        viewportSize: sz,
        responsivePadding: rawPad,
        addedScreenPoints,
        currentGeoBounds: curGeoBoundsObj,
      });
      if (!evalRes.shouldMove || !evalRes.bounds) return;
      const cur = map.getCenter();
      const centerLat = (evalRes.bounds.south + evalRes.bounds.north) / 2;
      const centerLng = (evalRes.bounds.west + evalRes.bounds.east) / 2;
      if (!isFlyingRef.current && Math.abs(cur.lat - centerLat) < 0.002 && Math.abs(cur.lng - centerLng) < 0.002) {
        // 中心がほぼ同じでもズーム差があり得るため fitBounds 自体は実行する
      }
      cancelAnimations();
      promptTargetViewRef.current = { centerLat, centerLng, zoom: evalRes.maxZoom };
      isFlyingRef.current = true;
      markProgrammatic(1100);
      fitBoundsLeaflet(evalRes.bounds, evalRes.fitPadding, evalRes.maxZoom, 750);
    },
    centerOnEpicenter(lat, lon, waveRadiusKm = null) {
      const map = mapRef.current;
      if (!map) return false;
      if (lat === null || lon === null || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
      let activeWaveKm = waveRadiusKm;
      if (activeWaveKm === null) {
        let maxR = 0;
        for (const w of wavesRef.current.values()) maxR = Math.max(maxR, w.pRadiusKm || 0, w.sRadiusKm || 0);
        if (maxR > 0) activeWaveKm = maxR;
      }
      const degPerKmLat = 1 / 111.32;
      const cosLat = Math.max(0.25, Math.cos((lat * Math.PI) / 180));
      const degPerKmLon = degPerKmLat / cosLat;
      const waveR = Math.min(280, Math.max(55, activeWaveKm ?? 80));
      let south = lat - waveR * degPerKmLat;
      let north = lat + waveR * degPerKmLat;
      let west = lon - waveR * degPerKmLon;
      let east = lon + waveR * degPerKmLon;
      for (const pt of lastRenderedPointsRef.current) {
        if (pt.scale >= 30 && distanceKm({ lat, lng: lon }, { lat: pt.lat, lng: pt.lng }) <= 320) {
          south = Math.min(south, pt.lat); north = Math.max(north, pt.lat);
          west = Math.min(west, pt.lng); east = Math.max(east, pt.lng);
        }
      }
      cancelAnimations();
      markProgrammatic(400);
      fitBoundsLeaflet({ south, west, north, east }, getResponsivePadding(map), 7.2, 200);
      return true;
    },
    optimizeEewView({ lat, lon, isInitial, waveRadiusKm }) {
      const map = mapRef.current;
      if (!map || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
      let activeWaveKm = waveRadiusKm ?? null;
      if (activeWaveKm === null) {
        let maxR = 0;
        for (const w of wavesRef.current.values()) maxR = Math.max(maxR, w.pRadiusKm || 0, w.sRadiusKm || 0);
        if (maxR > 0) activeWaveKm = maxR;
      }
      const degPerKmLat = 1 / 111.32;
      const cosLat = Math.max(0.25, Math.cos((lat * Math.PI) / 180));
      const degPerKmLon = degPerKmLat / cosLat;
      const cappedWaveKm = Math.min(360, Math.max(75, activeWaveKm ?? 95));
      let south = lat - cappedWaveKm * degPerKmLat;
      let north = lat + cappedWaveKm * degPerKmLat;
      let west = lon - cappedWaveKm * degPerKmLon;
      let east = lon + cappedWaveKm * degPerKmLon;
      let maxPointKm = cappedWaveKm;
      for (const pt of lastRenderedPointsRef.current) {
        if (pt.scale >= 20) {
          const d = distanceKm({ lat, lng: lon }, { lat: pt.lat, lng: pt.lng });
          if (d <= 550) {
            south = Math.min(south, pt.lat); north = Math.max(north, pt.lat);
            west = Math.min(west, pt.lng); east = Math.max(east, pt.lng);
            if (d > maxPointKm) maxPointKm = d;
          }
        }
      }
      const doFit = () => {
        cancelAnimations();
        markProgrammatic(400);
        fitBoundsLeaflet({ south, west, north, east }, getResponsivePadding(map), 6.8, 200);
      };
      if (isInitial || lastEewOptimizeSpanKmRef.current === null) {
        lastEewOptimizeSpanKmRef.current = maxPointKm;
        doFit();
        return;
      }
      const curBounds = map.getBounds();
      const inner = {
        south: curBounds.getSouth() + (curBounds.getNorth() - curBounds.getSouth()) * 0.08,
        north: curBounds.getNorth() - (curBounds.getNorth() - curBounds.getSouth()) * 0.08,
        west: curBounds.getWest() + (curBounds.getEast() - curBounds.getWest()) * 0.08,
        east: curBounds.getEast() - (curBounds.getEast() - curBounds.getWest()) * 0.08,
      };
      const centerDistKm = distanceKm(
        { lat: map.getCenter().lat, lng: map.getCenter().lng },
        { lat, lng: lon }
      );
      const prevSpanKm = lastEewOptimizeSpanKmRef.current;
      const expandedOutside = south < inner.south || north > inner.north || west < inner.west || east > inner.east;
      const significantlyShrunk = maxPointKm < prevSpanKm * 0.55 && prevSpanKm - maxPointKm > 90;
      const epicenterMovedFar =
        centerDistKm > 45 && (lat < inner.south || lat > inner.north || lon < inner.west || lon > inner.east);
      if (expandedOutside || significantlyShrunk || epicenterMovedFar) {
        lastEewOptimizeSpanKmRef.current = maxPointKm;
        doFit();
      }
    },
    renderPromptMarkers(points, hypo, registry, showAreaMarkers, options) {
      const incremental = Boolean(options?.incremental) && lastRenderModeRef.current === "prompt";
      if (!incremental) clearIntensityInternal(true, Boolean(options?.preservePopup));
      else {
        stationPointsRef.current = [];
        syncStationSource();
      }
      areaMarkersVisibleFlagRef.current = showAreaMarkers;
      lastSourceKindRef.current = "observed";
      lastRenderModeRef.current = "prompt";
      if (!mapRef.current) return 0;
      const rawRows = (Array.isArray(points) ? points : [])
        .filter((p) => p && typeof p === "object")
        .map((p) => ({
          addr: String(p.addr || p.name || p.region || p.pref || ""),
          scale: scaleValue(p.scale ?? p.scaleTo ?? p.maxScale),
          source: p,
        }))
        .filter((p) => p.addr && p.scale !== null && p.scale >= 10);
      const dedupedRows = new Map<string, { key: string; addr: string; scale: number; source: QuakePoint }>();
      for (const r of rawRows) {
        const key = subdivisionAreaIdentityKey({
          areaCode: r.source.areaCode ?? (r.source as any).code,
          pref: r.source.pref,
          area: r.source.area,
          name: r.source.name,
          addr: r.addr,
          region: r.source.region,
        });
        if (!key) continue;
        const prevRow = dedupedRows.get(key);
        if (!prevRow || r.scale! > prevRow.scale) {
          dedupedRows.set(key, { key, addr: r.addr, scale: r.scale!, source: r.source });
        }
      }
      const orderedRows = Array.from(dedupedRows.values()).sort((a, b) => a.scale - b.scale);
      const markerMap = promptMarkerMapRef.current;
      const addedCoords: Array<{ lat: number; lng: number }> = [];
      let idx = 0;
      for (const row of orderedRows) {
        idx++;
        const existing = markerMap.get(row.key);
        if (incremental && existing) {
          if (row.scale !== existing.scale) {
            existing.scale = row.scale;
            existing.point = { ...existing.point, scale: row.scale };
          }
          continue;
        }
        const pos = resolvePointPosition(
          { ...row.source, isArea: true },
          idx,
          registry,
          featuresRef.current,
          prefBoundsCacheRef.current,
          prefPointCacheRef.current,
          featureLayersRef.current
        );
        const areaFallback = !pos
          ? resolveJmaAreaCentroid(row.source.areaCode ?? (row.source as any).code, row.source.area || row.addr, row.source.pref)
          : null;
        const lat = pos?.lat ?? areaFallback?.lat ?? n(hypo?.latitude);
        const lon = pos?.lon ?? areaFallback?.lon ?? n(hypo?.longitude);
        const precision = pos?.precision ?? (areaFallback ? "area" : undefined);
        const meta = resolvePointLocationMeta(
          { ...row.source, areaCode: row.source.areaCode || areaFallback?.code, addr: row.addr, isArea: true },
          registry,
          featuresRef.current,
          lat !== null && lon !== null ? { lat, lng: lon, precision } : undefined
        );
        const renderedPt: RenderedStationPoint = {
          lat: lat ?? 36.2,
          lng: lon ?? 137.5,
          scale: row.scale,
          addr: row.addr,
          pref: meta.pref || undefined,
          city: meta.city || undefined,
          areaCode: meta.areaCode || undefined,
          areaName: meta.areaName || undefined,
          kind: "observed",
        };
        if (lat !== null && lon !== null) {
          markerMap.set(row.key, { scale: row.scale, lat, lng: lon, point: renderedPt });
          addedCoords.push({ lat, lng: lon });
        }
      }
      if (incremental) {
        for (const key of Array.from(markerMap.keys())) {
          if (!dedupedRows.has(key)) markerMap.delete(key);
        }
      }
      newlyAddedPromptCoordsRef.current = addedCoords;
      const collectedPoints = Array.from(markerMap.values()).map((e) => e.point);
      lastRenderedPointsRef.current = collectedPoints;
      prefSummariesRef.current = aggregateRegionIntensities(collectedPoints, "observed");
      updatePrefFillStyles();
      syncPromptSource();
      return markerMap.size;
    },
    renderStationPoints(points, registry, options) {
      const incremental = Boolean(options?.incremental) && lastRenderModeRef.current === "detail";
      if (!incremental) clearIntensityInternal(true, Boolean(options?.preservePopup));
      else clearPromptMarkersOnly();
      lastSourceKindRef.current = "observed";
      lastRenderModeRef.current = "detail";
      const valid: RenderedStationPoint[] = [];
      let exact = 0;
      (Array.isArray(points) ? points : []).forEach((p, i) => {
        if (!p || typeof p !== "object") return;
        const sc = scaleValue(p.scale);
        if (sc === null || sc < 10) return;
        const pos = resolvePointPosition(
          p, i, registry, featuresRef.current,
          prefBoundsCacheRef.current, prefPointCacheRef.current, featureLayersRef.current
        );
        if (!pos) return;
        if (pos.precision === "exact") exact++;
        const meta = resolvePointLocationMeta(p, registry, featuresRef.current, {
          lat: pos.lat, lng: pos.lon, precision: pos.precision,
        });
        valid.push({
          lat: pos.lat, lng: pos.lon, scale: sc,
          addr: p.addr || p.pref || "観測点",
          pref: meta.pref || undefined,
          city: meta.city || undefined,
          areaCode: meta.areaCode || undefined,
          areaName: meta.areaName || undefined,
          kind: "observed",
        });
      });
      const finalStations = mergeRenderedStationPoints(lastRenderedPointsRef.current, valid, incremental);
      finalStations.sort((a, b) => a.scale - b.scale);
      lastRenderedPointsRef.current = finalStations;
      stationPointsRef.current = finalStations;
      prefSummariesRef.current = aggregateRegionIntensities(finalStations, "observed");
      updatePrefFillStyles();
      syncStationSource();
      return { total: finalStations.length, exact };
    },
    renderEewZones(zones, hypocenter, fallbackScale, expandAllAreas, registry, options) {
      void hypocenter; void fallbackScale; void expandAllAreas;
      // 配布版: 公式予想区域のみ。グリッド展開（自前推定）は PUBLIC_FEATURES で無効。
      clearIntensityInternal(true, Boolean(options?.preservePopup));
      clearPromptMarkersOnly();
      lastSourceKindRef.current = "predicted";
      lastRenderModeRef.current = "eew";
      const safeZones = Array.isArray(zones) ? zones : [];
      const rawCount = safeZones.length;
      let coordSuccess = 0;
      let coordFail = 0;
      let validCoordCount = 0;
      let officialBeforeDedupeCount = 0;
      const officialByAreaKey = new Map<string, RenderedStationPoint>();
      safeZones.forEach((z, idx) => {
        if (!z || typeof z !== "object") return;
        const name = z?.name || z?.area || z?.region || z?.pref || "";
        const explicitZoneCode = String(z?.areaCode || z?.code || "").trim();
        const sc = concreteScaleValue(
          z?.scaleTo === 99 || z?.scaleTo === "over" || z?.scaleTo === "程度以上"
            ? z?.scaleFrom
            : z?.scaleTo ?? z?.scaleFrom ?? z?.maxScale ?? z?.scale
        );
        if (sc === null) return;
        const pos = resolvePointPosition(
          {
            addr: name, pref: z.pref,
            areaCode: explicitZoneCode || undefined,
            latitude: z.latitude ?? z.lat,
            longitude: z.longitude ?? z.lon ?? z.lng,
            isArea: true,
          },
          idx, registry, featuresRef.current,
          prefBoundsCacheRef.current, prefPointCacheRef.current, featureLayersRef.current
        );
        if (!pos) { coordFail++; return; }
        coordSuccess++;
        if (Math.abs(pos.lat) <= 90 && Math.abs(pos.lon) <= 180) validCoordCount++;
        const meta = resolvePointLocationMeta(
          { addr: name, area: name, pref: z.pref, areaCode: explicitZoneCode || undefined, isArea: true },
          registry, featuresRef.current,
          { lat: pos.lat, lng: pos.lon, precision: pos.precision }
        );
        const areaKey =
          subdivisionAreaIdentityKey({
            areaCode: explicitZoneCode || meta.areaCode,
            pref: meta.pref || z.pref,
            area: z.area, name, region: z.region,
          }) || `AREA_IDX:${idx}`;
        officialBeforeDedupeCount++;
        const prev = officialByAreaKey.get(areaKey);
        if (!prev || sc > prev.scale) {
          officialByAreaKey.set(areaKey, {
            lat: pos.lat, lng: pos.lon, scale: sc,
            addr: name + (options?.training ? "（訓練シミュレーション）" : "（公式予想区域）"),
            pref: meta.pref || undefined,
            city: meta.city || undefined,
            areaCode: meta.areaCode || undefined,
            areaName: meta.areaName || undefined,
            kind: "predicted",
          });
        }
      });
      const eewPoints = Array.from(officialByAreaKey.values());
      eewPoints.sort((a, b) => a.scale - b.scale);
      lastRenderedPointsRef.current = eewPoints;
      stationPointsRef.current = eewPoints;
      prefSummariesRef.current = aggregateRegionIntensities(eewPoints, "predicted");
      updatePrefFillStyles();
      syncStationSource();
      return eewPoints.length;
    },
    setEpicenter(lat, lon, _name = "震源地") {
      const map = mapRef.current;
      if (!map) return;
      const valid = lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
      if (!valid) {
        epicenterPosRef.current = null;
        const el = epicenterMarkerRef.current?.getElement();
        if (el) el.style.display = "none";
        return;
      }
      epicenterPosRef.current = { lat: lat as number, lng: lon as number };
      if (!epicenterMarkerRef.current) {
        const el = document.createElement("div");
        el.className = epicenterBlinkRef.current ? "epicenter-icon" : "epicenter-icon is-static";
        el.innerHTML = "<span>×</span>";
        epicenterMarkerRef.current = new maplibregl.Marker({ element: el, anchor: "center" })
          .setLngLat([lon as number, lat as number])
          .addTo(map);
        return;
      }
      const marker = epicenterMarkerRef.current;
      marker.setLngLat([lon as number, lat as number]);
      const el = marker.getElement();
      el.style.display = "";
      el.classList.toggle("is-static", !epicenterBlinkRef.current);
    },
    clearIntensity,
    clearEventMarkers(keepWaves = false, onlyReplayWaves = false, keepEpicenter = false) {
      if (!keepEpicenter) {
        closePopup();
        epicenterPosRef.current = null;
        const el = epicenterMarkerRef.current?.getElement();
        if (el) el.style.display = "none";
      }
      lastEewOptimizeSpanKmRef.current = null;
      if (!keepWaves) clearWaves(onlyReplayWaves);
    },
    addWave(key, lat, lon, depth, originTimeRaw, replay, initialElapsed = 0) {
      if (!mapRef.current || !key || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
      const safeDepth = Math.max(0, Math.min(700, Number.isFinite(depth) ? depth : 10));
      const nowSynced = syncedNowMs();
      const origin = replay ? Date.now() - initialElapsed * 1000 : parseJstTimeMs(originTimeRaw);
      if (!Number.isFinite(origin)) return;
      const sec = replay ? Math.max(0, initialElapsed) : Math.max(0, (nowSynced - origin) / 1000);
      const pf = travelWaveFront(safeDepth, sec, "P");
      const sf = travelWaveFront(safeDepth, sec, "S");
      const existing = wavesRef.current.get(key);
      if (existing) {
        existing.lat = lat; existing.lon = lon; existing.depth = safeDepth; existing.replay = replay;
        if (!replay) existing.origin = origin;
        if (replay) {
          existing.pActive = pf !== null; existing.sActive = sf !== null;
          existing.pRadiusKm = pf ? pf.radiusKm : 0;
          existing.sRadiusKm = sf ? sf.radiusKm : 0;
          existing.pExtrapolated = pf?.extrapolated ?? false;
          existing.sExtrapolated = sf?.extrapolated ?? false;
          drawWaves();
        }
        ensureTickLoopRef.current();
        return;
      }
      wavesRef.current.set(key, {
        lat, lon, depth: safeDepth, origin, replay,
        pActive: pf !== null, sActive: sf !== null,
        pRadiusKm: pf ? pf.radiusKm : 0,
        sRadiusKm: sf ? sf.radiusKm : 0,
        pExtrapolated: pf?.extrapolated ?? false,
        sExtrapolated: sf?.extrapolated ?? false,
      });
      drawWaves();
      ensureTickLoopRef.current();
    },
    removeWave,
    clearWaves,
    setLandCancelled(cancelled) {
      landCancelledRef.current = cancelled;
      applyLandStyles();
    },
    setAreaMarkersVisible(visible) {
      areaMarkersVisibleFlagRef.current = visible;
      applyDisplayModeVisibility();
    },
    syncUserMarker(_userLoc) {
      // 配布版: 住所/現在地マーカーは無効（地点指定予測を配布しない）
    },
    getFeatures() {
      return featuresRef.current;
    },
    getEewGrid() {
      // 配布版: グリッド展開は無効のため空を返す
      return [];
    },
  }));

  const applyLandStyles = () => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;
    const styles = resolveMapLayerThemeStyles(uiThemeRef.current, landCancelledRef.current);
    const set = (layer: string, prop: string, value: any) => {
      if (map.getLayer(layer)) map.setPaintProperty(layer, prop as any, value);
    };
    set("qm-ne-fill", "fill-color", styles.naturalEarthStyle.fillColor);
    set("qm-ne-fill", "fill-opacity", styles.naturalEarthStyle.fillOpacity);
    set("qm-ne-line", "line-color", styles.naturalEarthStyle.color);
    set("qm-ne-line", "line-opacity", styles.naturalEarthStyle.opacity);
    set("qm-ne-line", "line-width", styles.naturalEarthStyle.weight);
    set("qm-jma-fill", "fill-color", styles.areaStyle.fillColor);
    set("qm-jma-fill", "fill-opacity", styles.areaStyle.fillOpacity);
    set("qm-jma-line", "line-color", styles.areaStyle.color);
    set("qm-jma-line", "line-opacity", styles.areaStyle.opacity);
    set("qm-jma-line", "line-width", styles.areaStyle.weight);
    const waveP = getWaveCircleEdgeStyle("P", uiThemeRef.current);
    const waveS = getWaveCircleEdgeStyle("S", uiThemeRef.current);
    set("qm-wave-fill", "fill-color", ["match", ["get", "waveType"], "S", "rgba(255,95,105,1)", "rgba(80,200,255,1)"]);
    set("qm-wave-fill", "fill-opacity", waveP.fillGradientStops ? ["match", ["get", "waveType"], "S", 0.16, 0.12] : 0);
    set("qm-wave-line-shadow", "line-color", ["match", ["get", "waveType"], "S", waveS.shadowStrokeStyle || "rgba(0,0,0,0)", waveP.shadowStrokeStyle || "rgba(0,0,0,0)"]);
    set("qm-wave-line-shadow", "line-width", ["match", ["get", "waveType"], "S", waveS.shadowLineWidth, waveP.shadowLineWidth]);
    set("qm-wave-line", "line-color", ["match", ["get", "waveType"], "S", waveS.strokeStyle, waveP.strokeStyle]);
    set("qm-wave-line", "line-width", ["match", ["get", "waveType"], "S", waveS.lineWidth, waveP.lineWidth]);
  };

  const registerIcons = () => {
    const map = mapRef.current;
    if (!map) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const theme of ["blue", "slate", "dark"] as UiTheme[]) {
      for (const kind of ["obs", "pred"] as const) {
        for (const scale of SCALES) {
          const id = `qm-circle-${theme}-${kind}-${scale}`;
          if (map.hasImage(id)) continue;
          const { sp } = getIntensitySprite(scale, 8.8, dpr, theme, kind === "pred" ? "predicted" : "observed");
          const ctx = sp.getContext("2d")!;
          const img = ctx.getImageData(0, 0, sp.width, sp.height);
          map.addImage(id, { width: sp.width, height: sp.height, data: new Uint8Array(img.data.buffer) }, { pixelRatio: dpr });
        }
      }
      for (const scale of SCALES) {
        const id = `qm-square-${theme}-${scale}`;
        if (map.hasImage(id)) continue;
        const { sp } = getPromptSquareImage(scale, theme, dpr);
        const ctx = sp.getContext("2d")!;
        const img = ctx.getImageData(0, 0, sp.width, sp.height);
        map.addImage(id, { width: sp.width, height: sp.height, data: new Uint8Array(img.data.buffer) }, { pixelRatio: dpr });
      }
    }
  };

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    ensureWorker();
    const framing = japanFraming(
      containerRef.current.clientWidth,
      containerRef.current.clientHeight,
      5.4,
      36.2,
      { coarsePointer: coarsePointer() },
    );
    framingViewRef.current = {
      centerLat: framing.centerLat,
      centerLon: framing.centerLon,
      zoom: framing.zoom,
      capZoom: 5.4,
      defaultCenterLat: 36.2,
    };
    const styles = resolveMapLayerThemeStyles(uiThemeRef.current, false);
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
      container: containerRef.current,
      center: [framing.centerLon, framing.centerLat],
      zoom: mlZoom(framing.zoom),
      minZoom: mlZoom(MIN_MAP_ZOOM),
      maxZoom: mlZoom(MAX_MAP_ZOOM),
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      maxPitch: 0,
      fadeDuration: 0,
      renderWorldCopies: false,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 1.5),
      style: {
        version: 8,
        sources: {
          "qm-ne": { type: "geojson", data: EMPTY_FC as any, tolerance: 0 },
          "qm-jma": { type: "geojson", data: FALLBACK_POLY as any, tolerance: 0 },
          "qm-waves": { type: "geojson", data: EMPTY_FC as any, tolerance: 0 },
          "qm-stations": { type: "geojson", data: EMPTY_FC as any, tolerance: 0 },
          "qm-prompt": { type: "geojson", data: EMPTY_FC as any, tolerance: 0 },
        },
        layers: [
          { id: "qm-ne-fill", type: "fill", source: "qm-ne", paint: { "fill-color": styles.naturalEarthStyle.fillColor, "fill-opacity": styles.naturalEarthStyle.fillOpacity } },
          { id: "qm-ne-line", type: "line", source: "qm-ne", paint: { "line-color": styles.naturalEarthStyle.color, "line-opacity": styles.naturalEarthStyle.opacity, "line-width": styles.naturalEarthStyle.weight } },
          { id: "qm-jma-fill", type: "fill", source: "qm-jma", paint: { "fill-color": styles.areaStyle.fillColor, "fill-opacity": styles.areaStyle.fillOpacity } },
          { id: "qm-pref-fill", type: "fill", source: "qm-jma", filter: ["==", ["get", "__code"], "__none__"] as any, paint: { "fill-color": "#526dce", "fill-opacity": 0.44 } },
          { id: "qm-jma-line", type: "line", source: "qm-jma", paint: { "line-color": styles.areaStyle.color, "line-opacity": styles.areaStyle.opacity, "line-width": styles.areaStyle.weight } },
          { id: "qm-pref-line", type: "line", source: "qm-jma", filter: ["==", ["get", "__code"], "__none__"] as any, paint: { "line-color": styles.prefBorderColor, "line-opacity": 0.9, "line-width": 1.2 } },
          { id: "qm-wave-fill", type: "fill", source: "qm-waves", paint: { "fill-color": "rgba(80,200,255,1)", "fill-opacity": 0.12 } },
          { id: "qm-wave-line-shadow", type: "line", source: "qm-waves", paint: { "line-color": "rgba(0,0,0,0)", "line-width": 0 } },
          {
            id: "qm-wave-line", type: "line", source: "qm-waves",
            paint: {
              "line-color": ["match", ["get", "waveType"], "S", "rgba(255,115,120,0.88)", "rgba(115,220,255,0.88)"] as any,
              "line-width": ["match", ["get", "waveType"], "S", 2.0, 1.8] as any,
              "line-dasharray": ["case", ["==", ["get", "extrapolated"], 1], ["literal", [3, 2.5]], ["literal", [1, 0]]] as any,
            },
          },
          {
            id: "qm-stations", type: "symbol", source: "qm-stations",
            layout: {
              "icon-image": ["get", "icon"] as any,
              "icon-size": 1,
              "icon-allow-overlap": true,
              "icon-ignore-placement": true,
              "symbol-sort-key": ["get", "scale"] as any,
            },
          },
          {
            id: "qm-prompt", type: "symbol", source: "qm-prompt",
            layout: {
              "icon-image": ["get", "icon"] as any,
              "icon-size": 1,
              "icon-allow-overlap": true,
              "icon-ignore-placement": true,
              "symbol-sort-key": ["get", "scale"] as any,
            },
          },
        ],
      } as any,
      });
    } catch {
      // WebGL不可等で地図を初期化できない場合は、真っ白にせず理由を表示する。
      const el = containerRef.current;
      if (el) {
        el.textContent =
          "地図を表示できませんでした。WebGLが無効か、ブラウザが対応していない可能性があります。ブラウザの設定でハードウェアアクセラレーションを有効にして再読み込みしてください。";
        el.setAttribute("role", "alert");
      }
      return;
    }
    mapRef.current = map;
    map.on("error", (e: any) => {
      // 地図タイル/GeoJSON取得失敗等はコンソールに残し、画面は維持する。
      console.warn("[EarthQuake Map] map error", e?.error?.message || e);
    });
    map.scrollZoom.setWheelZoomRate(1 / 90);
    map.touchZoomRotate.disableRotation();

    const syncZoomReadout = () => {
      const z = leafletZoomOf(map);
      zoomReadoutStore.set((0.28 * Math.pow(2, 5.5 - z)).toFixed(2));
    };
    map.on("zoom", syncZoomReadout);
    syncZoomReadout();

    const triggerUserInteract = (force = false) => {
      if (!force && Date.now() < programmaticUntilRef.current) return;
      if (force && Date.now() < programmaticUntilRef.current) {
        // プログラム的移動中でもユーザー操作を優先し、移動を止める。
        programmaticUntilRef.current = 0;
        map.stop();
      }
      framingViewRef.current = null;
      isFlyingRef.current = false;
      promptTargetViewRef.current = null;
      onUserInteractRef.current?.();
    };
    map.on("dragstart", () => triggerUserInteract(true));
    map.on("zoomstart", (e: any) => {
      if (!e.originalEvent) return;
      triggerUserInteract();
    });
    const el = map.getContainer();
    const onWheel = () => triggerUserInteract(true);
    const onTouch = () => triggerUserInteract(true);
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouch, { passive: true });
    // 回転・リサイズ時、初期表示・全国表示のままなら新しい画面へ再フィットする。
    // ユーザーが地図を動かした後（framingViewRef が null）は触らない。
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const view = framingViewRef.current;
        if (!view || disposed) return;
        const cur = map.getCenter();
        if (
          Math.abs(cur.lat - view.centerLat) > 0.05 ||
          Math.abs(cur.lng - view.centerLon) > 0.05 ||
          Math.abs(leafletZoomOf(map) - view.zoom) > 0.05
        ) {
          return;
        }
        const next = japanFraming(
          el.clientWidth,
          el.clientHeight,
          view.capZoom,
          view.defaultCenterLat,
          { coarsePointer: coarsePointer() },
        );
        framingViewRef.current = {
          centerLat: next.centerLat,
          centerLon: next.centerLon,
          zoom: next.zoom,
          capZoom: view.capZoom,
          defaultCenterLat: view.defaultCenterLat,
        };
        markProgrammatic(350);
        map.easeTo({
          center: [next.centerLon, next.centerLat],
          zoom: mlZoom(next.zoom),
          duration: 250,
          essential: true,
        });
      }, 200);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    map.on("moveend", () => {
      isFlyingRef.current = false;
      syncPromptSource();
    });
    map.on("zoomend", () => syncPromptSource());

    const hitPoint = (point: { x: number; y: number }) => {
      const mode = displayModeRef.current;
      if (mode !== "icons" && mode !== "both") return null;
      const layers = ["qm-prompt", "qm-stations"].filter((l) => map.getLayer(l));
      const feats = map.queryRenderedFeatures([point.x, point.y] as any, { layers });
      for (const f of feats) {
        const props: any = f.properties || {};
        if (props.key && promptMarkerMapRef.current.has(props.key)) {
          const pt = promptMarkerMapRef.current.get(props.key)!.point;
          if (isPointVisible(pt)) return pt;
        }
        if (typeof props.idx === "number" && stationPointsRef.current[props.idx]) {
          const pt = stationPointsRef.current[props.idx];
          if (isPointVisible(pt)) return pt;
        }
      }
      // 半径12.8px以内の最近傍（アイコン中心から外れたクリックも拾う）
      let best: RenderedStationPoint | null = null;
      let bestDist = 12.8;
      const consider = (pt: RenderedStationPoint) => {
        const p = map.project([pt.lng, pt.lat]);
        const d = Math.hypot(p.x - point.x, p.y - point.y);
        if (d <= bestDist) { bestDist = d; best = pt; }
      };
      if (lastRenderModeRef.current === "prompt") {
        if (areaMarkersVisibleFlagRef.current) {
          for (const [key, e] of promptMarkerMapRef.current.entries()) {
            if (visiblePromptKeysRef.current.has(key)) consider(e.point);
          }
        }
      } else {
        for (const pt of stationPointsRef.current) consider(pt);
      }
      return best;
    };

    map.on("mousemove", (e) => {
      const pt = hitPoint(e.point);
      map.getCanvas().style.cursor = pt ? "pointer" : "";
      if (!pt) {
        if (hoverPointRef.current) closeHover();
        return;
      }
      if (hoverPointRef.current === pt && hoverPopupRef.current) {
        hoverPopupRef.current.setLngLat([pt.lng, pt.lat]);
        return;
      }
      hoverPointRef.current = pt;
      closeHover();
      hoverPointRef.current = pt;
      const content = pt.kind === "predicted"
        ? buildEewHoverTooltipElement(pt, wavesRef.current, replayElapsedRef.current)
        : buildStationPopupElement(pt);
      hoverPopupRef.current = new maplibregl.Popup({
        closeButton: false, closeOnClick: false, offset: [12, 0], anchor: "left", maxWidth: "260px",
        className: pt.kind === "predicted" ? "qm-eew-hover-tooltip" : "qm-observed-hover-tooltip",
      })
        .setLngLat([pt.lng, pt.lat])
        .setDOMContent(content)
        .addTo(map);
    });
    map.on("mouseout", () => closeHover());

    map.on("click", (e) => {
      const pt = hitPoint(e.point);
      if (pt) {
        openPopup(buildStationPopupElement(pt), [pt.lng, pt.lat]);
        return;
      }
      const prefFeats = map.queryRenderedFeatures(e.point as any, { layers: ["qm-pref-fill"] });
      if (prefFeats.length && displayModeRef.current !== "icons") {
        const code = String((prefFeats[0].properties as any)?.__code || "");
        const summary = prefSummariesRef.current.get(code);
        if (summary) {
          openPopup(buildPrefFillPopupElement(summary), [e.lngLat.lng, e.lngLat.lat]);
          return;
        }
      }
      const jmaFeats = map.queryRenderedFeatures(e.point as any, { layers: ["qm-jma-fill"] });
      if (jmaFeats.length) {
        const props: any = jmaFeats[0].properties || {};
        const code = String(props.__code || "");
        const areaMeta = code ? JMA_AREA_BY_CODE.get(code) : null;
        const span = document.createElement("span");
        span.textContent = areaMeta && code
          ? `${areaMeta.pref} ${areaMeta.name}（${code}）`
          : String(
              props.__name ||
                (e.lngLat.lat >= 43.5 && e.lngLat.lng >= 140.5
                  ? "北方領土・島嶼部"
                  : "地図境界データ読込中")
            );
        openPopup(span, [e.lngLat.lng, e.lngLat.lat]);
      }
    });

    const geoAbort = new AbortController();
    map.on("load", () => {
      mapReadyRef.current = true;
      registerIcons();
      applyLandStyles();
      syncStationSource();
      syncPromptSource();
      updatePrefFillStyles();
      drawWaves();
      Promise.allSettled([
        fetch(`${import.meta.env.BASE_URL}assets/aistudio/ne_10m_admin_0_countries_jpn.json`, { signal: geoAbort.signal }).then((r) =>
          r.ok ? r.json() : Promise.reject(new Error("natural_earth topojson fail"))
        ),
        fetch(`${import.meta.env.BASE_URL}assets/aistudio/jma_areas.topojson`, { signal: geoAbort.signal }).then((r) =>
          r.ok ? r.json() : Promise.reject(new Error("jma_areas topojson fail"))
        ),
      ]).then(([neRes, jmaRes]) => {
        if (geoAbort.signal.aborted || !mapRef.current) return;
        if (neRes.status === "fulfilled") {
          try {
            const neFeats = extractTopoFeatures(neRes.value, 0.002);
            if (neFeats.length > 0) {
              setSourceData("qm-ne", { type: "FeatureCollection", features: neFeats });
            }
          } catch { /* 周辺国は任意レイヤー */ }
        }
        if (jmaRes.status === "fulfilled") {
          try {
            const feats = extractTopoFeatures(jmaRes.value, 0.0012);
            if (feats.length > 0) {
              for (const f of feats) {
                f.properties = {
                  ...(f.properties || {}),
                  __code: featCode(f),
                  __name: featName(f),
                };
              }
              featuresRef.current = feats;
              prefBoundsCacheRef.current.clear();
              prefPointCacheRef.current.clear();
              setSourceData("qm-jma", { type: "FeatureCollection", features: feats });
              updatePrefFillStyles();
              onGeoLoadedRef.current(feats);
            }
          } catch { /* FALLBACK_POLY のまま */ }
        }
      }).catch(() => {});
    });

    let rafId = 0;
    let disposed = false;
    let tickRunning = false;
    let replayEndNotified = false;
    const tick = (frameTime: number) => {
      rafId = 0;
      if (disposed || tickRunning) return;
      tickRunning = true;
      try {
        const perfNow = performance.now();
        const nowSynced = syncedNowMs();
        const isReplayRunning = externalReplayActiveRefRef.current
          ? externalReplayActiveRefRef.current.current
          : replayActiveRef.current;
        if (isReplayRunning) {
          const rawDtMs = perfNow - replayLastRef.current;
          if (rawDtMs < -500 || (document.visibilityState === "visible" && rawDtMs > 2500)) {
            onFrameStallRef.current?.(rawDtMs);
          }
          const dtSec = Math.max(0, rawDtMs / 1000);
          replayElapsedRef.current += dtSec * replaySpeedRef.current;
          replayLastRef.current = perfNow;
          onReplayProgressRef.current?.(replayElapsedRef.current);
          if (replayElapsedRef.current >= 1200) {
            replayElapsedRef.current = 1200;
            if (!replayEndNotified) {
              replayEndNotified = true;
              onReplayEndRef.current();
            }
          } else {
            replayEndNotified = false;
          }
        } else {
          replayEndNotified = false;
        }
        for (const [key, w] of wavesRef.current.entries()) {
          const sec = w.replay ? replayElapsedRef.current : Math.max(0, (nowSynced - w.origin) / 1000);
          if (!w.replay && sec > 900) {
            wavesRef.current.delete(key);
            continue;
          }
          const pf = travelWaveFront(w.depth, sec, "P");
          const sf = travelWaveFront(w.depth, sec, "S");
          w.pActive = pf !== null;
          w.sActive = sf !== null;
          w.pRadiusKm = pf ? pf.radiusKm : 0;
          w.sRadiusKm = sf ? sf.radiusKm : 0;
          w.pExtrapolated = pf?.extrapolated ?? false;
          w.sExtrapolated = sf?.extrapolated ?? false;
        }
        drawWaves();
        const uiIntervalMs = isReplayRunning ? 50 : 100;
        if (frameTime - lastArrivalUiAtRef.current >= uiIntervalMs) {
          lastArrivalUiAtRef.current = frameTime;
          arrivalTickStore.bump();
          const hp = hoverPointRef.current;
          if (hp && hp.kind === "predicted" && hoverPopupRef.current) {
            hoverPopupRef.current.setDOMContent(
              buildEewHoverTooltipElement(hp, wavesRef.current, replayElapsedRef.current)
            );
          }
        }
        const stillReplayRunning = externalReplayActiveRefRef.current
          ? externalReplayActiveRefRef.current.current
          : replayActiveRef.current;
        if (!disposed && !rafId && (wavesRef.current.size > 0 || stillReplayRunning)) {
          rafId = requestAnimationFrame(tick);
        }
      } finally {
        tickRunning = false;
      }
    };
    const ensureTickLoop = () => {
      if (disposed || rafId || tickRunning) return;
      const isReplayRunning = externalReplayActiveRefRef.current
        ? externalReplayActiveRefRef.current.current
        : replayActiveRef.current;
      if (wavesRef.current.size > 0 || isReplayRunning) {
        rafId = requestAnimationFrame(tick);
      }
    };
    ensureTickLoopRef.current = ensureTickLoop;
    ensureTickLoop();

    return () => {
      disposed = true;
      ensureTickLoopRef.current = () => {};
      isFlyingRef.current = false;
      geoAbort.abort();
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouch);
      if (resizeTimer) clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      closePopup();
      closeHover();
      epicenterMarkerRef.current?.remove();
      epicenterMarkerRef.current = null;
      wavesRef.current.clear();
      featuresRef.current = [];
      lastRenderedPointsRef.current = [];
      stationPointsRef.current = [];
      promptMarkerMapRef.current.clear();
      prefSummariesRef.current.clear();
      activePrefCodesRef.current.clear();
      mapReadyRef.current = false;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (replayActive) ensureTickLoopRef.current();
  }, [replayActive]);

  useEffect(() => {
    drawWaves();
  }, [showPWave, showSWave]);

  useEffect(() => {
    applyDisplayModeVisibility();
  }, [displayMode]);

  useEffect(() => {
    const el = epicenterMarkerRef.current?.getElement();
    if (el) el.classList.toggle("is-static", !epicenterBlink);
  }, [epicenterBlink]);

  useEffect(() => {
    applyLandStyles();
    updatePrefFillStyles();
    syncStationSource();
    syncPromptSource();
    drawWaves();
  }, [uiTheme]);

  return (
    <div
      id="earthquakeMap"
      ref={containerRef}
      data-display-mode={displayMode}
      aria-label="日本地図・地震情報"
    />
  );
}));
