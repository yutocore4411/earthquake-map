import { forwardRef, memo, useEffect, useImperativeHandle, useRef } from "react";
import L from "leaflet";
import { feature as topoFeature } from "topojson-client";
type Topology = any;
import { zoomReadoutStore, arrivalTickStore } from "../utils/uiStores";
import { japanFraming } from "../utils/mapFraming";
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
  attachGridStationArv,
  buildArvSpatialIndex,
  buildEEWGrid,
  concreteScaleValue,
  cullOverlappingScreenLabels,
  distanceKm,
  distanceKmCoords,
  type EewGridPoint,
  estimateScaleAt,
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
  resolveEewIntensityHypo,
  resolveIntensityCircleStyle,
  resolveMapLayerThemeStyles,
  resolvePointLocationMeta,
  resolvePointPosition,
  scaleColors,
  scaleDigit,
  scaleGlyphHtml,
  scaleName,
  scaleValue,
  shouldInterpolateEewGrid,
  stationHoverIdentityKey,
  subdivisionAreaIdentityKey,
  travelWaveFront,
} from "../utils/quakeUtils";

type ArcCoord = number[];

// ズーム下限。狭い・低い画面では全国が収まるよう 5 未満まで引けるようにする
// （初期表示・全国表示の計算は utils/mapFraming）。大きい画面の見た目は不変。
const MIN_MAP_ZOOM = 4;

// カメラ移動は Leaflet 標準 flyTo / flyToBounds を使う（軽さ優先）。
// duration は短めにし、ズーム下限は minZoom オプションで担保する。
const FLY_DURATION = 0.7;

function flyToLight(map: L.Map, center: L.LatLngExpression, zoom: number, duration = FLY_DURATION) {
  map.flyTo(center, Math.max(MIN_MAP_ZOOM, zoom), {
    duration: Math.min(duration, FLY_DURATION),
    easeLinearity: 0.25,
  });
}

function flyBoundsLight(
  map: L.Map,
  bounds: L.LatLngBounds,
  options: L.FitBoundsOptions & { duration?: number }
) {
  map.flyToBounds(bounds, {
    ...options,
    duration: Math.min(options.duration ?? FLY_DURATION, FLY_DURATION),
    easeLinearity: 0.25,
  });
}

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
    options?: { preservePopup?: boolean }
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

function getResponsivePadding(map: L.Map): {
  topLeft: [number, number];
  bottomRight: [number, number];
} {
  const sz = map.getSize();
  if (sz.x < 680) {
    return {
      topLeft: [24, 110],
      bottomRight: [24, 150],
    };
  }
  return {
    topLeft: [Math.min(280, Math.round(sz.x * 0.24)), 76],
    bottomRight: [110, 128],
  };
}

interface StationCanvasLayerInstance extends L.Layer {
  setItems: (items: RenderedStationPoint[], visible: boolean) => void;
  setVisible: (v: boolean) => void;
  setTheme: (theme: UiTheme) => void;
  getBounds: () => L.LatLngBounds;
  hitTest: (pt: L.Point) => RenderedStationPoint | null;
}

const STATION_RADIUS = 8.8;

const StationCanvasLayerClass = L.Layer.extend({
  initialize(items: RenderedStationPoint[], initialVisible: boolean, initialTheme: UiTheme = "blue") {
    this._items = items;
    this._visible = initialVisible;
    this._uiTheme = initialTheme;
    this._lastTheme = initialTheme;
    this._screenPoints = [];
    this._pending = 0;
    this._inReset = false;
    this._isZooming = false;
    this._isFlying = false;
    this._transformed = false;
    this._itemsVersion = 1;
    this._p0 = null as Float64Array | null;
    this._renderedZoom = NaN;
    this._renderedOx = NaN;
    this._renderedOy = NaN;
    this._lastZoom = NaN;
    this._lastOx = NaN;
    this._lastOy = NaN;
    this._lastW = 0;
    this._lastH = 0;
    this._lastDpr = 0;
    this._lastVer = -1;
    this._lastVis = false;
    this._wavesRef = null as React.MutableRefObject<Map<string, WaveEntry>> | null;
    this._replayElapsedRef = null as React.MutableRefObject<number> | null;
    this._hoverTooltip = null as L.Tooltip | null;
    this._hoverPoint = null as RenderedStationPoint | null;
    this._hoverKind = undefined as IntensitySourceKind | undefined;
    this._hoverScale = null as number | null;
    this._hoverKey = "";
    this._projectItems(items);
  },
  _projectItems(items: RenderedStationPoint[]) {
    if (!items.length) {
      this._p0 = null;
      return;
    }
    const arr = new Float64Array(items.length * 2);
    for (let i = 0; i < items.length; i++) {
      const p = items[i];
      const clampedLat =
        p.lat > MAX_MERCATOR_LAT ? MAX_MERCATOR_LAT : p.lat < -MAX_MERCATOR_LAT ? -MAX_MERCATOR_LAT : p.lat;
      const sinLat = Math.sin(clampedLat * DEG_TO_RAD);
      arr[i * 2] = 256 * (0.5 + p.lng / 360);
      arr[i * 2 + 1] = 256 * (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / FOUR_PI);
    }
    this._p0 = arr;
  },
  _cancelPendingDraw() {
    if (this._pending) {
      cancelAnimationFrame(this._pending);
      this._pending = 0;
    }
  },
  _scheduleDraw() {
    if (this._pending) return;
    let retries = 0;
    const attempt = () => {
      this._pending = requestAnimationFrame(() => {
        this._pending = 0;
        if (!this._map) return;
        const internal = this._map as unknown as { _animatingZoom?: boolean };
        // ズーム中は描画を捨てず、終わるまで再試行する（アイコン消失防止）
        if ((this._inReset || internal._animatingZoom || this._isZooming) && retries++ < 120) {
          attempt();
          return;
        }
        this._isZooming = false;
        this._inReset = false;
        this._draw();
      });
    };
    attempt();
  },
  _updateTransform(center: L.LatLngExpression, zoom: number) {
    if (!this._map || !this._canvas || !this._visible || !this._items.length) return;
    if (
      !Number.isFinite(this._renderedZoom) ||
      !Number.isFinite(this._renderedOx) ||
      !Number.isFinite(this._renderedOy)
    ) {
      return;
    }
    const m = this._map as L.Map;
    const scale = m.getZoomScale(zoom, this._renderedZoom);
    const internal = m as unknown as {
      _getNewPixelOrigin?: (c: L.LatLngExpression, z: number) => L.Point;
    };
    let newPxOrigin: L.Point;
    if (typeof internal._getNewPixelOrigin === "function") {
      newPxOrigin = internal._getNewPixelOrigin(center, zoom);
    } else {
      const viewHalf = m.getSize().divideBy(2);
      const pane = m.getPane("mapPane");
      const panePos = (pane ? L.DomUtil.getPosition(pane) : null) || L.point(0, 0);
      newPxOrigin = m.project(center, zoom).subtract(viewHalf).add(panePos).round();
    }
    const offset = L.point(this._renderedOx, this._renderedOy)
      .multiplyBy(scale)
      .subtract(newPxOrigin);
    this._transformed = true;
    L.DomUtil.setTransform(this._canvas, offset, scale);
  },
  onAdd(m: L.Map) {
    this._map = m;
    const canvas = (this._canvas = document.createElement("canvas"));
    canvas.dataset.role = "station-canvas";
    L.DomUtil.addClass(canvas, "leaflet-zoom-animated");
    const stationPane = m.getPane("stationCanvasPane");
    this._inPane = Boolean(stationPane);
    Object.assign(canvas.style, {
      position: "absolute",
      left: "0",
      top: "0",
      ...(stationPane ? {} : { zIndex: "460" }),
      pointerEvents: "none",
      display: this._visible && this._items.length > 0 ? "" : "none",
    });
    (stationPane || m.getContainer()).appendChild(canvas);
    this._onPreReset = () => {
      this._inReset = true;
    };
    this._onViewReset = () => {
      this._inReset = false;
      this._isZooming = false;
      this._isFlying = false;
      this._scheduleDraw();
    };
    this._onZoomStart = () => {
      this._isZooming = true;
      this._cancelPendingDraw();
    };
    this._onZoomAnim = (ev: L.ZoomAnimEvent) => {
      this._updateTransform(ev.center, ev.zoom);
    };
    this._onZoom = (ev: L.LeafletEvent & { flyTo?: boolean }) => {
      if (ev.flyTo) this._isFlying = true;
      this._updateTransform(m.getCenter(), m.getZoom());
    };
    this._onMove = (ev: L.LeafletEvent & { flyTo?: boolean }) => {
      if (ev.flyTo) {
        this._isFlying = true;
        return;
      }
      const internal = m as unknown as { _animatingZoom?: boolean };
      if (
        this._inReset ||
        this._isZooming ||
        this._isFlying ||
        internal._animatingZoom ||
        this._renderedZoom !== m.getZoom()
      ) {
        return;
      }
      this._draw();
    };
    this._onZoomEnd = () => {
      this._isZooming = false;
      this._isFlying = false;
      this._inReset = false;
      this._cancelPendingDraw();
      this._draw();
    };
    this._onMoveEnd = () => {
      this._inReset = false;
      this._isFlying = false;
      this._isZooming = false;
      this._cancelPendingDraw();
      this._draw();
    };
    this._onResize = () => {
      this._scheduleDraw();
    };
    this._onDragStart = () => {
      this._isZooming = false;
      this._isFlying = false;
      if (this._renderedZoom !== m.getZoom()) {
        this._draw();
      }
    };
    this._hit = this._hit.bind(this);
    m.on("viewprereset", this._onPreReset);
    m.on("viewreset", this._onViewReset);
    m.on("zoomstart", this._onZoomStart);
    m.on("zoomanim", this._onZoomAnim);
    m.on("zoom", this._onZoom);
    m.on("move", this._onMove);
    m.on("zoomend", this._onZoomEnd);
    m.on("moveend", this._onMoveEnd);
    m.on("resize", this._onResize);
    m.on("dragstart", this._onDragStart);
    m.on("click", this._hit);
    this._onMouseMove = this._onMouseMove.bind(this);
    this._onMouseOut = this._onMouseOut.bind(this);
    m.on("mousemove", this._onMouseMove);
    m.on("mouseout", this._onMouseOut);

    this._lastVer = -1;
    this._draw();
  },
  onRemove(m: L.Map) {
    m.off("viewprereset", this._onPreReset);
    m.off("viewreset", this._onViewReset);
    m.off("zoomstart", this._onZoomStart);
    m.off("zoomanim", this._onZoomAnim);
    m.off("zoom", this._onZoom);
    m.off("move", this._onMove);
    m.off("zoomend", this._onZoomEnd);
    m.off("moveend", this._onMoveEnd);
    m.off("resize", this._onResize);
    m.off("dragstart", this._onDragStart);
    m.off("click", this._hit);
    m.off("mousemove", this._onMouseMove);
    m.off("mouseout", this._onMouseOut);
    this._onMouseOut();

    this._cancelPendingDraw();
    this._screenPoints.length = 0;
    this._items = [];
    this._p0 = null;
    this._wavesRef = null;
    this._replayElapsedRef = null;
    this._canvas?.remove();
    this._canvas = null;
    this._inPane = false;
    this._map = null;
  },
  setItems(items: RenderedStationPoint[], visible: boolean) {
        

    if (this._items.length === 0 && items.length === 0 && this._visible === visible) {
      return;
    }
    this._items = items;
    this._visible = visible;
    this._itemsVersion += 1;
    this._projectItems(items);
    this._cancelPendingDraw();
    if (this._canvas) {
      this._canvas.style.display = visible && items.length > 0 ? "" : "none";
    }
    if (this._hoverTooltip && this._hoverKey) {
      const found =
        visible && items.length > 0
          ? items.find((p) => stationHoverIdentityKey(p) === this._hoverKey)
          : undefined;
      if (found) {
        this._hoverPoint = found;
        this._hoverKind = found.kind;
        this._hoverScale = found.scale;
        const waves = this._wavesRef?.current ?? new Map<string, WaveEntry>();
        const elapsed = this._replayElapsedRef?.current ?? 0;
        const isPredicted = found.kind === "predicted";
        const el = isPredicted
          ? buildEewHoverTooltipElement(found, waves, elapsed)
          : buildStationPopupElement(found);
        this._hoverTooltip.setLatLng([found.lat, found.lng]).setContent(el);
      } else {
        this._onMouseOut();
      }
    }
    if (!visible || items.length === 0) {
      this._screenPoints.length = 0;
      if (this._canvas) {
        const ctx = this._canvas.getContext("2d");
        ctx?.clearRect(0, 0, this._canvas.width, this._canvas.height);
      }
    }
    if (this._map) {
      const internal = this._map as unknown as { _animatingZoom?: boolean };
      if (internal._animatingZoom || this._isZooming) {
        this._scheduleDraw();
      } else {
        this._draw();
      }
    }
  },
  setVisible(visible: boolean) {
    if (this._visible === visible) return;
    this._visible = visible;
    if (!visible) {
      this._onMouseOut();
      this._screenPoints.length = 0;
    }
    if (this._canvas) {
      this._canvas.style.display = visible && this._items.length > 0 ? "" : "none";
    }
    if (visible && this._items.length > 0 && this._map) {
      this._draw();
    }
  },
  setTheme(theme: UiTheme) {
    if (this._uiTheme === theme) return;
    this._uiTheme = theme;
    if (this._visible && this._items.length > 0 && this._map) {
      this._draw();
    }
  },
  getBounds() {
    if (!this._items || !this._items.length) {
      return L.latLngBounds([]);
    }
    return L.latLngBounds(this._items.map((p: RenderedStationPoint) => [p.lat, p.lng]));
  },
  _draw() {
    if (!this._map || !this._canvas) return;
    const m = this._map as L.Map;
    const canvas = this._canvas as HTMLCanvasElement;
    const size = m.getSize();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (!size.x || !size.y) return;

    const zoom = m.getZoom();
    const pxOrigin = m.getPixelOrigin();
    const topLeft = m.containerPointToLayerPoint([0, 0]);
    if (this._inPane) {
      L.DomUtil.setPosition(canvas, topLeft);
    }
    const ox = pxOrigin.x + topLeft.x;
    const oy = pxOrigin.y + topLeft.y;
    const wasTransformed = this._transformed;
    this._transformed = false;

    if (
      !wasTransformed &&
      this._lastZoom === zoom &&
      this._lastOx === ox &&
      this._lastOy === oy &&
      this._lastW === size.x &&
      this._lastH === size.y &&
      this._lastDpr === dpr &&
      this._lastVer === this._itemsVersion &&
      this._lastVis === this._visible &&
      this._lastTheme === this._uiTheme
    ) {
      return;
    }
    this._lastZoom = zoom;
    this._lastOx = ox;
    this._lastOy = oy;
    this._lastW = size.x;
    this._lastH = size.y;
    this._lastDpr = dpr;
    this._lastVer = this._itemsVersion;
    this._lastVis = this._visible;
    this._lastTheme = this._uiTheme;
    this._renderedZoom = zoom;
    this._renderedOx = ox;
    this._renderedOy = oy;

    const cw = Math.round(size.x * dpr);
    const ch = Math.round(size.y * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.style.width = size.x + "px";
      canvas.style.height = size.y + "px";
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.x, size.y);

    const screenPts = this._screenPoints as Array<{
      x: number;
      y: number;
      radius: number;
      p: RenderedStationPoint;
    }>;
    screenPts.length = 0;

    const items = this._items as RenderedStationPoint[];
    const p0 = this._p0 as Float64Array | null;
    if (!this._visible || !items.length || !p0) return;

    const radius = STATION_RADIUS;
    const zScale = Math.pow(2, zoom);
    const maxX = size.x + radius;
    const maxY = size.y + radius;

    for (let i = 0; i < items.length; i++) {
      const x = Math.round(p0[i * 2] * zScale) - ox;
      const y = Math.round(p0[i * 2 + 1] * zScale) - oy;
      if (x < -radius || y < -radius || x > maxX || y > maxY) continue;
      const p = items[i];
      const { sp, box } = getIntensitySprite(p.scale, radius, dpr, this._uiTheme, p.kind);
      ctx.drawImage(sp, x - box / 2, y - box / 2, box, box);
      screenPts.push({ x, y, radius, p });
    }
  },
  hitTest(p: L.Point): RenderedStationPoint | null {
    if (!this._visible || !this._items || !this._items.length) return null;
    let best: { x: number; y: number; radius: number; p: RenderedStationPoint } | null = null;
    let bestD = Infinity;
    for (const x of this._screenPoints) {
      const d = (x.x - p.x) ** 2 + (x.y - p.y) ** 2;
      if (d <= (x.radius + 4) ** 2 && d <= bestD) {
        best = x;
        bestD = d;
      }
    }
    return best ? best.p : null;
  },
  _hit(e: L.LeafletMouseEvent) {
    const hitPt = this.hitTest(e.containerPoint);
    if (hitPt && Number.isFinite(hitPt.lat) && Number.isFinite(hitPt.lng)) {
      (this._map as L.Map).openPopup(buildStationPopupElement(hitPt), [hitPt.lat, hitPt.lng]);
    }
  },
     
  _onMouseOut() {
    if (this._hoverTooltip && this._map) {
      (this._map as L.Map).removeLayer(this._hoverTooltip);
    }
    this._hoverTooltip = null;
    this._hoverPoint = null;
    this._hoverKind = undefined;
    this._hoverScale = null;
    this._hoverKey = "";
    if (this._map) {
      (this._map as L.Map).getContainer().style.cursor = "";
    }
  },
  _onMouseMove(e: L.LeafletMouseEvent) {
    const m = this._map as L.Map;
    if (!m) return;
    const hitPt = this.hitTest(e.containerPoint);
    if (!hitPt) {
      if (this._hoverTooltip) this._onMouseOut();
      return;
    }
    m.getContainer().style.cursor = "pointer";
    this._hoverPoint = hitPt;
    const waves = this._wavesRef?.current ?? new Map<string, WaveEntry>();
    const elapsed = this._replayElapsedRef?.current ?? 0;
    const isPredicted = hitPt.kind === "predicted";
    const hitKey = stationHoverIdentityKey(hitPt);

    if (
      this._hoverTooltip &&
      this._hoverKey === hitKey &&
      this._hoverKind === hitPt.kind &&
      this._hoverScale === hitPt.scale
    ) {
      this._hoverTooltip.setLatLng([hitPt.lat, hitPt.lng]);
      return;
    }
    this._hoverKey = hitKey;
    this._hoverScale = hitPt.scale;

    const el = isPredicted
      ? buildEewHoverTooltipElement(hitPt, waves, elapsed)
      : buildStationPopupElement(hitPt);
    const tooltipClass = isPredicted
      ? "qm-eew-hover-tooltip"
      : "qm-observed-hover-tooltip";

    if (!this._hoverTooltip || this._hoverKind !== hitPt.kind) {
      if (this._hoverTooltip) {
        m.removeLayer(this._hoverTooltip);
      }
      this._hoverKind = hitPt.kind;
      this._hoverTooltip = L.tooltip({
        permanent: true,
        direction: "right",
        offset: L.point(12, 0),
        className: tooltipClass,
      })
        .setLatLng([hitPt.lat, hitPt.lng])
        .setContent(el)
        .addTo(m);
    } else {
      this._hoverTooltip.setLatLng([hitPt.lat, hitPt.lng]).setContent(el);
    }
  },

}) as unknown as new (
  items: RenderedStationPoint[],
  initialVisible: boolean,
  initialTheme?: UiTheme
) => StationCanvasLayerInstance;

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
  const mapRef = useRef<L.Map | null>(null);
  const naturalEarthLayerRef = useRef<L.GeoJSON | null>(null);
  const areaLayerRef = useRef<L.GeoJSON | null>(null);
  const prefFillLayerRef = useRef<L.LayerGroup | null>(null);
  const prefFillLayersByCodeRef = useRef<Map<string, L.Path[]>>(new Map());
  const activePrefCodesRef = useRef<Set<string>>(new Set());
  const lastPrefDatasetRef = useRef({ count: "", codes: "", colors: "", pe: "" });
  const bgLandCanvasRef = useRef<L.SVG | null>(null);
  const mainLandCanvasRef = useRef<L.SVG | null>(null);
  const prefFillCanvasRef = useRef<L.SVG | null>(null);
  const landCancelledRef = useRef(false);
  const featuresRef = useRef<GeoJSON.Feature[]>([]);
  const featureLayersRef = useRef<Map<string, L.Layer[]>>(new Map());
  const prefBoundsCacheRef = useRef<Map<string, L.LatLngBounds>>(new Map());
  const prefPointCacheRef = useRef<Map<string, { lat: number; lng: number }>>(new Map());
  const eewGridRef = useRef<EewGridPoint[] | null>(null);
  const eewGridArvCountRef = useRef<number>(-1);

  const intensityMarkersRef = useRef<L.Marker[]>([]);
  const promptMarkerMapRef = useRef<
    Map<
      string,
      {
        marker: L.Marker;
        scale: number;
        lat: number;
        lng: number;
        point: RenderedStationPoint;
      }
    >
  >(new Map());
  const areaMarkersVisibleFlagRef = useRef(true);
  const stationLayerRef = useRef<StationCanvasLayerInstance | null>(null);
  const lastRenderedPointsRef = useRef<RenderedStationPoint[]>([]);
  const lastSourceKindRef = useRef<IntensitySourceKind>("observed");
  const lastRenderModeRef = useRef<"eew" | "prompt" | "detail" | null>(null);
  const prefSummariesRef = useRef<Map<string, RegionIntensitySummary>>(new Map());

  const epicenterRef = useRef<L.Marker | null>(null);
  const epicenterBlinkRef = useRef(epicenterBlink);
  const userMarkerRef = useRef<L.Marker | null>(null);

  const wavesRef = useRef<Map<string, WaveEntry>>(new Map());
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveRenderedRef = useRef<{ zoom: number; ox: number; oy: number } | null>(null);
  const waveTransformedRef = useRef(false);
  const waveEmptyRef = useRef(true);
  const isFlyingRef = useRef(false);
  const ensureTickLoopRef = useRef<() => void>(() => {});
  const lastWaveDatasetRef = useRef<{ active: string; pKm: string; sKm: string }>({
    active: "",
    pKm: "",
    sKm: "",
  });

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
  const lastEewOptimizeSpanKmRef = useRef<number | null>(null);
  const newlyAddedPromptCoordsRef = useRef<Array<{ lat: number; lng: number }>>([]);
  const promptTargetViewRef = useRef<{ center: L.LatLng; zoom: number } | null>(null);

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

  const cancelPendingMapAnimations = (map: L.Map) => {
    isFlyingRef.current = false;
    promptTargetViewRef.current = null;
    map.stop();
    const internal = map as unknown as {
      _animatingZoom?: boolean;
      _onZoomTransitionEnd?: () => void;
    };
    if (internal._animatingZoom) {
      if (typeof internal._onZoomTransitionEnd === "function") {
        internal._onZoomTransitionEnd();
      } else {
        internal._animatingZoom = false;
      }
    }
  };

  const syncPrefPaneMeta = (
    prefPaneEl: HTMLElement | undefined,
    pe: string,
    count: string,
    codes: string,
    colors: string
  ) => {
    if (!prefPaneEl) return;
    const prev = lastPrefDatasetRef.current;
    if (prev.pe !== pe) {
      prev.pe = pe;
      prefPaneEl.style.pointerEvents = pe;
    }
    if (prev.count !== count) {
      prev.count = count;
      prefPaneEl.dataset.fillCount = count;
    }
    if (prev.codes !== codes) {
      prev.codes = codes;
      prefPaneEl.dataset.fillCodes = codes;
    }
    if (prev.colors !== colors) {
      prev.colors = colors;
      prefPaneEl.dataset.fillColors = colors;
    }
  };

  const ensurePrefFillLayers = () => {
    const map = mapRef.current;
    const feats = featuresRef.current;
    if (!map || !feats.length || prefFillLayersByCodeRef.current.size > 0) return;
    const prefRenderer = prefFillCanvasRef.current || L.svg({ pane: "prefFillPane", padding: 2.5 }).addTo(map);
    prefFillCanvasRef.current = prefRenderer;
    if (!prefFillLayerRef.current) {
      prefFillLayerRef.current = L.layerGroup().addTo(map);
    }
    const parsedPrefGroup = L.geoJSON(
      { type: "FeatureCollection", features: feats } as GeoJSON.GeoJsonObject,
      {
        pane: "prefFillPane",
        renderer: prefRenderer,
        smoothFactor: 1.2,
        onEachFeature: (feature, fLayer) => {
          const code = featCode(feature);
          if (!code) return;
          const pathLayer = fLayer as L.Path;
          pathLayer.options.interactive = false;
          let list = prefFillLayersByCodeRef.current.get(code);
          if (!list) {
            list = [];
            prefFillLayersByCodeRef.current.set(code, list);
          }
          list.push(pathLayer);
          pathLayer.on("click", (ev: L.LeafletMouseEvent) => {
            if (stationLayerRef.current?.hitTest(ev.containerPoint)) return;
            if (displayModeRef.current === "icons") return;
            const summary = prefSummariesRef.current.get(code);
            if (!summary) return;
            L.DomEvent.stopPropagation(ev as unknown as Event);
            map.openPopup(buildPrefFillPopupElement(summary), ev.latlng);
          });
        },
      } as L.GeoJSONOptions & { renderer?: L.Renderer }
    );
    parsedPrefGroup.clearLayers();
  };

  const updatePrefFillStyles = () => {
    const map = mapRef.current;
    if (!map) return;

    const prefPaneEl = map.getPane("prefFillPane");
    const mode = displayModeRef.current;
    const summaries = prefSummariesRef.current;
    const byCode = prefFillLayersByCodeRef.current;
    const fillGroup = prefFillLayerRef.current;

    if (mode === "icons" || !featuresRef.current.length || summaries.size === 0) {
      for (const prevCode of activePrefCodesRef.current) {
        const layers = byCode.get(prevCode);
        if (!layers) continue;
        for (const fLayer of layers) {
          fLayer.options.interactive = false;
          if (fillGroup?.hasLayer(fLayer)) fillGroup.removeLayer(fLayer);
        }
      }
      activePrefCodesRef.current.clear();
      syncPrefPaneMeta(prefPaneEl, "none", "0", "", "");
      return;
    }

    ensurePrefFillLayers();
    const activeFillGroup = prefFillLayerRef.current;
    if (!activeFillGroup) return;

    const fillOpacity = mode === "prefecture" ? 0.8 : 0.44;
    const borderWeight = mode === "prefecture" ? 1.1 : 1.2;

    for (const prevCode of activePrefCodesRef.current) {
      if (!summaries.has(prevCode)) {
        const layers = byCode.get(prevCode);
        if (!layers) continue;
        for (const fLayer of layers) {
          fLayer.options.interactive = false;
          if (activeFillGroup.hasLayer(fLayer)) activeFillGroup.removeLayer(fLayer);
        }
      }
    }

    const nextActive = new Set<string>();
    const matchedCodes: string[] = [];
    const matchedColors: string[] = [];

    for (const [code, summary] of summaries.entries()) {
      const layers = byCode.get(code);
      if (!layers || layers.length === 0) continue;
      const color = scaleColors[summary.maxScale] || "#526dce";
      nextActive.add(code);
      for (const fLayer of layers) {
        fLayer.options.interactive = true;
        if (!activeFillGroup.hasLayer(fLayer)) {
          activeFillGroup.addLayer(fLayer);
        }
        const prefBorderColor = resolveMapLayerThemeStyles(
          uiThemeRef.current,
          landCancelledRef.current
        ).prefBorderColor;
        fLayer.setStyle({
          stroke: true,
          fill: true,
          color: prefBorderColor,
          weight: borderWeight,
          opacity: 0.9,
          fillColor: color,
          fillOpacity,
        });
        matchedCodes.push(code);
        matchedColors.push(color);
      }
    }

    activePrefCodesRef.current = nextActive;
    syncPrefPaneMeta(
      prefPaneEl,
      matchedCodes.length > 0 ? "" : "none",
      String(matchedCodes.length),
      matchedCodes.join(","),
      matchedColors.join(",")
    );
  };

  const syncPromptMarkerVisibility = () => {
    const map = mapRef.current;
    if (!map || promptMarkerMapRef.current.size === 0) return;
    const mode = displayModeRef.current;
    const isPromptActive = lastRenderModeRef.current === "prompt";
    const showIcons =
      isPromptActive && (mode === "icons" || mode === "both") && areaMarkersVisibleFlagRef.current;
    if (!showIcons) {
      for (const entry of promptMarkerMapRef.current.values()) {
        if (map.hasLayer(entry.marker)) map.removeLayer(entry.marker);
      }
      return;
    }

    const candidates: Array<{
      item: {
        marker: L.Marker;
        scale: number;
        lat: number;
        lng: number;
        point: RenderedStationPoint;
      };
      x: number;
      y: number;
      scale: number;
    }> = [];
    for (const entry of promptMarkerMapRef.current.values()) {
      const pt = map.latLngToContainerPoint([entry.lat, entry.lng]);
      candidates.push({ item: entry, x: pt.x, y: pt.y, scale: entry.scale });
    }
    const { visible } = cullOverlappingScreenLabels(candidates, 36, 36);
    const visibleSet = new Set(visible);
    for (const entry of promptMarkerMapRef.current.values()) {
      const shouldShow = visibleSet.has(entry) || entry.marker.isPopupOpen();
      if (shouldShow) {
        if (!map.hasLayer(entry.marker)) entry.marker.addTo(map);
      } else {
        if (map.hasLayer(entry.marker)) map.removeLayer(entry.marker);
      }
    }
  };

  const applyDisplayModeVisibility = () => {
    const map = mapRef.current;
    if (!map) return;
    const mode = displayModeRef.current;
    const showIcons = mode === "icons" || mode === "both";
    const isPromptActive = lastRenderModeRef.current === "prompt";

    stationLayerRef.current?.setVisible(showIcons && !isPromptActive);
    syncPromptMarkerVisibility();

    updatePrefFillStyles();
  };

  const closeNonUserPopup = (map: L.Map | null) => {
    if (!map) return;
    map.closePopup();
  };

  const updateWaveTransform = (center: L.LatLngExpression, zoom: number) => {
    const map = mapRef.current;
    const canvas = waveCanvasRef.current;
    const rendered = waveRenderedRef.current;
    if (!map || !canvas || !rendered || wavesRef.current.size === 0) return;
    const scale = map.getZoomScale(zoom, rendered.zoom);
    const internal = map as unknown as {
      _getNewPixelOrigin?: (c: L.LatLngExpression, z: number) => L.Point;
    };
    let newPxOrigin: L.Point;
    if (typeof internal._getNewPixelOrigin === "function") {
      newPxOrigin = internal._getNewPixelOrigin(center, zoom);
    } else {
      const viewHalf = map.getSize().divideBy(2);
      const pane = map.getPane("mapPane");
      const panePos = (pane ? L.DomUtil.getPosition(pane) : null) || L.point(0, 0);
      newPxOrigin = map.project(center, zoom).subtract(viewHalf).add(panePos).round();
    }
    const offset = L.point(rendered.ox, rendered.oy).multiplyBy(scale).subtract(newPxOrigin);
    waveTransformedRef.current = true;
    L.DomUtil.setTransform(canvas, offset, scale);
  };

  const drawWaveGlows = (forceClear = false) => {
    const map = mapRef.current;
    if (!map) return;
    const internal = map as unknown as { _animatingZoom?: boolean };
    if (!forceClear && internal._animatingZoom) return;
    const wavePane = map.getPane("waveCanvasPane");
    if (!waveCanvasRef.current) {
      const canvas = document.createElement("canvas");
      canvas.dataset.role = "wave-canvas";
      L.DomUtil.addClass(canvas, "leaflet-zoom-animated");
      Object.assign(canvas.style, {
        position: "absolute",
        left: "0",
        top: "0",
        ...(wavePane ? {} : { zIndex: "430" }),
        pointerEvents: "none",
      });
      (wavePane || map.getContainer()).appendChild(canvas);
      waveCanvasRef.current = canvas;
    }
    const canvas = waveCanvasRef.current;
    if (!forceClear && wavesRef.current.size === 0 && waveEmptyRef.current && !waveTransformedRef.current) {
      return;
    }
    const topLeft = map.containerPointToLayerPoint([0, 0]);
    if (wavePane) {
      L.DomUtil.setPosition(canvas, topLeft);
    }
    waveTransformedRef.current = false;
    const size = map.getSize();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (!size.x || !size.y) return;
    const width = Math.round(size.x * dpr);
    const height = Math.round(size.y * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.style.width = size.x + "px";
      canvas.style.height = size.y + "px";
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.x, size.y);

    let maxPKm = 0;
    let maxSKm = 0;
    const zoom = map.getZoom();
    const pxOrigin = map.getPixelOrigin();
    const ox = pxOrigin.x + topLeft.x;
    const oy = pxOrigin.y + topLeft.y;

        if (wavesRef.current.size > 0) {
      const scale = 256 * Math.pow(2, zoom);
      const showP = showPWaveRef.current;
      const showS = showSWaveRef.current;
      const activeTheme = uiThemeRef.current;

      for (const w of wavesRef.current.values()) {
        // 測地線（球面三角法）の計算にはクランプしない本来の震源緯度を使用
        const lat1Rad = w.lat * DEG_TO_RAD;
        const lon1Rad = w.lon * DEG_TO_RAD;
        const sinLat1 = Math.sin(lat1Rad);
        const cosLat1 = Math.cos(lat1Rad);

        // メルカトル投影（Canvas座標変換）時のみ MAX_MERCATOR_LAT でクランプ
        const clampedCenterLat = Math.max(
          -MAX_MERCATOR_LAT,
          Math.min(MAX_MERCATOR_LAT, w.lat)
        );
        const sinCenterMerc = Math.sin(clampedCenterLat * DEG_TO_RAD);
        const cx = scale * (0.5 + w.lon / 360) - ox;
        const cy =
          scale * (0.5 - Math.log((1 + sinCenterMerc) / (1 - sinCenterMerc)) / FOUR_PI) - oy;
        const approxPxPerKm =
          scale / (2 * Math.PI * EARTH_RADIUS_KM * Math.max(0.15, Math.cos(clampedCenterLat * DEG_TO_RAD)));

        const drawWniWaveCircle = (
          radiusKm: number | undefined,
          waveType: "P" | "S",
          extrapolated: boolean | undefined
        ) => {
          if (!radiusKm || !(radiusKm > 0)) return;
          if (radiusKm * approxPxPerKm < 1.5) return;

          const angularDist = Math.min(Math.PI - 1e-4, radiusKm / EARTH_RADIUS_KM);
          const sinAd = Math.sin(angularDist);
          const cosAd = Math.cos(angularDist);

          const waveStyle = getWaveCircleEdgeStyle(waveType, activeTheme);
          ctx.beginPath();

          let maxRadiusPx = 0;
          let previousLonRad = lon1Rad;

          for (let i = 0; i < WAVE_SEGMENTS; i++) {
            const sinLat2 = Math.max(
              -1,
              Math.min(1, sinLat1 * cosAd + cosLat1 * sinAd * WAVE_COS_BEARINGS[i])
            );
            const lat2Rad = Math.asin(sinLat2);
            const dLonRad = Math.atan2(
              WAVE_SIN_BEARINGS[i] * sinAd * cosLat1,
              cosAd - sinLat1 * sinLat2
            );
            let lon2Rad = lon1Rad + dLonRad;

            // 前の頂点に対して経度を連続化（180度経線・高緯度でのジャンプ防止）
            while (lon2Rad - previousLonRad > Math.PI) {
              lon2Rad -= 2 * Math.PI;
            }
            while (lon2Rad - previousLonRad < -Math.PI) {
              lon2Rad += 2 * Math.PI;
            }
            previousLonRad = lon2Rad;

            const clampedLat2 = Math.max(
              -MAX_MERCATOR_LAT,
              Math.min(MAX_MERCATOR_LAT, lat2Rad / DEG_TO_RAD)
            );
            const sinC2 = Math.sin(clampedLat2 * DEG_TO_RAD);
            const px = scale * (0.5 + lon2Rad / (2 * Math.PI)) - ox;
            const py = scale * (0.5 - Math.log((1 + sinC2) / (1 - sinC2)) / FOUR_PI) - oy;

            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);

            const distPx = Math.hypot(px - cx, py - cy);
            if (distPx > maxRadiusPx) maxRadiusPx = distPx;
          }
          ctx.closePath();

          if (waveStyle.fillGradientStops && maxRadiusPx > 0) {
            const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, maxRadiusPx);
            for (const [offset, color] of waveStyle.fillGradientStops) {
              g.addColorStop(offset, color);
            }
            ctx.fillStyle = g;
            ctx.fill();
          }

          ctx.save();
          if (extrapolated) {
            ctx.setLineDash([6, 5]);
          }

          if (waveStyle.shadowStrokeStyle && waveStyle.shadowLineWidth > 0) {
            ctx.strokeStyle = waveStyle.shadowStrokeStyle;
            ctx.lineWidth = waveStyle.shadowLineWidth;
            ctx.stroke();
          }

          ctx.strokeStyle = waveStyle.strokeStyle;
          ctx.lineWidth = waveStyle.lineWidth;
          ctx.stroke();
          ctx.restore();
        };

        if (showP && w.pActive) {
          if ((w.pRadiusKm || 0) > maxPKm) maxPKm = w.pRadiusKm || 0;
          drawWniWaveCircle(w.pRadiusKm, "P", w.pExtrapolated);
        }
        if (showS && w.sActive) {
          if ((w.sRadiusKm || 0) > maxSKm) maxSKm = w.sRadiusKm || 0;
          drawWniWaveCircle(w.sRadiusKm, "S", w.sExtrapolated);
        }
      }
      waveRenderedRef.current = { zoom, ox, oy };
      waveEmptyRef.current = false;
    } else {

      waveRenderedRef.current = null;
      waveEmptyRef.current = true;
    }

    const activeStr = String(wavesRef.current.size);
    const pKmStr = maxPKm.toFixed(1);
    const sKmStr = maxSKm.toFixed(1);
    const prevDs = lastWaveDatasetRef.current;
    if (prevDs.active !== activeStr) {
      prevDs.active = activeStr;
      canvas.dataset.activeWaves = activeStr;
    }
    if (prevDs.pKm !== pKmStr) {
      prevDs.pKm = pKmStr;
      canvas.dataset.pKm = pKmStr;
    }
    if (prevDs.sKm !== sKmStr) {
      prevDs.sKm = sKmStr;
      canvas.dataset.sKm = sKmStr;
    }
  };

  const clearPromptMarkersOnly = () => {
    const map = mapRef.current;
    const removed = new Set<L.Marker>();
    if (intensityMarkersRef.current.length > 0) {
      for (const m of intensityMarkersRef.current) {
        removed.add(m);
        m.off();
        m.unbindPopup();
        if (map && map.hasLayer(m)) map.removeLayer(m);
      }
      intensityMarkersRef.current = [];
    }
    if (promptMarkerMapRef.current.size > 0) {
      for (const entry of promptMarkerMapRef.current.values()) {
        if (!removed.has(entry.marker)) {
          entry.marker.off();
          entry.marker.unbindPopup();
          if (map && map.hasLayer(entry.marker)) map.removeLayer(entry.marker);
        }
      }
      promptMarkerMapRef.current.clear();
    }
    newlyAddedPromptCoordsRef.current = [];
    promptTargetViewRef.current = null;
  };

  const clearIntensityInternal = (skipDisplayRefresh = false, preservePopup = false) => {
    const map = mapRef.current;
    if (!preservePopup) {
      closeNonUserPopup(map);
    }
    clearPromptMarkersOnly();
    if (stationLayerRef.current) {
      stationLayerRef.current.setItems([], false);
    }
    lastRenderedPointsRef.current = [];
    lastRenderModeRef.current = null;
    if (prefSummariesRef.current.size > 0) {
      prefSummariesRef.current = new Map();
    }
    if (!skipDisplayRefresh) {
      updatePrefFillStyles();
    }
  };

  const clearIntensity = () => {
    clearIntensityInternal(false);
  };

  const clearWaves = (onlyReplay = false) => {
    if (!onlyReplay) {
      wavesRef.current.clear();
    } else {
      for (const [key, w] of wavesRef.current.entries()) {
        if (w.replay) wavesRef.current.delete(key);
      }
    }
    drawWaveGlows(true);
  };

  const removeWave = (key: string) => {
    if (!wavesRef.current.delete(key)) return;
    drawWaveGlows(true);
  };

  const renderStationCanvas = (valid: RenderedStationPoint[]): number => {
    const map = mapRef.current;
    if (!map) return 0;

    const iconsVisible = displayModeRef.current === "icons" || displayModeRef.current === "both";
    if (!stationLayerRef.current) {
      if (!valid.length) return 0;
      const layer = new StationCanvasLayerClass(valid, iconsVisible, uiThemeRef.current);
      (layer as any)._wavesRef=wavesRef;
      (layer as any)._replayElapsedRef=replayElapsedRef;
      layer.addTo(map);
      stationLayerRef.current = layer;
    } else {
      stationLayerRef.current.setItems(valid, iconsVisible);
    }
    return valid.length;
  };

  useImperativeHandle(ref, () => ({
    flyTo(lat, lon, zoom = 6.0, duration = 1.0) {
      const map = mapRef.current;
      if (!map || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return;
      }
      const curCenter = map.getCenter();
      const curZoom = map.getZoom();
      if (
        Math.abs(curCenter.lat - lat) < 0.001 &&
        Math.abs(curCenter.lng - lon) < 0.001 &&
        Math.abs(curZoom - zoom) < 0.01
      ) {
        return;
      }
      cancelPendingMapAnimations(map);
      promptTargetViewRef.current = null;
      isFlyingRef.current = true;
      markProgrammatic(Math.round(duration * 1000) + 200);
      flyToLight(map, [lat, lon], zoom, duration);
    },
    setView(lat, lon, zoom, animate = true) {
      const map = mapRef.current;
      if (!map || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return;
      }
      cancelPendingMapAnimations(map);
      promptTargetViewRef.current = null;
      markProgrammatic(animate ? 350 : 150);
      map.setView([lat, lon], Math.max(MIN_MAP_ZOOM, zoom), { animate, duration: 0.25 });
    },
    fitJapan() {
      const map = mapRef.current;
      onUserInteractRef.current?.();
      if (!map) return;
      cancelPendingMapAnimations(map);
      promptTargetViewRef.current = null;
      const sz = map.getSize();
      const framing = japanFraming(sz.x, sz.y, 5.1, 36.5);
      markProgrammatic(350);
      map.setView([framing.centerLat, framing.centerLon], framing.zoom, { animate: true, duration: 0.25 });
    },
    zoomIn() {
      const map = mapRef.current;
      onUserInteractRef.current?.();
      if (!map) return;
      cancelPendingMapAnimations(map);
      promptTargetViewRef.current = null;
      markProgrammatic(350);
      map.zoomIn();
    },
    zoomOut() {
      const map = mapRef.current;
      onUserInteractRef.current?.();
      if (!map) return;
      cancelPendingMapAnimations(map);
      promptTargetViewRef.current = null;
      markProgrammatic(350);
      map.zoomOut();
    },
    fitBoundsToPlots(fallbackHypo = null) {
      const map = mapRef.current;
      if (!map) return;

      const coords: L.LatLngExpression[] = [];
      const mode = displayModeRef.current;
      const includeIcons = mode === "icons" || mode === "both";
      const includeFills = mode === "prefecture" || mode === "both";
      const hasActiveFills = mode !== "icons" && activePrefCodesRef.current.size > 0;

      if (includeIcons || !hasActiveFills) {
        for (const pt of lastRenderedPointsRef.current) {
          if (Math.abs(pt.lat) <= 90 && Math.abs(pt.lng) <= 180) {
            coords.push([pt.lat, pt.lng]);
          }
        }
        for (const m of intensityMarkersRef.current) {
          coords.push(m.getLatLng());
        }
      }

      let combinedBounds: L.LatLngBounds | null = coords.length ? L.latLngBounds(coords) : null;

      if (includeFills && hasActiveFills) {
        for (const code of activePrefCodesRef.current) {
          const layers = prefFillLayersByCodeRef.current.get(code);
          if (!layers) continue;
          for (const l of layers) {
            const fb = (l as L.Polygon).getBounds?.();
            if (fb && fb.isValid()) {
              if (combinedBounds) combinedBounds.extend(fb);
              else combinedBounds = L.latLngBounds(fb.getSouthWest(), fb.getNorthEast());
            }
          }
        }
      }

      if (combinedBounds && combinedBounds.isValid()) {
        const spanLat = Math.abs(combinedBounds.getNorth() - combinedBounds.getSouth());
        const spanLng = Math.abs(combinedBounds.getEast() - combinedBounds.getWest());
        if (spanLat < 0.08 && spanLng < 0.08 && coords.length <= 1) {
          const c = combinedBounds.getCenter();
          cancelPendingMapAnimations(map);
          isFlyingRef.current = true;
          markProgrammatic(1200);
          flyToLight(map, [c.lat, c.lng], 6.8, 1.0);
          return;
        }
        const pad = getResponsivePadding(map);
        cancelPendingMapAnimations(map);
        isFlyingRef.current = true;
        markProgrammatic(1200);
        flyBoundsLight(map, combinedBounds, {
          paddingTopLeft: pad.topLeft,
          paddingBottomRight: pad.bottomRight,
          maxZoom: 8.2,
          duration: 1.0,
          easeLinearity: 0.25,
        });
        return;
      }

      // 0 points fallback: safely center on epicenter if available, otherwise no-op
      const epLatLng = epicenterRef.current?.getLatLng();
      const fLat = n(fallbackHypo?.latitude);
      const fLon = n(fallbackHypo?.longitude);
      const targetLat = epLatLng?.lat ?? fLat;
      const targetLon = epLatLng?.lng ?? fLon;
      if (
        targetLat !== null &&
        targetLat !== undefined &&
        targetLon !== null &&
        targetLon !== undefined &&
        Math.abs(targetLat) <= 90 &&
        Math.abs(targetLon) <= 180
      ) {
        cancelPendingMapAnimations(map);
        promptTargetViewRef.current = null;
        isFlyingRef.current = true;
        markProgrammatic(1200);
        flyToLight(map, [targetLat, targetLon], 6.5, 1.0);
      }
    },
    fitOrExpandPromptView(options) {
      const map = mapRef.current;
      if (!map) return;
      const sz = map.getSize();
      if (!sz || sz.x < 10 || sz.y < 10) return;

      const allCoords: Array<{ lat: number; lng: number }> = [];
      for (const entry of promptMarkerMapRef.current.values()) {
        if (
          Number.isFinite(entry.lat) &&
          Number.isFinite(entry.lng) &&
          Math.abs(entry.lat) <= 90 &&
          Math.abs(entry.lng) <= 180
        ) {
          allCoords.push({ lat: entry.lat, lng: entry.lng });
        }
      }
      if (allCoords.length === 0) {
        for (const pt of lastRenderedPointsRef.current) {
          if (
            Number.isFinite(pt.lat) &&
            Number.isFinite(pt.lng) &&
            Math.abs(pt.lat) <= 90 &&
            Math.abs(pt.lng) <= 180
          ) {
            allCoords.push({ lat: pt.lat, lng: pt.lng });
          }
        }
      }
      if (allCoords.length === 0) return;

      const isFollowup = Boolean(options?.isFollowup);
      const rawPad = getResponsivePadding(map);
      const addedCoords = newlyAddedPromptCoordsRef.current;

      const tv = isFlyingRef.current ? promptTargetViewRef.current : null;
      const addedScreenPoints: Array<{ x: number; y: number }> = [];
      if (isFollowup && addedCoords.length > 0) {
        if (tv) {
          const targetCenterPx = map.project(tv.center, tv.zoom);
          const halfW = sz.x / 2;
          const halfH = sz.y / 2;
          for (const c of addedCoords) {
            const p = map.project([c.lat, c.lng], tv.zoom);
            addedScreenPoints.push({
              x: p.x - targetCenterPx.x + halfW,
              y: p.y - targetCenterPx.y + halfH,
            });
          }
        } else {
          for (const c of addedCoords) {
            const p = map.latLngToContainerPoint([c.lat, c.lng]);
            addedScreenPoints.push({ x: p.x, y: p.y });
          }
        }
      }

      const curGeoBoundsObj =
        !tv && isFollowup
          ? (() => {
              const b = map.getBounds();
              return {
                south: b.getSouth(),
                west: b.getWest(),
                north: b.getNorth(),
                east: b.getEast(),
              };
            })()
          : null;

      const evalRes = evaluatePromptViewportFollowup({
        allCoords,
        addedCoords,
        isFollowup,
        viewportSize: { x: sz.x, y: sz.y },
        responsivePadding: rawPad,
        addedScreenPoints,
        currentGeoBounds: curGeoBoundsObj,
      });

      if (!evalRes.shouldMove || !evalRes.bounds) return;

      const combinedBounds = L.latLngBounds(
        [evalRes.bounds.south, evalRes.bounds.west],
        [evalRes.bounds.north, evalRes.bounds.east]
      );
      if (!combinedBounds.isValid()) return;

      const [tlX, tlY] = evalRes.fitPadding.topLeft;
      const [brX, brY] = evalRes.fitPadding.bottomRight;
      const boundsZoom = map.getBoundsZoom(
        combinedBounds,
        false,
        L.point(tlX + brX, tlY + brY)
      );
      const targetZoom = Math.max(
        map.getMinZoom(),
        Math.min(evalRes.maxZoom, Number.isFinite(boundsZoom) ? boundsZoom : evalRes.maxZoom)
      );
      const padOffset = L.point(brX - tlX, brY - tlY).divideBy(2);
      const swPt = map.project(combinedBounds.getSouthWest(), targetZoom);
      const nePt = map.project(combinedBounds.getNorthEast(), targetZoom);
      const targetCenter = map.unproject(swPt.add(nePt).divideBy(2).add(padOffset), targetZoom);

      const curCenter = map.getCenter();
      const curZoom = map.getZoom();
      if (
        !isFlyingRef.current &&
        Math.abs(curCenter.lat - targetCenter.lat) < 0.002 &&
        Math.abs(curCenter.lng - targetCenter.lng) < 0.002 &&
        Math.abs(curZoom - targetZoom) < 0.03
      ) {
        return;
      }

      cancelPendingMapAnimations(map);
      promptTargetViewRef.current = { center: targetCenter, zoom: targetZoom };
      isFlyingRef.current = true;
      markProgrammatic(1100);
      flyToLight(map, [targetCenter.lat, targetCenter.lng], targetZoom, 0.75);
    },
    centerOnEpicenter(lat, lon, waveRadiusKm = null) {
      const map = mapRef.current;
      if (!map) return false;
      if (
        lat === null ||
        lon === null ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        Math.abs(lat) > 90 ||
        Math.abs(lon) > 180
      ) {
        return false;
      }

      let activeWaveKm = waveRadiusKm;
      if (activeWaveKm === null) {
        let maxR = 0;
        for (const w of wavesRef.current.values()) {
          maxR = Math.max(maxR, w.pRadiusKm || 0, w.sRadiusKm || 0);
        }
        if (maxR > 0) activeWaveKm = maxR;
      }

      // Include nearby forecast/observed plots around epicenter (up to ~350km) and active P/S wave reach (up to ~280km)
      const b = L.latLngBounds([[lat, lon]]);
      const degPerKmLat = 1 / 111.32;
      const cosLat = Math.max(0.25, Math.cos((lat * Math.PI) / 180));
      const degPerKmLon = degPerKmLat / cosLat;

      const waveR = Math.min(280, Math.max(55, activeWaveKm ?? 80));
      b.extend([lat + waveR * degPerKmLat, lon + waveR * degPerKmLon]);
      b.extend([lat - waveR * degPerKmLat, lon - waveR * degPerKmLon]);

      for (const pt of lastRenderedPointsRef.current) {
        if (pt.scale >= 30) {
          const d = distanceKm({ lat, lng: lon }, { lat: pt.lat, lng: pt.lng });
          if (d <= 320) b.extend([pt.lat, pt.lng]);
        }
      }

      const pad = getResponsivePadding(map);
      cancelPendingMapAnimations(map);
      markProgrammatic(400);
      map.fitBounds(b, {
        paddingTopLeft: pad.topLeft,
        paddingBottomRight: pad.bottomRight,
        maxZoom: 7.2,
        animate: true,
        duration: 0.2,
      });
      return true;
    },
    optimizeEewView({ lat, lon, isInitial, waveRadiusKm }) {
      const map = mapRef.current;
      if (
        !map ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        Math.abs(lat) > 90 ||
        Math.abs(lon) > 180
      ) {
        return;
      }

      let activeWaveKm = waveRadiusKm ?? null;
      if (activeWaveKm === null) {
        let maxR = 0;
        for (const w of wavesRef.current.values()) {
          maxR = Math.max(maxR, w.pRadiusKm || 0, w.sRadiusKm || 0);
        }
        if (maxR > 0) activeWaveKm = maxR;
      }

      const b = L.latLngBounds([[lat, lon]]);
      const degPerKmLat = 1 / 111.32;
      const cosLat = Math.max(0.25, Math.cos((lat * Math.PI) / 180));
      const degPerKmLon = degPerKmLat / cosLat;

      // Include P/S wave reach capped so follow-up waves keep regional focus rather than jumping nationwide
      const cappedWaveKm = Math.min(360, Math.max(75, activeWaveKm ?? 95));
      b.extend([lat + cappedWaveKm * degPerKmLat, lon + cappedWaveKm * degPerKmLon]);
      b.extend([lat - cappedWaveKm * degPerKmLat, lon - cappedWaveKm * degPerKmLon]);

      let maxPointKm = cappedWaveKm;
      for (const pt of lastRenderedPointsRef.current) {
        if (pt.scale >= 20) {
          const d = distanceKm({ lat, lng: lon }, { lat: pt.lat, lng: pt.lng });
          if (d <= 550) {
            b.extend([pt.lat, pt.lng]);
            if (d > maxPointKm) maxPointKm = d;
          }
        }
      }

      const pad = getResponsivePadding(map);

      if (isInitial || lastEewOptimizeSpanKmRef.current === null) {
        lastEewOptimizeSpanKmRef.current = maxPointKm;
        cancelPendingMapAnimations(map);
        markProgrammatic(400);
        map.fitBounds(b, {
          paddingTopLeft: pad.topLeft,
          paddingBottomRight: pad.bottomRight,
          maxZoom: 6.8,
          animate: true,
          duration: 0.2,
        });
        return;
      }

      // Hysteresis on follow-up updates: avoid constant jittering on minor updates
      const curBounds = map.getBounds();
      const innerBounds = curBounds.pad(-0.08);
      const centerDistKm = distanceKm(curBounds.getCenter(), { lat, lng: lon });
      const prevSpanKm = lastEewOptimizeSpanKmRef.current;
      const expandedOutside = !innerBounds.contains(b);
      const significantlyShrunk = maxPointKm < prevSpanKm * 0.55 && prevSpanKm - maxPointKm > 90;
      const epicenterMovedFar = centerDistKm > 45 && !innerBounds.contains([lat, lon]);

      if (expandedOutside || significantlyShrunk || epicenterMovedFar) {
        lastEewOptimizeSpanKmRef.current = maxPointKm;
        cancelPendingMapAnimations(map);
        markProgrammatic(400);
        map.fitBounds(b, {
          paddingTopLeft: pad.topLeft,
          paddingBottomRight: pad.bottomRight,
          maxZoom: 6.8,
          animate: true,
          duration: 0.2,
        });
      }
    },
    renderPromptMarkers(points, hypo, registry, showAreaMarkers, options) {
      const incremental = Boolean(options?.incremental) && lastRenderModeRef.current === "prompt";
      if (!incremental) {
        clearIntensityInternal(true, Boolean(options?.preservePopup));
      } else {
        if (stationLayerRef.current) {
          stationLayerRef.current.setItems([], false);
        }
      }
      areaMarkersVisibleFlagRef.current = showAreaMarkers;
      lastSourceKindRef.current = "observed";
      lastRenderModeRef.current = "prompt";
      const map = mapRef.current;
      if (!map) return 0;

      const rawRows = (Array.isArray(points) ? points : [])
        .filter((p) => p && typeof p === "object")
        .map((p) => ({
          addr: String(p.addr || p.name || p.region || p.pref || ""),
          scale: scaleValue(p.scale ?? p.scaleTo ?? p.maxScale),
          source: p,
        }))
        .filter((p) => p.addr && p.scale !== null && p.scale >= 10);

      const dedupedRows = new Map<
        string,
        { key: string; addr: string; scale: number; source: QuakePoint }
      >();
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
      const orderedRows = Array.from(dedupedRows.values()).sort(
        (a, b) => (a.scale || 0) - (b.scale || 0)
      );

      const markerMap = promptMarkerMapRef.current;
      const addedCoords: Array<{ lat: number; lng: number }> = [];

      let idx = 0;
      for (const row of orderedRows) {
        idx++;
        const existing = markerMap.get(row.key);
        if (incremental && existing) {
          if (row.scale !== existing.scale) {
            const nextScale = row.scale;
            const updatedPt: RenderedStationPoint = { ...existing.point, scale: nextScale };
            const icon = L.divIcon({
              className: "scale-prompt-icon",
              html: `<span class="intensity-square i${nextScale}">${scaleGlyphHtml(nextScale)}</span>`,
              iconSize: [38, 38],
              iconAnchor: [19, 19],
            });
            existing.marker.setIcon(icon);
            existing.marker.setZIndexOffset(1000 + nextScale * 10);
            existing.marker.unbindPopup();
            existing.marker.bindPopup(buildStationPopupElement(updatedPt));
            existing.scale = nextScale;
            existing.point = updatedPt;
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
          ? resolveJmaAreaCentroid(
              row.source.areaCode ?? (row.source as any).code,
              row.source.area || row.addr,
              row.source.pref
            )
          : null;
        const lat = pos?.lat ?? areaFallback?.lat ?? n(hypo?.latitude);
        const lon = pos?.lon ?? areaFallback?.lon ?? n(hypo?.longitude);
        const sc = row.scale;
        const precision = pos?.precision ?? (areaFallback ? "area" : undefined);
        const meta = resolvePointLocationMeta(
          {
            ...row.source,
            areaCode: row.source.areaCode || areaFallback?.code,
            addr: row.addr,
            isArea: true,
          },
          registry,
          featuresRef.current,
          lat !== null && lon !== null ? { lat, lng: lon, precision } : undefined
        );

        const renderedPt: RenderedStationPoint = {
          lat: lat ?? 36.2,
          lng: lon ?? 137.5,
          scale: sc,
          addr: row.addr,
          pref: meta.pref || undefined,
          city: meta.city || undefined,
          areaCode: meta.areaCode || undefined,
          areaName: meta.areaName || undefined,
          kind: "observed",
        };
        if (lat !== null && lon !== null) {
          const icon = L.divIcon({
            className: "scale-prompt-icon",
            html: `<span class="intensity-square i${sc}">${scaleGlyphHtml(sc)}</span>`,
            iconSize: [38, 38],
            iconAnchor: [19, 19],
          });
          const marker = L.marker([lat, lon], {
            pane: "markerPane",
            icon,
            keyboard: false,
            zIndexOffset: 1000 + sc * 10,
          });
          marker.bindPopup(buildStationPopupElement(renderedPt));
          markerMap.set(row.key, { marker, scale: sc, lat, lng: lon, point: renderedPt });
          addedCoords.push({ lat, lng: lon });
        }
      }

      if (incremental) {
        // Delete markers for areas absent from the authoritative
        // follow-up set (ghost-area removal).
        for (const [key, entry] of Array.from(markerMap.entries())) {
          if (!dedupedRows.has(key)) {
            entry.marker.off();
            entry.marker.unbindPopup();
            if (map.hasLayer(entry.marker)) map.removeLayer(entry.marker);
            markerMap.delete(key);
          }
        }
      }

      newlyAddedPromptCoordsRef.current = addedCoords;

      const nextMarkers: L.Marker[] = [];
      const collectedPoints: RenderedStationPoint[] = [];
      for (const entry of markerMap.values()) {
        nextMarkers.push(entry.marker);
        collectedPoints.push(entry.point);
      }
      intensityMarkersRef.current = nextMarkers;
      lastRenderedPointsRef.current = collectedPoints;
      prefSummariesRef.current = aggregateRegionIntensities(collectedPoints, "observed");
      updatePrefFillStyles();
      syncPromptMarkerVisibility();

      return intensityMarkersRef.current.length;
    },
    renderStationPoints(points, registry, options) {
      const incremental = Boolean(options?.incremental) && lastRenderModeRef.current === "detail";
      if (!incremental) {
        clearIntensityInternal(true, Boolean(options?.preservePopup));
      } else {
        clearPromptMarkersOnly();
      }
      lastSourceKindRef.current = "observed";
      lastRenderModeRef.current = "detail";
      const valid: RenderedStationPoint[] = [];
      let exact = 0;

      (Array.isArray(points) ? points : []).forEach((p, i) => {
        if (!p || typeof p !== "object") return;
        const sc = scaleValue(p.scale);
        if (sc === null || sc < 10) return;
        const pos = resolvePointPosition(
          p,
          i,
          registry,
          featuresRef.current,
          prefBoundsCacheRef.current,
          prefPointCacheRef.current,
          featureLayersRef.current
        );
        if (!pos) return;
        if (pos.precision === "exact") exact++;
        const meta = resolvePointLocationMeta(p, registry, featuresRef.current, {
          lat: pos.lat,
          lng: pos.lon,
          precision: pos.precision,
        });
        valid.push({
          lat: pos.lat,
          lng: pos.lon,
          scale: sc,
          addr: p.addr || p.pref || "観測点",
          pref: meta.pref || undefined,
          city: meta.city || undefined,
          areaCode: meta.areaCode || undefined,
          areaName: meta.areaName || undefined,
          kind: "observed",
        });
      });

      const finalStations = mergeRenderedStationPoints(
        lastRenderedPointsRef.current,
        valid,
        incremental
      );

      finalStations.sort((a, b) => a.scale - b.scale);
      lastRenderedPointsRef.current = finalStations;
      prefSummariesRef.current = aggregateRegionIntensities(finalStations, "observed");
      updatePrefFillStyles();

      const total = renderStationCanvas(finalStations);
      return { total, exact };
    },
    renderEewZones(zones, hypocenter, fallbackScale, expandAllAreas, registry, options) {
      clearIntensityInternal(true, Boolean(options?.preservePopup));
      clearPromptMarkersOnly();
      lastSourceKindRef.current = "predicted";
      lastRenderModeRef.current = "eew";
      const cap = concreteScaleValue(fallbackScale);
      const eewPoints: RenderedStationPoint[] = [];
      const officialByAreaKey = new Map<string, { point: RenderedStationPoint; rawName: string }>();
      const officialByCode = new Map<string, number>();
      const officialByPrefName = new Map<string, number>();
      const officialByName = new Map<string, number>();

      // Stage 1: Raw zones count
      const safeZones = Array.isArray(zones) ? zones : [];
      const rawCount = safeZones.length;
      let coordSuccess = 0;
      let coordFail = 0;
      let validCoordCount = 0;
      let officialBeforeDedupeCount = 0;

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
            addr: name,
            pref: z.pref,
            areaCode: explicitZoneCode || undefined,
            latitude: z.latitude ?? z.lat,
            longitude: z.longitude ?? z.lon ?? z.lng,
            isArea: true,
          },
          idx,
          registry,
          featuresRef.current,
          prefBoundsCacheRef.current,
          prefPointCacheRef.current,
          featureLayersRef.current
        );
        if (!pos) {
          coordFail++;
          return;
        }
        coordSuccess++;
        if (Math.abs(pos.lat) <= 90 && Math.abs(pos.lon) <= 180) {
          validCoordCount++;
        }
        const meta = resolvePointLocationMeta(
          {
            addr: name,
            area: name,
            pref: z.pref,
            areaCode: explicitZoneCode || undefined,
            isArea: true,
          },
          registry,
          featuresRef.current,
          { lat: pos.lat, lng: pos.lon, precision: pos.precision }
        );
        const areaKey =
          subdivisionAreaIdentityKey({
            areaCode: explicitZoneCode || meta.areaCode,
            pref: meta.pref || z.pref,
            area: z.area,
            name,
            region: z.region,
          }) || `AREA_IDX:${idx}`;
        officialBeforeDedupeCount++;
        const prevOfficial = officialByAreaKey.get(areaKey);
        if (!prevOfficial || sc > prevOfficial.point.scale) officialByAreaKey.set(areaKey, {
          rawName: name,
          point: {
            lat: pos.lat,
            lng: pos.lon,
            scale: sc,
            addr: name + "（公式予想区域）",
            pref: meta.pref || undefined,
            city: meta.city || undefined,
            areaCode: meta.areaCode || undefined,
            areaName: meta.areaName || undefined,
            kind: "predicted",
          },
        });
      });

      for (const { point: ep, rawName } of officialByAreaKey.values()) {
        eewPoints.push(ep);
        if (ep.areaCode) {
          officialByCode.set(ep.areaCode, ep.scale);
        }
        if (rawName) {
          const prefKey = normalizePrefName(ep.pref || rawName) || "";
          const normRaw = norm(rawName);
          if (prefKey) officialByPrefName.set(`${prefKey}|${normRaw}`, ep.scale);
          officialByName.set(normRaw, ep.scale);
        }
      }

      const beforeDedupeCount = officialBeforeDedupeCount;
      let beforeFilterCount = eewPoints.length;

      // If hypocenter magnitude is missing/dummy (<= 1.5) AND cap is unknown (< 10 or 99/null), never synthesize nationwide grid icons
      const calcHypo =
        PUBLIC_FEATURES.gridExpansion &&
        expandAllAreas &&
        shouldInterpolateEewGrid(hypocenter, cap)
          ? resolveEewIntensityHypo(hypocenter, cap, false)
          : null;
      const calcMag = n(calcHypo?.magnitude);

      if (calcHypo && calcMag !== null && calcMag > 0 && hypocenter) {
        const arvIndex =
          registry.arvIndex ?? (registry.list.length ? buildArvSpatialIndex(registry.list) : null);
        const nextArvCount = arvIndex?.stationCount ?? 0;
        if (!eewGridRef.current) {
          eewGridRef.current = buildEEWGrid(featuresRef.current, arvIndex);
          eewGridArvCountRef.current = nextArvCount;
        } else if (eewGridArvCountRef.current !== nextArvCount) {
          attachGridStationArv(eewGridRef.current, arvIndex);
          eewGridArvCountRef.current = nextArvCount;
        }
        const hlat = n(hypocenter.latitude)!;
        const hlon = n(hypocenter.longitude)!;

        const CELL_DEG = 0.15;
        const officialBuckets = new Map<number, RenderedStationPoint[]>();
        const packBucketKey = (r: number, c: number) => (r + 1000) * 4096 + (c + 1000);
        for (const ep of eewPoints) {
          const r = Math.floor(ep.lat / CELL_DEG);
          const c = Math.floor(ep.lng / CELL_DEG);
          const bk = packBucketKey(r, c);
          let arr = officialBuckets.get(bk);
          if (!arr) {
            arr = [];
            officialBuckets.set(bk, arr);
          }
          arr.push(ep);
        }

        const gridPts = eewGridRef.current;
        for (let gi = 0; gi < gridPts.length; gi++) {
          const p = gridPts[gi];
          beforeFilterCount++;
          let sc = estimateScaleAt(calcHypo, p.lat, p.lng, cap, { arv: p.arv });
          const pPrefKey = normalizePrefName(p.resolvedPref || p.pref || "") || "";
          const off =
            (p.areaCode ? officialByCode.get(p.areaCode) : undefined) ??
            (pPrefKey ? officialByPrefName.get(`${pPrefKey}|${p.normName}`) : undefined) ??
            officialByName.get(p.normName);
          if (off !== undefined) sc = sc === null ? off : Math.max(sc, off);
          if (sc !== null && cap !== null) sc = Math.min(sc, cap);
          if (
            sc !== null &&
            cap !== null &&
            Math.abs(hlat - p.lat) <= 0.18 &&
            Math.abs(hlon - p.lng) <= 0.24 &&
            distanceKmCoords(hlat, hlon, p.lat, p.lng) <= 16 &&
            sc < cap
          ) {
            sc = cap;
          }
          if (sc !== null && sc >= 10 && sc <= 70) {
            const pr = Math.floor(p.lat / CELL_DEG);
            const pc = Math.floor(p.lng / CELL_DEG);
            let alreadyNear = false;
            for (let dr = -1; dr <= 1 && !alreadyNear; dr++) {
              const rowBase = (pr + dr + 1000) * 4096;
              for (let dc = -1; dc <= 1 && !alreadyNear; dc++) {
                const cellPts = officialBuckets.get(rowBase + (pc + dc + 1000));
                if (!cellPts) continue;
                for (let k = 0; k < cellPts.length; k++) {
                  const ep = cellPts[k];
                  if (
                    Math.abs(ep.lat - p.lat) < 0.12 &&
                    Math.abs(ep.lng - p.lng) < 0.17 &&
                    distanceKmCoords(ep.lat, ep.lng, p.lat, p.lng) < 12
                  ) {
                    alreadyNear = true;
                    break;
                  }
                }
              }
            }
            if (!alreadyNear) {
              const pt: RenderedStationPoint = {
                lat: p.lat,
                lng: p.lng,
                scale: sc,
                addr: p.estAddr,
                pref: p.resolvedPref || undefined,
                areaCode: p.resolvedCode || undefined,
                areaName: p.resolvedAreaName || undefined,
                kind: "predicted",
              };
              eewPoints.push(pt);
              const bk = packBucketKey(pr, pc);
              let arr = officialBuckets.get(bk);
              if (!arr) {
                arr = [];
                officialBuckets.set(bk, arr);
              }
              arr.push(pt);
            }
          }
        }
      }

      const afterDedupeCount = eewPoints.length;
      const afterFilterCount = eewPoints.length;

      console.info("[EarthQuake Map EEW Pipeline]", {
        "1_rawZonesCount": rawCount,
        "2_coordSuccessCount": coordSuccess,
        "3_coordFailCount": coordFail,
        "4_validCoordCount": validCoordCount,
        "5_beforeDedupeCount": beforeDedupeCount,
        "5_afterDedupeCount": afterDedupeCount,
        "6_beforeFilterCount": beforeFilterCount,
        "6_afterFilterCount": afterFilterCount,
        "7_passedToRendererCount": eewPoints.length,
        "8_actuallyDrawnCount": eewPoints.length,
      });

      eewPoints.sort((a, b) => a.scale - b.scale);
      lastRenderedPointsRef.current = eewPoints;
      prefSummariesRef.current = aggregateRegionIntensities(eewPoints, "predicted");
      updatePrefFillStyles();

      return renderStationCanvas(eewPoints);
    },
    setEpicenter(lat, lon, _name = "震源地") {
      const map = mapRef.current;
      if (!map) return;
      const valid = lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
      // 震源マーカーは生涯1つだけ使い回す。作り直しは遷移中の残像・二重表示の原因になる。
      if (!epicenterRef.current) {
        if (!valid) return;
        map.getContainer().querySelectorAll(".epicenter-icon").forEach((node) => node.remove());
        const cls = epicenterBlinkRef.current ? "epicenter-icon" : "epicenter-icon is-static";
        epicenterRef.current = L.marker([lat as number, lon as number], {
          icon: L.divIcon({
            className: cls,
            html: "<span>×</span>",
            iconSize: [38, 38],
            iconAnchor: [19, 19],
          }),
          interactive: false,
          keyboard: false,
          zIndexOffset: 2600,
        }).addTo(map);
        return;
      }
      const marker = epicenterRef.current;
      const el = marker.getElement();
      // 震源×は常に1つだけ。参照を失った旧アイコン要素が残っていれば除去する
      const container = map.getContainer();
      container.querySelectorAll(".epicenter-icon").forEach((node) => {
        if (node !== el) node.remove();
      });
      if (!valid) {
        marker.setOpacity(0);
        if (el) el.style.display = "none";
        return;
      }
      marker.setLatLng([lat as number, lon as number]);
      marker.setOpacity(1);
      if (el) {
        el.style.display = "";
        el.classList.toggle("is-static", !epicenterBlinkRef.current);
      }
    },
    clearIntensity,
    clearEventMarkers(keepWaves = false, onlyReplayWaves = false, keepEpicenter = false) {
      const map = mapRef.current;
      if (!keepEpicenter) {
        closeNonUserPopup(map);
        if (epicenterRef.current) {
          epicenterRef.current.setOpacity(0);
          const el = epicenterRef.current.getElement();
          if (el) el.style.display = "none";
        }
      }
      lastEewOptimizeSpanKmRef.current = null;
      if (!keepWaves) clearWaves(onlyReplayWaves);
    },
    addWave(key, lat, lon, depth, originTimeRaw, replay, initialElapsed = 0) {
      const map = mapRef.current;
      if (
        !map ||
        !key ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        Math.abs(lat) > 90 ||
        Math.abs(lon) > 180
      ) {
        return;
      }
      const safeDepth = Math.max(0, Math.min(700, Number.isFinite(depth) ? depth : 10));
      const nowSynced = syncedNowMs();
      const origin = replay ? Date.now() - initialElapsed * 1000 : parseJstTimeMs(originTimeRaw);
      if (!Number.isFinite(origin)) return;
      const sec = replay ? Math.max(0, initialElapsed) : Math.max(0, (nowSynced - origin) / 1000);
      const pf = travelWaveFront(safeDepth, sec, "P");
      const sf = travelWaveFront(safeDepth, sec, "S");
      const existing = wavesRef.current.get(key);
      if (existing) {
        existing.lat = lat;
        existing.lon = lon;
        existing.depth = safeDepth;
        existing.replay = replay;
        if (!replay) existing.origin = origin;
        if (replay) {
          existing.pActive = pf !== null;
          existing.sActive = sf !== null;
          existing.pRadiusKm = pf ? pf.radiusKm : 0;
          existing.sRadiusKm = sf ? sf.radiusKm : 0;
          existing.pExtrapolated = pf?.extrapolated ?? false;
          existing.sExtrapolated = sf?.extrapolated ?? false;
          drawWaveGlows();
        }
        ensureTickLoopRef.current();
        return;
      }
      wavesRef.current.set(key, {
        lat,
        lon,
        depth: safeDepth,
        origin,
        replay,
        pActive: pf !== null,
        sActive: sf !== null,
        pRadiusKm: pf ? pf.radiusKm : 0,
        sRadiusKm: sf ? sf.radiusKm : 0,
        pExtrapolated: pf?.extrapolated ?? false,
        sExtrapolated: sf?.extrapolated ?? false,
      });
      drawWaveGlows();
      ensureTickLoopRef.current();
    },
    removeWave,
    clearWaves,
    setLandCancelled(cancelled) {
      landCancelledRef.current = cancelled;
      const styles = resolveMapLayerThemeStyles(uiThemeRef.current, cancelled);
      if (areaLayerRef.current) {
        areaLayerRef.current.setStyle(styles.areaStyle);
      }
      if (naturalEarthLayerRef.current) {
        naturalEarthLayerRef.current.setStyle(styles.naturalEarthStyle);
      }
    },
    setAreaMarkersVisible(visible) {
      areaMarkersVisibleFlagRef.current = visible;
      applyDisplayModeVisibility();
    },
    syncUserMarker(_userLoc) {
      const map = mapRef.current;
      if (!map) return;
      if (userMarkerRef.current) {
        userMarkerRef.current.off();
        userMarkerRef.current.unbindPopup();
        map.removeLayer(userMarkerRef.current);
        userMarkerRef.current = null;
      }
    },
    getFeatures() {
      return featuresRef.current;
    },
    getEewGrid() {
      if (!eewGridRef.current) {
        eewGridRef.current = buildEEWGrid(featuresRef.current);
      }
      return eewGridRef.current;
    },
  }));

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const initialFraming = japanFraming(
      containerRef.current.clientWidth,
      containerRef.current.clientHeight,
      5.4,
      36.2,
    );
    const map = L.map(containerRef.current, {
      center: [initialFraming.centerLat, initialFraming.centerLon],
      zoom: initialFraming.zoom,
      minZoom: MIN_MAP_ZOOM,
      maxZoom: 11,
      zoomSnap: 0.1,
      zoomDelta: 0.5,
      zoomAnimation: true,
      fadeAnimation: false,
      markerZoomAnimation: true,
      scrollWheelZoom: true,
      wheelPxPerZoomLevel: 90,
      wheelDebounceTime: 24,
      inertia: true,
      inertiaDeceleration: 2800,
      easeLinearity: 0.22,
      bounceAtZoomLimits: false,
      preferCanvas: false,
      zoomControl: false,
      attributionControl: false,
      worldCopyJump: false,
    });
    mapRef.current = map;

    const bgLandPane = map.createPane("bgLandPane");
    bgLandPane.style.zIndex = "250";
    bgLandPane.style.pointerEvents = "none";
    bgLandPane.dataset.role = "bg-land-pane";

    const prefPane = map.createPane("prefFillPane");
    prefPane.style.zIndex = "420";
    prefPane.dataset.role = "pref-fill-pane";
    prefPane.dataset.fillCount = "0";
    prefPane.dataset.fillCodes = "";
    prefPane.dataset.fillColors = "";

    const waveCanvasPane = map.createPane("waveCanvasPane");
    waveCanvasPane.style.zIndex = "430";
    waveCanvasPane.style.pointerEvents = "none";
    waveCanvasPane.dataset.role = "wave-canvas-pane";

    const stationCanvasPane = map.createPane("stationCanvasPane");
    stationCanvasPane.style.zIndex = "460";
    stationCanvasPane.style.pointerEvents = "none";
    stationCanvasPane.dataset.role = "station-canvas-pane";

    // 背景陸地は SVG 描画。キャンバスの矩形クリップが無く、遷移中も切れ目が出ない。
    bgLandCanvasRef.current = L.svg({ pane: "bgLandPane", padding: 2.5 }).addTo(map);
    mainLandCanvasRef.current = L.svg({ pane: "overlayPane", padding: 2.5 }).addTo(map);
    prefFillCanvasRef.current = L.svg({ pane: "prefFillPane", padding: 2.5 }).addTo(map);

    let viewInReset = false;
    let isZooming = false;
    let zoomEndRaf = 0;

    const syncZoomEndNow = () => {
      zoomReadoutStore.set((0.28 * Math.pow(2, 5.5 - map.getZoom())).toFixed(2));
      if (wavesRef.current.size > 0 || !waveEmptyRef.current || waveTransformedRef.current) {
        drawWaveGlows(wavesRef.current.size === 0 && waveTransformedRef.current);
      }
      syncPromptMarkerVisibility();
    };

    const scheduleZoomEndSync = () => {
      if (zoomEndRaf) return;
      zoomEndRaf = requestAnimationFrame(() => {
        zoomEndRaf = 0;
        if (viewInReset || isZooming) return;
        const internal = map as unknown as { _animatingZoom?: boolean };
        if (internal._animatingZoom) return;
        syncZoomEndNow();
      });
    };

    const onPreReset = () => {
      viewInReset = true;
    };
    const onViewReset = () => {
      viewInReset = false;
      isZooming = false;
      isFlyingRef.current = false;
      scheduleZoomEndSync();
    };
    const onZoomStart = () => {
      isZooming = true;
      if (zoomEndRaf) {
        cancelAnimationFrame(zoomEndRaf);
        zoomEndRaf = 0;
      }
      if (Date.now() > programmaticUntilRef.current) {
        onUserInteractRef.current?.();
      }
    };
    const onZoomAnim = (ev: L.ZoomAnimEvent) => {
      updateWaveTransform(ev.center, ev.zoom);
    };
    const onZoom = (ev: L.LeafletEvent & { flyTo?: boolean }) => {
      if (ev.flyTo) isFlyingRef.current = true;
      updateWaveTransform(map.getCenter(), map.getZoom());
    };
    let moveWaveRaf = 0;
    const onMove = (ev: L.LeafletEvent & { flyTo?: boolean }) => {
      if (ev.flyTo) {
        isFlyingRef.current = true;
        return;
      }
      const internal = map as unknown as { _animatingZoom?: boolean };
      if (viewInReset || isZooming || isFlyingRef.current || internal._animatingZoom) return;
      if (wavesRef.current.size > 0 && !moveWaveRaf) {
        moveWaveRaf = requestAnimationFrame(() => {
          moveWaveRaf = 0;
          if (wavesRef.current.size > 0) drawWaveGlows();
        });
      }
    };
    const onZoomEnd = () => {
      isZooming = false;
      isFlyingRef.current = false;
      viewInReset = false;
      scheduleZoomEndSync();
    };
    const onMoveEnd = () => {
      isFlyingRef.current = false;
      promptTargetViewRef.current = null;
      viewInReset = false;
      if (!isZooming) {
        scheduleZoomEndSync();
      }
    };
    map.on("viewprereset", onPreReset);
    map.on("viewreset", onViewReset);
    map.on("zoomstart", onZoomStart);
    map.on("zoomanim", onZoomAnim);
    map.on("zoom", onZoom);
    map.on("move", onMove);
    map.on("zoomend", onZoomEnd);
    map.on("moveend", onMoveEnd);
    syncZoomEndNow();

    const el = map.getContainer();
    const onWheelInteract = () => {
        promptTargetViewRef.current = null;
      programmaticUntilRef.current = 0;
      onUserInteractRef.current?.();
    };

    const triggerUserInteract = () => {
        isZooming = false;
      isFlyingRef.current = false;
      promptTargetViewRef.current = null;
      programmaticUntilRef.current = 0;
      onUserInteractRef.current?.();
    };
    map.on("dragstart", triggerUserInteract);
    el.addEventListener("wheel", onWheelInteract, { passive: true });
    el.addEventListener("touchstart", triggerUserInteract, { passive: true });

    areaLayerRef.current = L.geoJSON(FALLBACK_POLY as GeoJSON.GeoJsonObject, {
      pane: "overlayPane",
      renderer: mainLandCanvasRef.current,
      style: resolveMapLayerThemeStyles(uiThemeRef.current, landCancelledRef.current).areaStyle,
    } as L.GeoJSONOptions).addTo(map);

    const geoAbort = new AbortController();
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
        let neFeats: GeoJSON.Feature[] = [];
        try {
          neFeats = extractTopoFeatures(neRes.value, 0.002);
        } catch {
          neFeats = [];
        }
        if (neFeats.length > 0) {
          if (naturalEarthLayerRef.current) {
            naturalEarthLayerRef.current.eachLayer((l) => l.off());
            map.removeLayer(naturalEarthLayerRef.current);
          }
          naturalEarthLayerRef.current = L.geoJSON(
            { type: "FeatureCollection", features: neFeats } as GeoJSON.GeoJsonObject,
            {
              pane: "bgLandPane",
              renderer: bgLandCanvasRef.current || undefined,
              interactive: false,
              smoothFactor: 1.2,
              style: resolveMapLayerThemeStyles(uiThemeRef.current, landCancelledRef.current)
                .naturalEarthStyle,
            } as L.GeoJSONOptions
          ).addTo(map);
        }
      }

      if (jmaRes.status === "fulfilled") {
        let feats: GeoJSON.Feature[] = [];
        try {
          feats = extractTopoFeatures(jmaRes.value, 0.0012);
        } catch {
          feats = [];
        }
        if (feats.length > 0) {
          featuresRef.current = feats;
          eewGridRef.current = null;
          eewGridArvCountRef.current = -1;
          prefBoundsCacheRef.current.clear();
          prefPointCacheRef.current.clear();
          featureLayersRef.current.clear();
          for (const list of prefFillLayersByCodeRef.current.values()) {
            for (const l of list) {
              l.off();
              l.remove();
            }
          }
          prefFillLayersByCodeRef.current.clear();
          activePrefCodesRef.current.clear();

          if (areaLayerRef.current) {
            areaLayerRef.current.eachLayer((l) => l.off());
            map.removeLayer(areaLayerRef.current);
          }
          areaLayerRef.current = L.geoJSON(
            { type: "FeatureCollection", features: feats } as GeoJSON.GeoJsonObject,
            {
              pane: "overlayPane",
              renderer: mainLandCanvasRef.current || undefined,
              smoothFactor: 1.2,
              style: resolveMapLayerThemeStyles(uiThemeRef.current, landCancelledRef.current).areaStyle,
              onEachFeature: (f, l) => {
                const code = featCode(f);
                const areaMeta = code ? JMA_AREA_BY_CODE.get(code) : null;
                const rawName = areaMeta?.name || featName(f);
                const keys = [code, norm(rawName), areaMeta ? norm(areaMeta.pref) : ""].filter(Boolean);
                for (const key of keys) {
                  if (!featureLayersRef.current.has(key)) featureLayersRef.current.set(key, []);
                  featureLayersRef.current.get(key)!.push(l);
                }
                l.on("click", (ev: L.LeafletMouseEvent) => {
                  if (stationLayerRef.current?.hitTest(ev.containerPoint)) return;
                  if (
                    code &&
                    displayModeRef.current !== "icons" &&
                    prefSummariesRef.current.has(code)
                  ) {
                    return;
                  }
                  L.DomEvent.stopPropagation(ev as unknown as Event);
                  const geoEl = document.createElement("span");
                  if (areaMeta && code) {
                    geoEl.textContent = `${areaMeta.pref} ${areaMeta.name}（${code}）`;
                  } else {
                    geoEl.textContent = rawName || "北方領土・島嶼部";
                  }
                  map.openPopup(geoEl, ev.latlng);
                });
              },
            } as L.GeoJSONOptions
          ).addTo(map);

          if (prefFillLayerRef.current) {
            prefFillLayerRef.current.clearLayers();
            map.removeLayer(prefFillLayerRef.current);
            prefFillLayerRef.current = null;
          }
          prefFillLayerRef.current = L.layerGroup().addTo(map);

          updatePrefFillStyles();
          onGeoLoadedRef.current(feats);
        }
      }
    }).catch(() => {});

    const onResize = () => {
      map.invalidateSize();
      scheduleZoomEndSync();
    };
    window.addEventListener("resize", onResize);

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

      drawWaveGlows();
      const uiIntervalMs = isReplayRunning ? 50 : 100;
      if (frameTime - lastArrivalUiAtRef.current >= uiIntervalMs) {
        lastArrivalUiAtRef.current = frameTime;
        arrivalTickStore.bump();
        const stLayer = stationLayerRef.current as any;
        if (stLayer?._hoverTooltip && stLayer?._hoverPoint && stLayer?._hoverKind === "predicted") {
          stLayer._hoverTooltip.setContent(
            buildEewHoverTooltipElement(stLayer._hoverPoint, wavesRef.current, replayElapsedRef.current)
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
      // tickRunning matters: callbacks fired from inside tick (replay
      // progress/end) can call ensureTickLoop synchronously while rafId is
      // momentarily 0, which would otherwise spawn a second parallel loop.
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
      if (zoomEndRaf) {
        cancelAnimationFrame(zoomEndRaf);
        zoomEndRaf = 0;
      }
      geoAbort.abort();
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
      el.removeEventListener("wheel", onWheelInteract);
      el.removeEventListener("touchstart", triggerUserInteract);
      map.off("viewprereset", onPreReset);
      map.off("viewreset", onViewReset);
      map.off("zoomstart", onZoomStart);
      map.off("zoomanim", onZoomAnim);
      map.off("zoom", onZoom);
      map.off("move", onMove);
      map.off("zoomend", onZoomEnd);
      map.off("moveend", onMoveEnd);
      map.off("dragstart", triggerUserInteract);
      if (stationLayerRef.current) {
        stationLayerRef.current.remove();
        stationLayerRef.current = null;
      }
      for (const m of intensityMarkersRef.current) {
        m.off();
        m.unbindPopup();
      }
      intensityMarkersRef.current = [];
      promptMarkerMapRef.current.clear();
      if (epicenterRef.current) {
        epicenterRef.current.off();
        epicenterRef.current.unbindPopup();
        epicenterRef.current = null;
      }
      if (userMarkerRef.current) {
        userMarkerRef.current.off();
        userMarkerRef.current.unbindPopup();
        userMarkerRef.current = null;
      }
      if (areaLayerRef.current) {
        areaLayerRef.current.eachLayer((l) => l.off());
        areaLayerRef.current = null;
      }
      if (naturalEarthLayerRef.current) {
        naturalEarthLayerRef.current.eachLayer((l) => l.off());
        naturalEarthLayerRef.current = null;
      }
      if (prefFillLayerRef.current) {
        prefFillLayerRef.current.clearLayers();
        prefFillLayerRef.current = null;
      }
      for (const list of prefFillLayersByCodeRef.current.values()) {
        for (const l of list) l.off();
      }
      prefFillLayersByCodeRef.current.clear();
      activePrefCodesRef.current.clear();
      featureLayersRef.current.clear();
      prefBoundsCacheRef.current.clear();
      prefPointCacheRef.current.clear();
      prefSummariesRef.current.clear();
      featuresRef.current = [];
      lastRenderedPointsRef.current = [];
      eewGridRef.current = null;
      eewGridArvCountRef.current = -1;
      bgLandCanvasRef.current = null;
      mainLandCanvasRef.current = null;
      prefFillCanvasRef.current = null;
      wavesRef.current.clear();
      waveCanvasRef.current?.remove();
      waveCanvasRef.current = null;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (replayActive) {
      ensureTickLoopRef.current();
    }
  }, [replayActive]);

  useEffect(() => {
    drawWaveGlows();
  }, [showPWave, showSWave]);

  useEffect(() => {
    applyDisplayModeVisibility();
  }, [displayMode]);

  useEffect(() => {
    const markerEl = epicenterRef.current?.getElement();
    if (markerEl) {
      markerEl.classList.toggle("is-static", !epicenterBlink);
    }
  }, [epicenterBlink]);

  useEffect(() => {
    const styles = resolveMapLayerThemeStyles(uiTheme, landCancelledRef.current);
    if (areaLayerRef.current) {
      areaLayerRef.current.setStyle(styles.areaStyle);
    }
    if (naturalEarthLayerRef.current) {
      naturalEarthLayerRef.current.setStyle(styles.naturalEarthStyle);
    }
    updatePrefFillStyles();
    stationLayerRef.current?.setTheme(uiTheme);
    drawWaveGlows();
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

