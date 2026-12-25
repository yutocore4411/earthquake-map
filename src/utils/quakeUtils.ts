import { lookupJma2001Radius, lookupJma2001Times, lookupJma2001WaveFront } from "../data/jma2001";
import {
  JMA_AREA_BY_CODE,
  JMA_AREA_CENTROIDS,
  JMA_SUBDIVISION_AREAS,
  resolveJmaAreaByCode,
  resolveJmaAreaCentroid,
  resolveJmaAreaCode,
  validateJmaAreaCodeName,
} from "../data/jmaAreas";
import { AREA_REF, FALLBACK_POLY } from "../data/pastEvents";
import type {
  AnomalyIssue,
  CentroidEntry,
  EewEntry,
  EewGroup,
  EventInfoType,
  FieldConflict,
  IntensitySourceKind,
  PastEvent,
  QuakeEvent,
  QuakeHypocenter,
  QuakePoint,
  RegionIntensitySummary,
  RenderedStationPoint,
  StationEntry,
  StationRegistry,
  UiTheme,
  UserLocation,
} from "../types/quake";
import {
  buildArvSpatialIndex,
  buildPacketKey,
  canonicalEventKey,
  isStrongCanonicalKey,
  classifyEewAnnouncementCore,
  computeJmaInstrumentalIntensityCore,
  cullOverlappingScreenLabels,
  detectEewAccuracyInfo,
  detectEewStationCount,
  detectFieldConflicts,
  distKm,
  extractAnnouncedMs,
  extractExplicitEventId,
  extractInfoType,
  extractOriginMs,
  extractSerialNum,
  hasGeoCorroboration,
  instrumentalIntensityToScale,
  isGenericHypoName,
  isTestOrTrainingTelegram,
  isWithinOneScaleStep,
  lookupNearestStationArv,
  matchesLiveEewForConfirmedTransition,
  mergeConflicts,
  mergeTsunamiInfo,
  normalizeIncomingEvent,
  normalizeTsunamiNoticeText,
  normText,
  resolveNormalizedTsunamiPair,
  resolveSameEarthquake,
  sameRegionName,
  scaleToMinInstrumentalIntensity,
  tsunamiNoticeFromDomestic,
  type ArvSpatialIndex,
  type EewAnnouncementInput,
  type EewAnnouncementResult,
  type EewFaultType,
} from "./eventManager";
import { syncedNowMs } from "./clockSync";
import { PUBLIC_FEATURES } from "../publicMode";

export {
  buildArvSpatialIndex,
  cullOverlappingScreenLabels,
  detectEewStationCount,
  instrumentalIntensityToScale,
  isWithinOneScaleStep,
  lookupNearestStationArv,
  matchesLiveEewForConfirmedTransition,
  mergeTsunamiInfo,
  normalizeTsunamiNoticeText,
  resolveNormalizedTsunamiPair,
  scaleToMinInstrumentalIntensity,
  tsunamiNoticeFromDomestic,
  type ArvSpatialIndex,
  type EewAnnouncementInput,
  type EewAnnouncementResult,
  type EewFaultType,
};

export const scaleColors: Record<number, string> = {
  10: "#526dce",
  20: "#56c2d4",
  30: "#49bf55",
  40: "#ded914",
  45: "#f5b018",
  46: "#f5b018",
  50: "#e65c00",
  55: "#9b3cb8",
  60: "#d92678",
  70: "#e32121",
};

export function n(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const raw = v.normalize("NFKC").trim().replace(/[−ー－]/g, "-");
  if (!raw) return null;
  // Strict numeric token only: blank/missing/array/object values must stay
  // missing (never 0), trailing junk is rejected, and hemisphere suffixes
  // carry their sign (35S -> -35, 139W -> -139).
  const m = raw.match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([NSEW])?$/i);
  if (!m) return null;
  let x = Number(m[1]);
  if (!Number.isFinite(x)) return null;
  const hemi = (m[2] || "").toUpperCase();
  if (hemi === "S" || hemi === "W") x = -Math.abs(x);
  if (hemi === "N" || hemi === "E") x = Math.abs(x);
  return x;
}

export function parseBooleanLike(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v === 1 ? true : v === 0 ? false : null;
  if (typeof v !== "string") return null;
  const t = v.normalize("NFKC").trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(t)) return true;
  if (["false", "0", "no", "n", "off", ""].includes(t)) return false;
  return null;
}

export function scaleValue(v: unknown): number | null {
  const normalized = String(v ?? "")
    .normalize("NFKC")
    .trim()
    .replace(/[−ー－]/g, "-")
    .replace(/震度/g, "");
  if (/^5弱(?:\(未入電\)|以上未入電|未入電)$/.test(normalized)) return 46;
  const raw = normalized.replace(/[以上程度]/g, "");
  const names: Record<string, number> = {
    "1": 10,
    "2": 20,
    "3": 30,
    "4": 40,
    "5弱": 45,
    "5-": 45,
    "5強": 50,
    "5+": 50,
    "6弱": 55,
    "6-": 55,
    "6強": 60,
    "6+": 60,
    "7": 70,
  };
  if (Object.hasOwn(names, raw)) return names[raw];
  const value = n(v);
  if (value === null || !Number.isInteger(value)) return null;
  if (value >= 10 && value <= 70 && (value % 5 === 0 || value === 46)) return value;
  return value >= 1 && value <= 4 ? value * 10 : null;
}

export function concreteScaleValue(v: unknown): number | null {
  const sc = scaleValue(v);
  return sc !== null && sc >= 10 && sc <= 70 ? sc : null;
}

export function isOverScaleToken(v: unknown): boolean {
  if (v === 99) return true;
  if (typeof v !== "string" && typeof v !== "number") return false;
  const s = String(v).normalize("NFKC").trim();
  return s === "99" || s === "over" || s === "程度以上";
}

export function resolveRangeUpperScale(fromVal: unknown, toVal: unknown): number | null {
  const fromScale = concreteScaleValue(fromVal);
  if (isOverScaleToken(toVal)) return fromScale;
  const toScale = concreteScaleValue(toVal);
  if (fromScale !== null && toScale !== null) return Math.max(fromScale, toScale);
  return toScale ?? fromScale;
}

export function scaleName(v: unknown): string {
  const map: Record<number, string> = {
    0: "震度0",
    10: "震度1",
    20: "震度2",
    30: "震度3",
    40: "震度4",
    45: "震度5弱",
    46: "震度5弱以上",
    50: "震度5強",
    55: "震度6弱",
    60: "震度6強",
    70: "震度7",
    99: "程度以上",
    [-1]: "不明",
  };
  const key = n(v);
  return key !== null && map[key] ? map[key] : "不明";
}

export function formatEewMaxIntensityText(
  maxScale: number | null | undefined,
  maxLabel?: string | null
): string {
  if (maxLabel === "観測震度なし") return "なし";
  const concrete = concreteScaleValue(maxScale);
  if (concrete === null) return "不明";
  return scaleName(concrete)
    .replace(/^震度/, "")
    .replace(/([56])(弱|強)/, "$1 $2");
}

export function scaleDigit(v: unknown): string {
  const map: Record<number, string> = {
    10: "1",
    20: "2",
    30: "3",
    40: "4",
    45: "5",
    46: "5",
    50: "5",
    55: "6",
    60: "6",
    70: "7",
  };
  const key = n(v);
  return key !== null && map[key] ? map[key] : "?";
}

export function qmShortScale(v: unknown): string {
  const map: Record<number, string> = {
    10: "01",
    20: "02",
    30: "03",
    40: "04",
    45: "5-",
    46: "5-",
    50: "5+",
    55: "6-",
    60: "6+",
    70: "07",
  };
  const key = n(v);
  return key !== null && map[key] ? map[key] : "--";
}

export function scaleGlyphHtml(v: unknown): string {
  const s = n(v);
  const d = scaleDigit(s);
  if (s === 45 || s === 46 || s === 55) return `<span class="sg-wrap sg-under">${d}</span>`;
  if (s === 50 || s === 60) return `<span class="sg-wrap sg-over">${d}</span>`;
  return `<span class="sg-wrap">${d}</span>`;
}

const VARIANT_KANJI_MAP: Record<string, string> = {
  龍: "竜",
  櫻: "桜",
  澤: "沢",
  濱: "浜",
  髙: "高",
  﨑: "崎",
  邊: "辺",
  邉: "辺",
  齋: "斎",
  齊: "斉",
  嶋: "島",
  廣: "広",
  國: "国",
  縣: "県",
  會: "会",
  學: "学",
  榮: "栄",
  鹽: "塩",
  瀧: "滝",
  瀨: "瀬",
  眞: "真",
  黑: "黒",
  龜: "亀",
  稻: "稲",
  穗: "穂",
  檜: "桧",
  關: "関",
  萬: "万",
  豐: "豊",
  壽: "寿",
  條: "条",
  體: "体",
  鐵: "鉄",
  與: "与",
  巖: "岩",
  鷗: "鴎",
  麴: "麹",
  壓: "圧",
  驛: "駅",
  舊: "旧",
  灣: "湾",
  峽: "峡",
  嶽: "岳",
  峯: "峰",
  淨: "浄",
  淺: "浅",
  滿: "満",
  溪: "渓",
  澁: "渋",
  濕: "湿",
  總: "総",
  莊: "荘",
  藝: "芸",
  藥: "薬",
  藏: "蔵",
  靜: "静",
  區: "区",
  氣: "気",
  廳: "庁",
  臺: "台",
  當: "当",
  彌: "弥",
  堯: "尭",
  遙: "遥",
  槇: "槙",
};

const VARIANT_KANJI_RE = new RegExp(`[${Object.keys(VARIANT_KANJI_MAP).join("")}]`, "g");

export function norm(s: unknown): string {
  return String(s || "")
    .normalize("NFKC")
    .replace(/[\s　]/g, "")
    .replace(/ヶ/g, "ケ");
}

export function normStationName(s: unknown): string {
  return norm(s).replace(/[＊*]/g, "");
}

export function normStationRelaxed(s: unknown, stripParens = true): string {
  let out = normStationName(s)
    .replace(/ヵ/g, "カ")
    .replace(/[−ー－]/g, "-")
    .replace(VARIANT_KANJI_RE, (ch) => VARIANT_KANJI_MAP[ch] || ch);
  if (stripParens) {
    out = out.replace(/\([^)]*\)/g, "");
  }
  return out;
}

export function idOf(d?: Partial<QuakeEvent> | null): string {
  if (!d) return "";
  const explicitId = typeof d.id === "string" ? d.id.trim() : "";
  if (explicitId) return explicitId;
  const t = String(
    d.earthquake?.originTime || d.earthquake?.time || d.issue?.time || d.time || ""
  ).trim();
  const h = d.earthquake?.hypocenter;
  const hypoName = String(h?.name || "").trim();
  const lat =
    h?.latitude !== null && h?.latitude !== undefined && String(h.latitude).trim() !== ""
      ? String(h.latitude).trim()
      : "";
  const lon =
    h?.longitude !== null && h?.longitude !== undefined && String(h.longitude).trim() !== ""
      ? String(h.longitude).trim()
      : "";
  const mag =
    h?.magnitude !== null && h?.magnitude !== undefined && String(h.magnitude).trim() !== ""
      ? String(h.magnitude).trim()
      : "";
  const parts = [t, hypoName, lat, lon, mag].filter(Boolean);
  // A single field (time only / name only / magnitude only ...) is not an
  // identity: require a corroborating combination.
  const hasCoords = Boolean(lat && lon);
  const strongCombo =
    (Boolean(t) && Boolean(hypoName)) ||
    (Boolean(t) && hasCoords) ||
    (Boolean(hypoName) && hasCoords) ||
    (Boolean(t) && Boolean(mag) && (Boolean(lat) || Boolean(lon)));
  if (!strongCombo || parts.length < 2) return "";
  return parts.join("_");
}

export function parseJstTimeMs(raw: unknown): number {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (!s) return NaN;
  if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(s)) return Date.parse(s);
  const m = s.match(
    /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?/
  );
  if (m) {
    const pad = (x: string) => String(x).padStart(2, "0");
    const msPart = m[7] ? `.${m[7].padEnd(3, "0")}` : "";
    return Date.parse(
      `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${m[5]}:${m[6] || "00"}${msPart}+09:00`
    );
  }
  const dOnly = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (dOnly) {
    const pad = (x: string) => String(x).padStart(2, "0");
    return Date.parse(`${dOnly[1]}-${pad(dOnly[2])}-${pad(dOnly[3])}T00:00:00+09:00`);
  }
  return Date.parse(s);
}

export function formatJstDateTime(ms: number): string {
  const jst = new Date((Number.isFinite(ms) ? ms : Date.now()) + 9 * 3600_000);
  const p = (v: number) => String(v).padStart(2, "0");
  return `${jst.getUTCFullYear()}/${p(jst.getUTCMonth() + 1)}/${p(jst.getUTCDate())} ${p(
    jst.getUTCHours()
  )}:${p(jst.getUTCMinutes())}:${p(jst.getUTCSeconds())}`;
}

export function formatJstTime(ms: number): string {
  if (!Number.isFinite(ms)) return "--:--:--";
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

export function reportLabelOf({
  serial,
  isFinal,
  cancelled,
}: {
  serial?: string | number;
  isFinal?: boolean;
  cancelled?: boolean;
}): string {
  if (cancelled) return "取消";
  if (isFinal) return "最終報";
  if (serial !== undefined && serial !== null && String(serial) !== "") return `第${serial}報`;
  return "速報";
}

export function hashStr(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

const DEG_TO_RAD = Math.PI / 180;

export function distanceKmCoords(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;
  const dLat = rLat2 - rLat1;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const sinDLat = Math.sin(dLat * 0.5);
  const sinDLng = Math.sin(dLng * 0.5);
  const q = sinDLat * sinDLat + Math.cos(rLat1) * Math.cos(rLat2) * sinDLng * sinDLng;
  return 12742 * Math.atan2(Math.sqrt(q), Math.sqrt(Math.max(0, 1 - q)));
}

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  return distanceKmCoords(a.lat, a.lng, b.lat, b.lng);
}

export function cityNameOf(addr?: string): string {
  const s = String(addr || "").trim();
  if (!s) return "";
  const m = s.match(
    /^(?:(?:四日市|廿日市)市|(?:[^\s　]{1,8}?市[^\s　]{1,6}?区)|(?:[^\s　]{1,6}?郡[^\s　]{1,6}?[町村])|(?:[^\s　]{1,8}?(?:区|市|町|村)))/
  );
  return m ? m[0] : s;
}

export function shortOriginTime(raw?: string): string {
  const s = String(raw ?? "").trim();
  if (!s || s === "NaN" || s === "undefined" || s === "null" || s === "不明") return "--";
  if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = parseJstTimeMs(s);
    if (Number.isFinite(ms)) {
      const jst = new Date(ms + 9 * 3600_000);
      const p = (v: number) => String(v).padStart(2, "0");
      return `${p(jst.getUTCHours())}:${p(jst.getUTCMinutes())}:${p(jst.getUTCSeconds())}`;
    }
  }
  const m = s.match(/(\d{2}:\d{2}:\d{2})/);
  if (m) return m[1];
  const hm = s.match(/(\d{1,2}:\d{2})/);
  return hm ? hm[1] : s;
}

export function hmOf(raw?: string): string {
  const s = String(raw ?? "").trim();
  if (!s || s === "NaN" || s === "undefined" || s === "null") return "--:--";
  if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = parseJstTimeMs(s);
    if (Number.isFinite(ms)) {
      const jst = new Date(ms + 9 * 3600_000);
      const p = (v: number) => String(v).padStart(2, "0");
      return `${p(jst.getUTCHours())}:${p(jst.getUTCMinutes())}`;
    }
  }
  const m = s.match(/(\d{1,2}:\d{2})/);
  return m ? m[1].padStart(5, "0") : "--:--";
}

export function jpDateOf(raw?: string, offsetDays = 0): string {
  const s = String(raw ?? "").trim();
  if (!s) return "地震情報";
  if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = parseJstTimeMs(s);
    if (Number.isFinite(ms)) {
      const jst = new Date(ms + 9 * 3600_000 + offsetDays * 86_400_000);
      return `${jst.getUTCFullYear()}年${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日`;
    }
  }
  const m = s.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (!m) return "地震情報";
  const utcMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + offsetDays);
  if (!Number.isFinite(utcMs)) return "地震情報";
  const d = new Date(utcMs);
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
}

export function formatJstYmdHm(raw?: string, fallback = "--/-- --:--"): string {
  const s = String(raw ?? "").trim();
  if (!s || s === "NaN" || s === "undefined" || s === "null" || s === "不明") return fallback;
  const p = (v: number) => String(v).padStart(2, "0");
  if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = parseJstTimeMs(s);
    if (Number.isFinite(ms)) {
      const jst = new Date(ms + 9 * 3600_000);
      return `${jst.getUTCFullYear()}/${p(jst.getUTCMonth() + 1)}/${p(jst.getUTCDate())} ${p(
        jst.getUTCHours()
      )}:${p(jst.getUTCMinutes())}`;
    }
  }
  const m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2}))?/);
  if (m) {
    const ymd = `${m[1]}/${p(Number(m[2]))}/${p(Number(m[3]))}`;
    return m[4] !== undefined && m[5] !== undefined
      ? `${ymd} ${p(Number(m[4]))}:${p(Number(m[5]))}`
      : ymd;
  }
  const ms = parseJstTimeMs(s);
  if (Number.isFinite(ms)) {
    const jst = new Date(ms + 9 * 3600_000);
    return `${jst.getUTCFullYear()}/${p(jst.getUTCMonth() + 1)}/${p(jst.getUTCDate())} ${p(
      jst.getUTCHours()
    )}:${p(jst.getUTCMinutes())}`;
  }
  return s.slice(0, 16).replace(/-/g, "/").replace("T", " ");
}

export function resolveAdjacentDateStep(
  orderedDates: ReadonlyArray<string>,
  currentDate: string | null | undefined,
  direction: "prev" | "next"
): string | null {
  if (!orderedDates.length) return null;
  const idx = currentDate ? orderedDates.indexOf(currentDate) : -1;
  if (direction === "prev") {
    if (idx < 0) return orderedDates.length > 1 ? orderedDates[1] : null;
    return idx + 1 < orderedDates.length ? orderedDates[idx + 1] : null;
  }
  if (idx <= 0) return null;
  return orderedDates[idx - 1];
}

export function tsunamiTextOf(data?: QuakeEvent | null): string {
  const eq = data?.earthquake;
  if (!eq) return "";
  const pair = resolveNormalizedTsunamiPair(eq.domesticTsunami, eq.tsunamiNotice);
  return pair.tsunamiNotice || tsunamiNoticeFromDomestic(pair.domesticTsunami);
}

export function recentEnough(data?: QuakeEvent | null): boolean {
  if (!data) return false;
  const t = parseJstTimeMs(data.earthquake?.originTime || data.earthquake?.time || data.time);
  const now = syncedNowMs();
  return Number.isFinite(t) && now - t < 20 * 60 * 1000 && now - t > -30000;
}

export function travel(depth: number, seconds: number, phase: "P" | "S"): number | null {
  if (!Number.isFinite(seconds) || !(seconds > 0)) return null;
  const d = Math.max(0, Math.min(700, Number.isFinite(depth) ? depth : 10));
  return lookupJma2001Radius(d, seconds, phase);
}

export function travelWaveFront(
  depth: number,
  seconds: number,
  phase: "P" | "S"
): { radiusKm: number; extrapolated: boolean } | null {
  if (!Number.isFinite(seconds) || !(seconds > 0)) return null;
  const d = Math.max(0, Math.min(700, Number.isFinite(depth) ? depth : 10));
  return lookupJma2001WaveFront(d, seconds, phase);
}

export function estimateWaveArrivalTimes(
  depth: number,
  epiDistKm: number
): { p: number; s: number; extrapolated: boolean } {
  const d = Math.max(0, Math.min(700, Number.isFinite(depth) ? depth : 10));
  return lookupJma2001Times(d, Math.max(0, Number.isFinite(epiDistKm) ? epiDistKm : 0));
}

export interface EstimateScaleOptions {
  arv?: number | null;
  faultType?: EewFaultType | null;
  d?: number | null;
}

export function resolveEewIntensityHypo(
  hypo: QuakeHypocenter | null | undefined,
  maxScale: number | null | undefined,
  isAssumption = false
): QuakeHypocenter | null | undefined {
  if (!hypo) return hypo;
  const parsedM = n(hypo.magnitude);
  const rawM = parsedM !== null && parsedM >= 0 ? parsedM : null;
  const cap = concreteScaleValue(maxScale);
  const treatAsAssumption = Boolean(
    isAssumption || (rawM !== null && rawM <= 1.0 && cap !== null && cap >= 30)
  );
  if ((rawM === null || (treatAsAssumption && rawM <= 1.5) || rawM <= 1.5) && cap !== null && cap >= 30) {
    const depVal = n(hypo.depth) ?? 10;
    const minTarget = (scaleToMinInstrumentalIntensity(cap) ?? 2.5) + 0.18;
    const effectiveDepth = depVal > 150 ? 10 : Math.max(0, depVal);
    let lo = 3.2;
    let hi = 8.5;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) * 0.5;
      const inst = computeJmaInstrumentalIntensityCore({
        epiKm: 3,
        depth: effectiveDepth,
        magnitude: mid,
      });
      if (inst !== null && inst < minTarget) lo = mid;
      else hi = mid;
    }
    return {
      ...hypo,
      magnitude: Number(((lo + hi) * 0.5).toFixed(2)),
    };
  }
  if (rawM !== null && rawM <= 1.5) {
    return { ...hypo, magnitude: null };
  }
  return hypo;
}

export function shouldInterpolateEewGrid(
  hypo: QuakeHypocenter | null | undefined,
  fallbackScale: number | null | undefined
): boolean {
  if (!hypo) return false;
  const lat = n(hypo.latitude);
  const lon = n(hypo.longitude);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return false;
  }
  const rawMag = n(hypo.magnitude);
  const hasValidMag = rawMag !== null && rawMag > 1.5;
  const cap = concreteScaleValue(fallbackScale);
  const hasValidCap = cap !== null && cap >= 10 && cap <= 70;
  if (!hasValidMag && !hasValidCap) {
    return false;
  }
  const calcHypo = resolveEewIntensityHypo(hypo, cap, false);
  const calcMag = n(calcHypo?.magnitude);
  return calcMag !== null && calcMag > 0;
}

export function estimateInstrumentalIntensityAt(
  hypo: QuakeHypocenter | null | undefined,
  targetLat: number,
  targetLon: number,
  options?: EstimateScaleOptions
): number | null {
  const mag = n(hypo?.magnitude);
  const hlat = n(hypo?.latitude);
  const hlon = n(hypo?.longitude);
  if (
    mag === null ||
    mag <= 0 ||
    hlat === null ||
    hlon === null ||
    Math.abs(hlat) > 90 ||
    Math.abs(hlon) > 180 ||
    !Number.isFinite(targetLat) ||
    !Number.isFinite(targetLon) ||
    Math.abs(targetLat) > 90 ||
    Math.abs(targetLon) > 180
  ) {
    return null;
  }
  const rawDep = n(hypo?.depth);
  const dep = rawDep !== null ? rawDep : 10;
  if (dep > 150) return null;
  const epi = distanceKmCoords(hlat, hlon, targetLat, targetLon);
  return computeJmaInstrumentalIntensityCore({
    epiKm: epi,
    depth: Math.max(0, dep),
    magnitude: mag,
    arv: options?.arv,
    faultType: options?.faultType,
    d: options?.d,
  });
}

export function estimateScaleAt(
  hypo: QuakeHypocenter | null | undefined,
  targetLat: number,
  targetLon: number,
  capScale: number | null = null,
  options?: EstimateScaleOptions
): number | null {
  const inst = estimateInstrumentalIntensityAt(hypo, targetLat, targetLon, options);
  let sc = instrumentalIntensityToScale(inst);
  const concreteCap = concreteScaleValue(capScale);
  if (sc !== null && concreteCap !== null) {
    sc = Math.min(sc, concreteCap);
  }
  return sc;
}

export interface EewWarningAreaPrediction {
  code: string;
  areaCode: string;
  name: string;
  pref: string;
  scaleFrom: number;
  scaleTo: number;
  instrumentalIntensity: number;
}

/**
 * 警報対象地域（予測震度4 / I >= 3.5 以上の全細分区域）を自動抽出する
 */
export function extractEewWarningAreas(
  hypo: QuakeHypocenter | null | undefined,
  options?: {
    capScale?: number | null;
    stationList?: StationEntry[];
    faultType?: EewFaultType | null;
    d?: number | null;
  }
): EewWarningAreaPrediction[] {
  const cap = scaleValue(options?.capScale);
  const calcHypo = resolveEewIntensityHypo(hypo, cap, false);
  if (!calcHypo) return [];

  const stationsByArea = new Map<string, StationEntry[]>();
  if (options?.stationList?.length) {
    for (const st of options.stationList) {
      if (!st.areaCode) continue;
      let list = stationsByArea.get(st.areaCode);
      if (!list) {
        list = [];
        stationsByArea.set(st.areaCode, list);
      }
      list.push(st);
    }
  }

  const results: EewWarningAreaPrediction[] = [];
  for (const [code, name, pref] of JMA_SUBDIVISION_AREAS) {
    let bestI = -Infinity;
    const centroid = JMA_AREA_CENTROIDS[code];
    if (centroid) {
      const cInst = estimateInstrumentalIntensityAt(calcHypo, centroid[0], centroid[1], {
        faultType: options?.faultType,
        d: options?.d,
      });
      if (cInst !== null && cInst > bestI) {
        bestI = cInst;
      }
    }
    const areaStations = stationsByArea.get(code);
    if (areaStations) {
      for (const st of areaStations) {
        const sInst = estimateInstrumentalIntensityAt(calcHypo, st.lat, st.lon, {
          arv: st.arv,
          faultType: options?.faultType,
          d: options?.d,
        });
        if (sInst !== null && sInst > bestI) {
          bestI = sInst;
        }
      }
    }
    if (!Number.isFinite(bestI) || bestI < 3.5) continue;
    let sc = instrumentalIntensityToScale(bestI);
    if (sc === null || sc < 40) continue;
    if (cap !== null && cap >= 10) {
      sc = Math.min(sc, cap);
      if (sc < 40) continue;
    }
    results.push({
      code,
      areaCode: code,
      name,
      pref,
      scaleFrom: sc,
      scaleTo: sc,
      instrumentalIntensity: Number(bestI.toFixed(2)),
    });
  }

  results.sort(
    (a, b) =>
      b.instrumentalIntensity - a.instrumentalIntensity ||
      b.scaleTo - a.scaleTo ||
      a.code.localeCompare(b.code)
  );
  return results;
}

/**
 * 訓練・再生専用の予測震度区域を生成する。
 *
 * 配布版の実EEWでは公式予想区域のみを表示し、自前計算の地点予測は行わない。
 * 一方、訓練・再生では公式区域だけだとアイコンが少なく、減衰式の生値も
 * 震源近傍で系統的に低く出る（例: 熊本 M7.1・深さ10km で生値は計測震度
 * 約5.8＝6弱止まりだが、実際の最終報最大予測震度は7）。
 * そのため訓練時に限り、減衰式の分布形状を保ったまま、最大区域が
 * シナリオの最大予測震度（capScale）に一致するよう計測震度を校正し、
 * 細分区域単位で補完する。公式区域がある場合は公式値を下回らない。
 */
export function buildTrainingEewAreas(
  hypo: QuakeHypocenter | null | undefined,
  capScale: number | null | undefined,
  officialAreas?: Array<{
    code?: string;
    areaCode?: string;
    name?: string;
    pref?: string;
    scaleFrom?: number | string | null;
    scaleTo?: number | string | null;
  }> | null,
  options?: { stationList?: StationEntry[] }
): EewWarningAreaPrediction[] {
  const cap = concreteScaleValue(capScale);
  const official = new Map<string, EewWarningAreaPrediction>();
  for (const a of officialAreas || []) {
    const code = String(a.areaCode || a.code || "").trim();
    const sc = concreteScaleValue(
      a.scaleTo === 99 || (a.scaleTo as unknown) === "over" ? a.scaleFrom : a.scaleTo ?? a.scaleFrom
    );
    if (!code || sc === null) continue;
    const prev = official.get(code);
    if (!prev || sc > prev.scaleTo) {
      official.set(code, {
        code,
        areaCode: code,
        name: a.name || prev?.name || code,
        pref: a.pref || prev?.pref || "",
        scaleFrom: concreteScaleValue(a.scaleFrom) ?? sc,
        scaleTo: sc,
        instrumentalIntensity: scaleToMinInstrumentalIntensity(sc) ?? 0,
      });
    }
  }

  const calcHypo = resolveEewIntensityHypo(hypo, cap, false);
  if (!calcHypo || cap === null) {
    return [...official.values()].sort((a, b) => b.scaleTo - a.scaleTo);
  }

  const stationsByArea = new Map<string, StationEntry[]>();
  if (options?.stationList?.length) {
    for (const st of options.stationList) {
      if (!st.areaCode) continue;
      let list = stationsByArea.get(st.areaCode);
      if (!list) {
        list = [];
        stationsByArea.set(st.areaCode, list);
      }
      list.push(st);
    }
  }

  const rawByCode = new Map<string, { name: string; pref: string; inst: number; epiKm: number }>();
  let rawMax = -Infinity;
  for (const [code, name, pref] of JMA_SUBDIVISION_AREAS) {
    let bestI = -Infinity;
    const centroid = JMA_AREA_CENTROIDS[code];
    if (centroid) {
      const cInst = estimateInstrumentalIntensityAt(calcHypo, centroid[0], centroid[1]);
      if (cInst !== null && cInst > bestI) bestI = cInst;
    }
    const areaStations = stationsByArea.get(code);
    if (areaStations) {
      for (const st of areaStations) {
        const sInst = estimateInstrumentalIntensityAt(calcHypo, st.lat, st.lon, { arv: st.arv });
        if (sInst !== null && sInst > bestI) bestI = sInst;
      }
    }
    if (!Number.isFinite(bestI)) continue;
    const epiKm = centroid
      ? distanceKmCoords(n(calcHypo.latitude) ?? 0, n(calcHypo.longitude) ?? 0, centroid[0], centroid[1])
      : Infinity;
    rawByCode.set(code, { name, pref, inst: bestI, epiKm });
    if (bestI > rawMax) rawMax = bestI;
  }
  if (!Number.isFinite(rawMax)) {
    return [...official.values()].sort((a, b) => b.scaleTo - a.scaleTo);
  }

  // 最大区域がシナリオ最大予測震度の中央付近になるよう校正（過剰補正は制限）
  const targetInst = (scaleToMinInstrumentalIntensity(cap) ?? 2.5) + 0.25;
  const shift = Math.max(-0.6, Math.min(1.3, targetInst - rawMax));

  const merged = new Map<string, EewWarningAreaPrediction>(official);
  for (const [code, raw] of rawByCode) {
    const inst = raw.inst + shift;
    let sc = instrumentalIntensityToScale(inst);
    if (sc === null || sc < 30) continue;
    sc = Math.min(sc, cap);
    // 減衰式は大規模地震の震源近傍で飽和し広範囲が同値になるため、
    // 訓練シミュレーションでは最大震度級を震源近傍に限定する（公式区域は別途保持）。
    const steps = [10, 20, 30, 40, 45, 50, 55, 60, 70];
    const capIdx = steps.indexOf(cap);
    if (capIdx >= 0 && raw.epiKm > 80) sc = Math.min(sc, steps[Math.max(0, capIdx - 2)]);
    else if (capIdx >= 0 && raw.epiKm > 35) sc = Math.min(sc, steps[Math.max(0, capIdx - 1)]);
    if (sc < 30) continue;
    const prev = merged.get(code);
    if (prev && prev.scaleTo >= sc) continue;
    merged.set(code, {
      code,
      areaCode: code,
      name: prev?.name || raw.name,
      pref: prev?.pref || raw.pref,
      scaleFrom: prev ? Math.min(prev.scaleFrom, sc) : sc,
      scaleTo: sc,
      instrumentalIntensity: Number(inst.toFixed(2)),
    });
  }

  return [...merged.values()].sort(
    (a, b) =>
      b.scaleTo - a.scaleTo ||
      b.instrumentalIntensity - a.instrumentalIntensity ||
      a.code.localeCompare(b.code)
  );
}

export function classifyEewAnnouncement(
  input: EewAnnouncementInput & {
    latitude?: number | null;
    longitude?: number | null;
    stationList?: StationEntry[];
  }
): EewAnnouncementResult {
  let maxI = input.maxInstrumentalIntensity ?? null;
  if (
    maxI === null &&
    input.stationList?.length &&
    input.latitude !== null &&
    input.latitude !== undefined &&
    input.longitude !== null &&
    input.longitude !== undefined &&
    input.magnitude !== null &&
    input.magnitude !== undefined
  ) {
    const areas = extractEewWarningAreas(
      {
        latitude: input.latitude,
        longitude: input.longitude,
        depth: input.depth ?? 10,
        magnitude: input.magnitude,
      },
      {
        stationList: input.stationList,
        faultType: input.faultType,
        d: input.d,
      }
    );
    if (areas.length > 0) {
      maxI = areas[0].instrumentalIntensity;
    }
  }
  return classifyEewAnnouncementCore({
    ...input,
    maxInstrumentalIntensity: maxI,
  });
}

export function pointInRing(lng: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi || 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

export function pointInFeature(f: GeoJSON.Feature, lng: number, lat: number): boolean {
  const g = f?.geometry;
  if (!g) return false;
  const polys =
    g.type === "Polygon"
      ? [g.coordinates]
      : g.type === "MultiPolygon"
        ? g.coordinates
        : [];
  return polys.some(
    (poly) => pointInRing(lng, lat, poly[0]) && !poly.slice(1).some((r) => pointInRing(lng, lat, r))
  );
}

export function featCode(f: GeoJSON.Feature | undefined): string {
  const p = (f?.properties || {}) as Record<string, unknown>;
  return String(p.code ?? "").trim();
}

export function featName(f: GeoJSON.Feature | undefined): string {
  const code = featCode(f);
  if (code) {
    const area = JMA_AREA_BY_CODE.get(code);
    if (area) return area.name;
  }
  const p = (f?.properties || {}) as Record<string, unknown>;
  return String(p.name || p.nam_ja || "");
}

export function buildStationRegistry(payload: {
  stations?: StationEntry[];
  areaCentroids?: CentroidEntry[];
  cityCentroids?: CentroidEntry[];
}): StationRegistry {
  const byCode = new Map<string, StationEntry>();
  const byName = new Map<string, StationEntry>();
  const areaByCode = new Map<string, CentroidEntry>();
  const areaByName = new Map<string, CentroidEntry>();
  const cityByName = new Map<string, CentroidEntry>();
  const list = Array.isArray(payload.stations) ? payload.stations : [];

  const nameCounts = new Map<string, number>();
  for (const st of list) {
    const k = normStationName(st.name);
    if (k) nameCounts.set(k, (nameCounts.get(k) || 0) + 1);
  }
  for (const st of list) {
    if (st.code && !byCode.has(st.code)) byCode.set(st.code, st);
    const key = normStationName(st.name);
    if (key && nameCounts.get(key) === 1 && !byName.has(key)) byName.set(key, st);
    if (st.pref && key) {
      const pk = normStationName(st.pref.replace(/[都府県]$/, "") + st.name);
      if (pk && !byName.has(pk)) byName.set(pk, st);
    }
  }

  for (const a of payload.areaCentroids || []) {
    if (a.code) areaByCode.set(a.code, a);
    const k = norm(a.name);
    if (k) areaByName.set(k, a);
  }

  for (const c of payload.cityCentroids || []) {
    const k = norm(c.name);
    if (k && !cityByName.has(k)) cityByName.set(k, c);
    if (c.pref && k) {
      const pk = norm(c.pref.replace(/[都府県]$/, "") + c.name);
      if (pk && !cityByName.has(pk)) cityByName.set(pk, c);
    }
  }

  const arvIndex = buildArvSpatialIndex(list);
  return { byCode, byName, areaByCode, areaByName, cityByName, list, arvIndex };
}

export function computeFeatureBounds(
  f: GeoJSON.Feature
): { s: number; n: number; w: number; e: number } | null {
  const g = f?.geometry;
  if (!g) return null;
  const polys =
    g.type === "Polygon"
      ? [g.coordinates]
      : g.type === "MultiPolygon"
        ? g.coordinates
        : [];
  let s = Infinity;
  let nLat = -Infinity;
  let w = Infinity;
  let e = -Infinity;
  for (const poly of polys) {
    const outer = poly[0];
    if (!outer) continue;
    for (let i = 0; i < outer.length; i++) {
      const lng = outer[i][0];
      const lat = outer[i][1];
      if (lat < s) s = lat;
      if (lat > nLat) nLat = lat;
      if (lng < w) w = lng;
      if (lng > e) e = lng;
    }
  }
  if (!Number.isFinite(s) || !Number.isFinite(nLat) || !Number.isFinite(w) || !Number.isFinite(e)) {
    return null;
  }
  return { s, n: nLat, w, e };
}

interface FeatureBox {
  f: GeoJSON.Feature;
  code: string;
  name: string;
  pref: string;
  s: number;
  n: number;
  w: number;
  e: number;
}

const featureBoxCache = new WeakMap<GeoJSON.Feature[], FeatureBox[]>();
const featureGridCache = new WeakMap<GeoJSON.Feature[], Map<number, FeatureBox[]>>();

function spatialCellKey(lat: number, lng: number): number {
  const r = Math.floor(lat * 2) + 512;
  const c = Math.floor(lng * 2) + 512;
  return r * 2048 + c;
}

function getFeatureSpatialIndex(features: GeoJSON.Feature[]): {
  boxes: FeatureBox[];
  grid: Map<number, FeatureBox[]>;
} {
  let boxes = featureBoxCache.get(features);
  let grid = featureGridCache.get(features);
  if (boxes && grid) return { boxes, grid };

  boxes = [];
  grid = new Map<number, FeatureBox[]>();
  for (const f of features) {
    const fb = computeFeatureBounds(f);
    if (!fb) continue;
    const code = featCode(f);
    const areaMeta = code ? JMA_AREA_BY_CODE.get(code) : null;
    const box: FeatureBox = {
      f,
      code,
      name: areaMeta?.name || featName(f) || "観測点",
      pref: areaMeta?.pref || normalizePrefName(featName(f)) || "",
      s: fb.s,
      n: fb.n,
      w: fb.w,
      e: fb.e,
    };
    boxes.push(box);

    const minR = Math.floor(fb.s * 2) + 512;
    const maxR = Math.floor(fb.n * 2) + 512;
    const minC = Math.floor(fb.w * 2) + 512;
    const maxC = Math.floor(fb.e * 2) + 512;
    for (let r = minR; r <= maxR; r++) {
      const rowBase = r * 2048;
      for (let c = minC; c <= maxC; c++) {
        const k = rowBase + c;
        let cell = grid.get(k);
        if (!cell) {
          cell = [];
          grid.set(k, cell);
        }
        cell.push(box);
      }
    }
  }
  featureBoxCache.set(features, boxes);
  featureGridCache.set(features, grid);
  return { boxes, grid };
}

export function findAreaFeatureAt(
  lng: number,
  lat: number,
  features: GeoJSON.Feature[]
): { code: string; name: string; pref: string } | null {
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || !features.length) return null;
  const { grid } = getFeatureSpatialIndex(features);
  const candidates = grid.get(spatialCellKey(lat, lng));
  if (!candidates) return null;
  for (const b of candidates) {
    if (!b.code) continue;
    if (lat >= b.s && lat <= b.n && lng >= b.w && lng <= b.e && pointInFeature(b.f, lng, lat)) {
      return { code: b.code, name: b.name, pref: b.pref };
    }
  }
  return null;
}

const featureCentroidCache = new WeakMap<GeoJSON.Feature, { lat: number; lng: number }>();

function ringAreaAndCentroid(ring: number[][]): { area: number; lat: number; lng: number } | null {
  if (!ring || ring.length < 3) return null;
  let twiceArea = 0;
  let cxSum = 0;
  let cySum = 0;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  const count = ring.length;
  for (let i = 0; i < count; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % count];
    if (y0 < minLat) minLat = y0;
    if (y0 > maxLat) maxLat = y0;
    if (x0 < minLng) minLng = x0;
    if (x0 > maxLng) maxLng = x0;
    const cross = x0 * y1 - x1 * y0;
    twiceArea += cross;
    cxSum += (x0 + x1) * cross;
    cySum += (y0 + y1) * cross;
  }
  if (!Number.isFinite(minLat) || !Number.isFinite(minLng)) return null;
  if (Math.abs(twiceArea) < 1e-12) {
    return {
      area: 0,
      lat: (minLat + maxLat) / 2,
      lng: (minLng + maxLng) / 2,
    };
  }
  return {
    area: Math.abs(twiceArea) / 2,
    lng: cxSum / (3 * twiceArea),
    lat: cySum / (3 * twiceArea),
  };
}

export function computeFeatureCentroid(feat: GeoJSON.Feature): { lat: number; lng: number } | null {
  const cached = featureCentroidCache.get(feat);
  if (cached) return cached;
  const g = feat?.geometry;
  if (!g) return null;
  const polys =
    g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
  let best: { area: number; lat: number; lng: number } | null = null;
  for (const poly of polys) {
    const outer = poly[0];
    const res = ringAreaAndCentroid(outer);
    if (res && (!best || res.area >= best.area)) {
      best = res;
    }
  }
  if (!best) return null;

  let chosen = { lat: best.lat, lng: best.lng };
  if (!pointInFeature(feat, chosen.lng, chosen.lat)) {
    const fb = computeFeatureBounds(feat);
    if (fb) {
      let bestDistSq = Infinity;
      let interior: { lat: number; lng: number } | null = null;
      const steps = 8;
      for (let i = 1; i < steps; i++) {
        const lat = fb.s + ((fb.n - fb.s) * i) / steps;
        for (let j = 1; j < steps; j++) {
          const lng = fb.w + ((fb.e - fb.w) * j) / steps;
          if (pointInFeature(feat, lng, lat)) {
            const dSq = (lat - chosen.lat) ** 2 + (lng - chosen.lng) ** 2;
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              interior = { lat, lng };
            }
          }
        }
      }
      if (interior) chosen = interior;
    }
  }
  featureCentroidCache.set(feat, chosen);
  return chosen;
}

export interface PlainLatLngBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export function resolvePointPosition(
  point: QuakePoint,
  index: number,
  registry: StationRegistry,
  features: GeoJSON.Feature[],
  prefBoundsCache: Map<string, PlainLatLngBounds>,
  prefPointCache: Map<string, { lat: number; lng: number }>,
  featureLayers: Map<string, Array<{ getBounds?: () => { getCenter?: () => { lat: number; lng: number } } }>>
): { lat: number; lon: number; precision: "exact" | "area" | "fallback" } | null {
  const lat = n(point.latitude ?? point.lat);
  const lon = n(point.longitude ?? point.lon ?? point.lng);
  if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
    const declaredArea = validateJmaAreaCodeName(point.areaCode, point.area || point.addr || point.name, normalizePrefName(point.pref || ""));
    if (declaredArea && features.length) {
      const feat = features.find((f) => featCode(f) === declaredArea);
      if (feat && !pointInFeature(feat, lon, lat)) {
        const fc = computeFeatureCentroid(feat);
        if (fc) return { lat: fc.lat, lon: fc.lng, precision: "area" };
      }
    }
    return { lat, lon, precision: point.isArea ? "area" : "exact" };
  }

  if (point.stationCode && registry.byCode.has(point.stationCode)) {
    const st = registry.byCode.get(point.stationCode)!;
    return { lat: st.lat, lon: st.lon, precision: "exact" };
  }

  const addr = String(point.addr || point.name || point.region || "");
  const pref = String(point.pref || "");
  const inferredAreaCode = validateJmaAreaCodeName(point.areaCode, point.area || addr, normalizePrefName(pref));

  if (point.isArea) {
    if (inferredAreaCode) {
      const feat = features.find((f) => featCode(f) === inferredAreaCode);
      if (feat) {
        const fc = computeFeatureCentroid(feat);
        if (fc) return { lat: fc.lat, lon: fc.lng, precision: "area" };
      }
      if (registry.areaByCode.has(inferredAreaCode)) {
        const c = registry.areaByCode.get(inferredAreaCode)!;
        return { lat: c.lat, lon: c.lon, precision: "area" };
      }
      const areaCentroid = resolveJmaAreaCentroid(inferredAreaCode, point.area || addr, normalizePrefName(pref));
      if (areaCentroid) {
        return { lat: areaCentroid.lat, lon: areaCentroid.lon, precision: "area" };
      }
    }
    const ak = norm(addr);
    if (ak) {
      const feat = features.find((f) => norm(featName(f)) === ak);
      if (feat) {
        const fc = computeFeatureCentroid(feat);
        if (fc) return { lat: fc.lat, lon: fc.lng, precision: "area" };
      }
      if (registry.areaByName.has(ak)) {
        const c = registry.areaByName.get(ak)!;
        return { lat: c.lat, lon: c.lon, precision: "area" };
      }
    }
    const areaCentroid = resolveJmaAreaCentroid(point.areaCode, point.area || addr, normalizePrefName(pref));
    if (areaCentroid) {
      return { lat: areaCentroid.lat, lon: areaCentroid.lon, precision: "area" };
    }
  }

  if (addr && (registry.byName.size || registry.list.length)) {
    const exact = lookupStationByName(registry, addr, pref);
    if (exact) return { lat: exact.lat, lon: exact.lon, precision: "exact" };
  }

  // City centroid match (e.g. if station name starts with municipality)
  const cityKey = norm(cityNameOf(addr));
  if (cityKey) {
    const cHit =
      (pref ? registry.cityByName.get(norm(pref.replace(/[都府県]$/, "")) + cityKey) : undefined) ||
      registry.cityByName.get(cityKey);
    if (cHit) {
      const h = hashStr(addr + "_" + index);
      return {
        lat: cHit.lat + ((h % 100) / 100 - 0.5) * 0.03,
        lon: cHit.lon + (((h >>> 8) % 100) / 100 - 0.5) * 0.03,
        precision: "fallback",
      };
    }
  }

  // Area centroid exact match
  const nAddr = norm(addr);
  if (nAddr && registry.areaByName.size) {
    for (const [ak, c] of registry.areaByName) {
      if (nAddr === ak) {
        return { lat: c.lat, lon: c.lon, precision: "area" };
      }
    }
  }

  if (inferredAreaCode) {
    const areaCentroid = resolveJmaAreaCentroid(inferredAreaCode, point.area || addr, normalizePrefName(pref));
    if (areaCentroid) {
      return { lat: areaCentroid.lat, lon: areaCentroid.lon, precision: "area" };
    }
  }

  // Fallback to AREA_REF table
  let bestRef: [string, number, number] | null = null;
  for (const r of AREA_REF) {
    const rk = norm(r[0]);
    if (nAddr && nAddr.includes(rk) && (!bestRef || rk.length > norm(bestRef[0]).length)) {
      bestRef = r;
    }
  }
  if (bestRef) {
    const h = hashStr(addr + "_" + index);
    return {
      lat: bestRef[1] + ((h % 100) / 100 - 0.5) * 0.08,
      lon: bestRef[2] + (((h >>> 8) % 100) / 100 - 0.5) * 0.08,
      precision: "fallback",
    };
  }

  // Fallback to area/prefecture polygon deterministic point
  const pKey = norm(pref).replace(/[都府県]$/, "");
  const cacheAreaKey = inferredAreaCode || pKey;
  if (cacheAreaKey) {
    let feat: GeoJSON.Feature | null = null;
    if (inferredAreaCode) {
      feat = features.find((f) => featCode(f) === inferredAreaCode) || null;
    }
    if (!feat && pKey) {
      for (const f of features) {
        const fc = featCode(f);
        const areaPref = fc ? JMA_AREA_BY_CODE.get(fc)?.pref : null;
        const fn = norm(areaPref || featName(f)).replace(/[都府県]$/, "");
        if (fn === pKey || fn.includes(pKey) || pKey.includes(fn)) {
          feat = f;
          break;
        }
      }
    }
    if (feat) {
      if (!prefBoundsCache.has(cacheAreaKey)) {
        const fb = computeFeatureBounds(feat);
        if (fb) {
          prefBoundsCache.set(cacheAreaKey, { south: fb.s, west: fb.w, north: fb.n, east: fb.e });
        }
      }
      const bounds = prefBoundsCache.get(cacheAreaKey);
      if (bounds && bounds.north >= bounds.south && bounds.east >= bounds.west) {
        const anchorKey = cacheAreaKey + "|" + norm(cityNameOf(addr) || addr);
        let anchor = prefPointCache.get(anchorKey);
        if (!anchor) {
          let seed = hashStr(anchorKey);
          const next = () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
          };
          for (let i = 0; i < 60; i++) {
            const cLat = bounds.south + next() * (bounds.north - bounds.south);
            const cLng = bounds.west + next() * (bounds.east - bounds.west);
            if (pointInFeature(feat, cLng, cLat)) {
              anchor = { lat: cLat, lng: cLng };
              break;
            }
          }
          if (!anchor) {
            anchor = { lat: (bounds.south + bounds.north) / 2, lng: (bounds.west + bounds.east) / 2 };
          }
          if (prefPointCache.size >= 500) {
            const oldestKey = prefPointCache.keys().next().value;
            if (oldestKey !== undefined) prefPointCache.delete(oldestKey);
          }
          prefPointCache.set(anchorKey, anchor);
        }
        return { lat: anchor.lat, lon: anchor.lng, precision: "fallback" };
      }
    }
  }

  // Final fallback via featureLayers
  if (inferredAreaCode && featureLayers.has(inferredAreaCode)) {
    const firstLayer = featureLayers.get(inferredAreaCode)?.[0];
    const c = firstLayer?.getBounds?.()?.getCenter?.();
    if (c) return { lat: c.lat, lon: c.lng, precision: "fallback" };
  }
  const prefNorm = norm(pref);
  for (const [k, layers] of featureLayers) {
    if (prefNorm && (k.includes(prefNorm) || prefNorm.includes(k))) {
      const firstLayer = layers[0];
      const c = firstLayer?.getBounds?.()?.getCenter?.();
      if (c) return { lat: c.lat, lon: c.lng, precision: "fallback" };
    }
  }

  return null;
}

export interface EewGridPoint {
  lat: number;
  lng: number;
  name: string;
  areaCode: string;
  pref?: string;
  normName: string;
  resolvedCode: string;
  resolvedAreaName: string;
  resolvedPref: string;
  estAddr: string;
  arv?: number;
}

export function attachGridStationArv(
  grid: EewGridPoint[],
  arvIndex: ArvSpatialIndex | null | undefined
): void {
  for (let i = 0; i < grid.length; i++) {
    const pt = grid[i];
    pt.arv = lookupNearestStationArv(arvIndex, pt.lat, pt.lng);
  }
}

export function buildEEWGrid(
  features: GeoJSON.Feature[],
  arvIndex?: ArvSpatialIndex | null
): EewGridPoint[] {
  const hasCodedFeatures = features.some((f) => Boolean(featCode(f)));
  const feats = features.length ? features : (FALLBACK_POLY.features as GeoJSON.Feature[]);
  const { grid } = getFeatureSpatialIndex(feats);
  const pts: EewGridPoint[] = [];
  let idx = 0;
  for (let lat = 24.0; lat <= 45.6; lat += 0.14) {
    for (let lng = 122.8; lng <= 145.9; lng += 0.15) {
      idx++;
      const jLat = lat + (((idx * 37) % 100) / 100 - 0.5) * 0.04;
      const jLng = lng + (((idx * 73) % 100) / 100 - 0.5) * 0.04;
      const candidates = grid.get(spatialCellKey(jLat, jLng));
      if (!candidates) continue;
      for (const b of candidates) {
        if (hasCodedFeatures && !b.code) continue;
        if (jLat >= b.s && jLat <= b.n && jLng >= b.w && jLng <= b.e && pointInFeature(b.f, jLng, jLat)) {
          const name = b.name || "観測点";
          const pref = b.pref || undefined;
          const resolvedCode =
            (b.code && JMA_AREA_BY_CODE.has(b.code) ? b.code : null) ||
            resolveJmaAreaCode(name, pref || null) ||
            "";
          const gridAreaMeta = resolvedCode ? JMA_AREA_BY_CODE.get(resolvedCode) : null;
          const resolvedAreaName = gridAreaMeta?.name || name;
          const resolvedPref = gridAreaMeta?.pref || pref || normalizePrefName(name) || "";
          pts.push({
            lat: jLat,
            lng: jLng,
            name,
            areaCode: b.code,
            pref,
            normName: norm(name),
            resolvedCode,
            resolvedAreaName,
            resolvedPref,
            estAddr: resolvedAreaName + "（推定）",
            arv: lookupNearestStationArv(arvIndex, jLat, jLng),
          });
          break;
        }
      }
    }
  }
  return pts;
}

export function buildTestDetailPoints(
  event: PastEvent,
  stationList: StationEntry[],
  eewGrid: Array<{ lat: number; lng: number; name: string; areaCode?: string; pref?: string }>,
  reportIndex?: number
): { points: QuakePoint[]; panelPoints: QuakePoint[] } {
  if (event.detailScaleReports && event.detailScaleReports.length > 0) {
    const idx =
      reportIndex === undefined
        ? event.detailScaleReports.length - 1
        : Math.max(0, Math.min(event.detailScaleReports.length - 1, reportIndex));
    const rep = event.detailScaleReports[idx];
    const realPoints: QuakePoint[] = rep.points.map(([latitude, longitude, scale, addr, pref, areaCode]) => {
      const rawLat = n(latitude);
      const rawLon = n(longitude);
      const fallback =
        rawLat !== null && rawLon !== null ? null : resolveJmaAreaCentroid(areaCode, addr, pref);
      return {
        latitude: rawLat ?? fallback?.lat ?? null,
        longitude: rawLon ?? fallback?.lon ?? null,
        scale,
        addr,
        pref: pref || fallback?.pref || undefined,
        areaCode: areaCode || fallback?.code || undefined,
        isArea: false,
      };
    });
    const panelPoints = [...realPoints].sort((a, b) => (Number(b.scale) || 0) - (Number(a.scale) || 0));
    return { points: realPoints, panelPoints };
  }

  const obsPoints: QuakePoint[] = (event.observations || []).map(([latitude, longitude, scale, addr]) => ({
    latitude,
    longitude,
    scale,
    addr,
  }));
  if (!PUBLIC_FEATURES.synthesizedDetailPoints) {
    // Public build: show only the recorded/announced observation points.
    // Do not fill the map with locally estimated station intensities.
    return { points: obsPoints, panelPoints: obsPoints };
  }
  const source = stationList.length
    ? stationList.map((s) => ({ lat: s.lat, lng: s.lon, name: s.name, areaCode: s.areaCode, arv: s.arv }))
    : eewGrid.map((g) => ({ ...g, arv: undefined as number | undefined }));
  const out: QuakePoint[] = [...obsPoints];
  const hypo: QuakeHypocenter = {
    latitude: event.latitude,
    longitude: event.longitude,
    depth: event.depth,
    magnitude: event.magnitude,
  };
  for (const st of source) {
    const sc = estimateScaleAt(hypo, st.lat, st.lng, event.maxScale, { arv: st.arv });
    if (sc === null || sc < 10) continue;
    let nearExplicit = false;
    for (const op of obsPoints) {
      if (Math.abs((op.latitude || 0) - st.lat) < 0.05 && Math.abs((op.longitude || 0) - st.lng) < 0.05) {
        nearExplicit = true;
        break;
      }
    }
    if (!nearExplicit) {
      out.push({
        latitude: st.lat,
        longitude: st.lng,
        scale: sc,
        addr: st.name,
        areaCode: st.areaCode || undefined,
      });
    }
  }
  return { points: out, panelPoints: obsPoints };
}

export function eewMaxScale(data?: QuakeEvent | null): number {
  const areas = Array.isArray(data?.areas) ? data.areas : [];
  let max = -1;
  for (const a of areas) {
    const s =
      resolveRangeUpperScale(a.scaleFrom, a.scaleTo ?? a.maxScale ?? a.scale) ?? -1;
    if (s > max) max = s;
  }
  const eqMax = concreteScaleValue(data?.earthquake?.maxScale) ?? -1;
  return Math.max(max, eqMax);
}

export function normalizeWolfxEEW(w: Record<string, any> | null | undefined): QuakeEvent | null {
  if (!w || typeof w !== "object" || Array.isArray(w) || !w.EventID) return null;
  const rawTitle = String(w.Title || "");
  const isCancel = Boolean(
    parseBooleanLike(w.isCancel) === true ||
      parseBooleanLike(w.cancelled) === true ||
      rawTitle.includes("取消") ||
      String(w.InfoType || "").includes("取消")
  );
  const isCorrection = Boolean(String(w.InfoType || "").includes("訂正"));
  const infoType: EventInfoType = isCancel ? "cancel" : isCorrection ? "correction" : "normal";
  const isFinal = parseBooleanLike(w.isFinal) === true;
  const serial = w.Serial ?? "";
  const maxScale = concreteScaleValue(w.MaxIntensity);
  const lat = n(w.Latitude);
  const lon = n(w.Longitude);
  const validPos =
    lat !== null &&
    lon !== null &&
    !(lat === 0 && lon === 0) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180;
  const mag = n(w.Magnitude);
  const rawDep = n(w.Depth);
  const dep = rawDep !== null && rawDep >= 0 ? rawDep : null;
  const isTest = isTestOrTrainingTelegram(w);
  const isAssumption = Boolean(
    parseBooleanLike(w.isAssumption) === true ||
      rawTitle.includes("仮定") ||
      String(w.Hypocenter || "").includes("仮定") ||
      (mag !== null && mag <= 1.0 && maxScale !== null && maxScale >= 30)
  );
  const effectiveMag = isAssumption && mag !== null && mag <= 1.0 ? null : mag;
  const effectiveDep = dep !== null && dep > 0 ? dep : isAssumption ? 10 : dep;
  const accInfo = detectEewAccuracyInfo({
    ...w,
    isAssumption,
  });
  const detectedStations = accInfo.detectedStations;
  const eewClass = classifyEewAnnouncementCore({
    isCancelled: isCancel,
    detectedStations,
    hasWarnFlag: Boolean(parseBooleanLike(w.isWarn) === true || rawTitle.includes("警報")),
    explicitIsWarn: w.isWarn !== undefined ? parseBooleanLike(w.isWarn) : null,
    explicitForecastTitle: rawTitle.includes("予報"),
    maxScale,
    magnitude: effectiveMag,
    depth: effectiveDep,
  });
  const isWarn = eewClass.isWarn;

  const explicitAreas = Array.isArray(w.WarnArea)
    ? w.WarnArea.filter((a: unknown): a is Record<string, any> => Boolean(a && typeof a === "object"))
        .map((a: Record<string, any>) => {
          const name = String(a.Chiiki || a.name || "");
          const areaCode =
            validateJmaAreaCodeName(a.Code || a.code || a.areaCode, name) || undefined;
          // Wolfx WarnArea: Shindo1 is the UPPER bound and Shindo2 is the
          // LOWER bound of the official predicted-intensity range.
          // (Internal scaleFrom/scaleTo are lower/upper respectively.)
          const upperRaw = a.Shindo1 ?? a.scaleTo;
          const upper =
            upperRaw === "over" || upperRaw === "程度以上" || upperRaw === 99
              ? null
              : scaleValue(upperRaw);
          const lowerRaw = a.Shindo2 ?? a.scaleFrom;
          const lower =
            lowerRaw === "over" || lowerRaw === "程度以上" || lowerRaw === 99
              ? null
              : scaleValue(lowerRaw);
          const scaleTo = upper ?? lower ?? maxScale;
          const scaleFrom = lower ?? upper ?? maxScale;
          return {
            code: areaCode,
            areaCode,
            name,
            scaleTo,
            scaleFrom,
          };
        })
        .filter((a) => a.name)
    : [];

  const hypoObj: QuakeHypocenter = {
    name: String(w.Hypocenter || w.CodeType || "震源情報"),
    latitude: validPos ? lat : null,
    longitude: validPos ? lon : null,
    depth: effectiveDep,
    magnitude: effectiveMag,
  };

  const areas =
    explicitAreas.length > 0
      ? explicitAreas
      : PUBLIC_FEATURES.synthesizedEewAreas &&
          isWarn &&
          !isCancel &&
          !isAssumption &&
          validPos &&
          effectiveMag !== null
        ? extractEewWarningAreas(hypoObj, { capScale: maxScale })
        : [];

  return {
    id: `WOLFX_${w.EventID}_${serial || w.AnnouncedTime || ""}`,
    code: 556,
    source: "WOLFX",
    eventId: String(w.EventID),
    serial: serial !== "" ? String(serial) : undefined,
    infoType,
    test: isTest || undefined,
    isWarn,
    isFinal,
    isAssumption,
    isOnePoint: !isCancel && accInfo.isOnePoint,
    accuracyEpicenterRank: accInfo.epicenterRank,
    detectedStations: eewClass.detectedStations,
    eewAnnouncementType: eewClass.kind,
    cancelled: isCancel,
    time: String(w.AnnouncedTime || w.OriginTime || "").trim() || formatJstDateTime(Date.now()),
    issue: {
      type: "EEW",
      eventId: String(w.EventID),
      serial: String(serial),
      time: String(w.AnnouncedTime || ""),
      isFinal,
      correct: isCorrection,
      infoType: w.InfoType || (isCancel ? "取消" : isCorrection ? "訂正" : "通常"),
      source: "Wolfx",
    },
    earthquake: {
      originTime: String(w.OriginTime || w.AnnouncedTime || ""),
      maxScale: maxScale ?? eewClass.maxScale ?? -1,
      hypocenter: hypoObj,
    },
    areas,
  };
}

let weakEewGroupSeq = 0;

export function eewGroupKey(d: QuakeEvent): string {
  const explicit = extractExplicitEventId(d);
  if (explicit) return explicit;
  const canonical = canonicalEventKey(d);
  if (canonical && isStrongCanonicalKey(canonical)) return canonical;
  // Identity-less EEW: unique non-mergeable group key.
  return `WEAK_EEW_${Date.now()}_${++weakEewGroupSeq}`;
}

export function findMatchingEewGroupKey(d: QuakeEvent, existing: EewEntry[]): string {
  const evId = extractExplicitEventId(d);
  if (evId) {
    const byId = existing.find((x) => extractExplicitEventId(x.data) === evId || x.groupKey === evId);
    if (byId) return byId.groupKey;
  }

  const baseKey = eewGroupKey(d);
  const exact =
    baseKey && !baseKey.startsWith("WEAK_")
      ? existing.find((x) => x.groupKey === baseKey)
      : undefined;
  if (exact) {
    const xEvId = extractExplicitEventId(exact.data);
    if (!evId || !xEvId || evId === xEvId) {
      return exact.groupKey;
    }
  }

  // Missing explicit ID on at least one side: use strict multi-factor corroboration (never proximity/time-only)
  for (const x of existing) {
    const xEvId = extractExplicitEventId(x.data);
    if (evId && xEvId && evId !== xEvId) continue;
    if (resolveSameEarthquake(x.data, d)) {
      return x.groupKey;
    }
  }
  return baseKey;
}

export function detailStationIdentityKey(pt: {
  pref?: unknown;
  addr?: unknown;
  name?: unknown;
  city?: unknown;
  area?: unknown;
  region?: unknown;
  latitude?: unknown;
  lat?: unknown;
  longitude?: unknown;
  lon?: unknown;
  lng?: unknown;
  stationCode?: unknown;
}): string {
  const rawName = String(pt.addr || pt.name || pt.city || pt.area || pt.region || "").trim();
  const prefKey = normalizePrefName(pt.pref || "") || norm(pt.pref || "");
  const addrKey = normStationName(rawName);
  const lat = n(pt.latitude ?? pt.lat);
  const lon = n(pt.longitude ?? pt.lon ?? pt.lng);
  const hasValidCoords =
    lat !== null &&
    lon !== null &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180;
  const coordStr = hasValidCoords ? `${lat!.toFixed(4)},${lon!.toFixed(4)}` : "";

  if (coordStr) {
    if (addrKey) return `ST:${prefKey}|${addrKey}|${coordStr}`;
    if (pt.stationCode) return `CODE:${String(pt.stationCode).trim()}|${coordStr}`;
    return `GEO:${coordStr}`;
  }
  if (addrKey) return `ST:${prefKey}|${addrKey}`;
  if (pt.stationCode) return `CODE:${String(pt.stationCode).trim()}`;
  return `ANON:${prefKey}|${norm(rawName)}`;
}

export function subdivisionAreaIdentityKey(area: {
  areaCode?: unknown;
  code?: unknown;
  pref?: unknown;
  area?: unknown;
  name?: unknown;
  addr?: unknown;
  region?: unknown;
}): string {
  const rawName = String(area.area || area.name || area.addr || area.region || "").trim();
  const prefKey =
    normalizePrefName(area.pref || "") ||
    normalizePrefName(rawName) ||
    norm(area.pref || "");
  const explicitCode = String(area.areaCode || area.code || "").trim();
  const resolvedCode =
    validateJmaAreaCodeName(explicitCode, rawName, prefKey || null) || "";
  if (resolvedCode) return `AREA:${resolvedCode}`;
  const label = norm(rawName || area.pref || "");
  if (label || prefKey) return `AREA_N:${prefKey}|${label}`;
  return "";
}

export function mergeRenderedStationPoints(
  prevPoints: RenderedStationPoint[],
  nextPoints: RenderedStationPoint[],
  incremental: boolean
): RenderedStationPoint[] {
  const mergedMap = new Map<string, RenderedStationPoint>();
  // Incremental follow-up reports carry the authoritative full point
  // set: points absent from nextPoints have disappeared and must be
  // deleted, not kept as ghosts. Previous points only supply fallback
  // fields for points that are still present.
  const prevByKey = new Map<string, RenderedStationPoint>();
  if (incremental && Array.isArray(prevPoints)) {
    for (const prevPt of prevPoints) {
      if (!prevPt || typeof prevPt !== "object") continue;
      prevByKey.set(detailStationIdentityKey(prevPt), prevPt);
    }
  }
  for (const nextPt of Array.isArray(nextPoints) ? nextPoints : []) {
    if (!nextPt || typeof nextPt !== "object") continue;
    const key = detailStationIdentityKey(nextPt);
    const prevPt = mergedMap.get(key) || prevByKey.get(key);
    if (!prevPt) {
      mergedMap.set(key, nextPt);
    } else {
      mergedMap.set(key, {
        ...prevPt,
        ...nextPt,
        scale: nextPt.scale,
      });
    }
  }
  return Array.from(mergedMap.values());
}

export function mergeEewAreas(
  oldAreas: QuakeEvent["areas"] | undefined,
  newAreas: QuakeEvent["areas"] | undefined,
  preferNew: boolean
): QuakeEvent["areas"] {
  const aOld = Array.isArray(oldAreas) ? oldAreas : [];
  const aNew = Array.isArray(newAreas) ? newAreas : [];
  if (!aOld.length && !aNew.length) return newAreas ?? oldAreas;

  type AreaItem = NonNullable<QuakeEvent["areas"]>[number];
  const map = new Map<string, { item: AreaItem; fromIncoming: boolean }>();
  const insert = (a: AreaItem, isInc: boolean) => {
    if (!a || typeof a !== "object") return;
    const k = subdivisionAreaIdentityKey(a);
    if (!k) return;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, { item: a, fromIncoming: isInc });
      return;
    }
    const prevItem = prev.item;
    const prevTo =
      concreteScaleValue(prevItem.scaleTo ?? prevItem.scaleFrom ?? prevItem.maxScale ?? prevItem.scale) ?? -1;
    const nextTo =
      concreteScaleValue(a.scaleTo ?? a.scaleFrom ?? a.maxScale ?? a.scale) ?? -1;
    const isCrossUpdate = isInc && !prev.fromIncoming;
    const overwriteWithIncoming = isCrossUpdate ? preferNew : nextTo >= prevTo;
    const winner = overwriteWithIncoming ? a : prevItem;
    const fallback = overwriteWithIncoming ? prevItem : a;
    const winnerScaleTo = winner.scaleTo ?? fallback.scaleTo;
    const winnerScaleFrom = winner.scaleFrom ?? fallback.scaleFrom;
    const merged: AreaItem = {
      ...fallback,
      ...winner,
      code: winner.code || fallback.code,
      areaCode: winner.areaCode || fallback.areaCode,
      name: winner.name || fallback.name,
      pref: winner.pref || fallback.pref,
      scaleFrom: winnerScaleFrom,
      scaleTo: winnerScaleTo,
    };
    if (winner.maxScale !== undefined) {
      merged.maxScale = winner.maxScale;
    } else if (fallback.maxScale !== undefined) {
      merged.maxScale = winnerScaleTo ?? winnerScaleFrom ?? winner.scale ?? fallback.maxScale;
    }
    if (winner.scale !== undefined) {
      merged.scale = winner.scale;
    } else if (fallback.scale !== undefined) {
      merged.scale = winnerScaleTo ?? winnerScaleFrom ?? fallback.scale;
    }
    map.set(k, { item: merged, fromIncoming: prev.fromIncoming || isInc });
  };
  for (const a of aOld) insert(a, false);
  for (const a of aNew) insert(a, true);
  if (preferNew && aNew.length > 0) {
    // A newer/corrected report's area set is authoritative: areas that
    // disappeared from it are deleted instead of lingering as ghosts.
    // (Cross-source merges with preferNew=false keep the union.)
    const newKeys = new Set(
      aNew.map((a) => subdivisionAreaIdentityKey(a)).filter(Boolean)
    );
    return [...map.entries()]
      .filter(([k]) => newKeys.has(k))
      .map(([, v]) => v.item);
  }
  return [...map.values()].map((v) => v.item);
}

/**
 * EEW First-Come & Anti-Downgrade Engine
 * Prevents slower API sources, duplicates, or stale/regressed reports from overwriting newer state.
 */
export function ingestEewEntry(
  prevList: EewEntry[],
  rawData: QuakeEvent,
  source: "DMDATA" | "WOLFX" | "P2P"
): {
  nextList: EewEntry[];
  entry: EewEntry;
  decision: "activate" | "merge" | "cancel" | "ignore";
  shouldUpgradeWarnSound: boolean;
  conflictsAdded: FieldConflict[];
} {
  const { event: data, metadata } = normalizeIncomingEvent(rawData, source);
  const h = data.earthquake?.hypocenter || {};
  const max = eewScaleMaxSafe(data);
  const serial = String(data.issue?.serial ?? data.issue?.report ?? data.serial ?? "");
  const serialNum = metadata.serialNum;
  const time = data.time || data.issue?.time || formatJstDateTime(Date.now());
  const announcedMs = metadata.announcedAtMs;
  const infoType = metadata.infoType;
  const isWarn = parseBooleanLike(data.isWarn) === true;
  const isFinal = parseBooleanLike(data.isFinal) === true || parseBooleanLike(data.issue?.isFinal) === true;
  if (
    PUBLIC_FEATURES.synthesizedEewAreas &&
    isWarn &&
    !data.cancelled &&
    !data.isAssumption &&
    (!data.areas || data.areas.length === 0) &&
    n(h.latitude) !== null &&
    n(h.longitude) !== null &&
    n(h.magnitude) !== null
  ) {
    data.areas = extractEewWarningAreas(h, { capScale: max >= 10 ? max : null });
  }
  const gKey = findMatchingEewGroupKey(data, prevList);

  const groupEntries = prevList.filter((x) => x.groupKey === gKey);
  const groupMaxSerial = groupEntries.reduce((m, x) => Math.max(m, x.serialNum), 0);
  const groupMaxAnnouncedMs = groupEntries.reduce(
    (m, x) => Math.max(m, x.announcedAtMs ?? (parseJstTimeMs(x.time) || 0)),
    0
  );
  const groupCancelled = groupEntries.some((x) => x.data.cancelled);
  const groupHadWarn = groupEntries.some((x) => x.isWarn);
  const groupFinal = groupEntries.some((x) => x.isFinal);

  const entry: EewEntry = {
    key: String(data.id || "EEW") + "_" + String(serial || time),
    groupKey: gKey,
    canonicalKey: data.canonicalKey || canonicalEventKey(data),
    serial,
    serialNum,
    source,
    receivedAt: Date.now(),
    announcedAtMs: Number.isFinite(announcedMs) ? announcedMs : undefined,
    isWarn: isWarn || groupHadWarn,
    isFinal,
    isOnePoint: !data.cancelled && Boolean(data.isOnePoint),
    time,
    label: h.name && !h.name.includes("調査中") ? h.name : groupEntries[0]?.label || (data.cancelled ? "EEW取消" : "震源情報"),
    scale: max,
    data: {
      ...data,
      source,
      receivedVia: data.receivedVia || (source === "DMDATA" ? "DMDATA.JP" : source === "WOLFX" ? "Wolfx" : "P2P"),
      canonicalKey: data.canonicalKey || canonicalEventKey(data),
    },
  };

  // Duplicate / cross-source same-serial merge check
  const dupIdx = prevList.findIndex(
    (x) =>
      (Boolean(entry.data.id) && x.data.id === entry.data.id) ||
      (x.groupKey === gKey && serial !== "" && String(x.serial) === serial) ||
      (x.groupKey === gKey &&
        serial === "" &&
        Number.isFinite(announcedMs) &&
        Math.abs((x.announcedAtMs ?? (parseJstTimeMs(x.time) || 0)) - announcedMs) <= 2000 &&
        Boolean(x.data.cancelled) === Boolean(entry.data.cancelled))
  );

  let nextList = [...prevList];
  if (dupIdx >= 0) {
    const old = nextList[dupIdx];

    // Exact same packet from same source -> ignore silently without mutating
    const oldPkt = buildPacketKey(old.data);
    const newPkt = metadata.packetKey;
    if (old.source === source && oldPkt === newPkt) {
      return {
        nextList: prevList,
        entry: old,
        decision: "ignore",
        shouldUpgradeWarnSound: false,
        conflictsAdded: [],
      };
    }

    // Already cancelled entry/group cannot be merged with or re-activated by stale same-serial packets
    if (groupCancelled || old.data.cancelled) {
      return {
        nextList: prevList,
        entry: old,
        decision: "ignore",
        shouldUpgradeWarnSound: false,
        conflictsAdded: [],
      };
    }

    // If existing is newer/richer and same source without correction, do not downgrade
    const oldAnnMs = old.announcedAtMs ?? (parseJstTimeMs(old.time) || 0);
    if (
      infoType !== "correction" &&
      Number.isFinite(announcedMs) &&
      oldAnnMs > announcedMs &&
      old.source === source
    ) {
      return {
        nextList: prevList,
        entry: old,
        decision: "ignore",
        shouldUpgradeWarnSound: false,
        conflictsAdded: [],
      };
    }

    const oldH = old.data.earthquake?.hypocenter || {};
    const newH = entry.data.earthquake?.hypocenter || {};
    const preferNewHypo =
      infoType === "correction" ||
      (Number.isFinite(announcedMs) && announcedMs > oldAnnMs) ||
      (n(oldH.latitude) === null && n(newH.latitude) !== null);

    const conflictsAdded = detectFieldConflicts({
      existingHypo: oldH,
      existingMaxScale: old.scale,
      existingSource: old.source,
      incomingHypo: newH,
      incomingMaxScale: entry.scale,
      incomingSource: source,
      resolutionForIncoming: preferNewHypo ? "accepted_incoming" : "merged",
      recordedAt: Date.now(),
    });
    const combinedConflicts = mergeConflicts(old.conflicts, conflictsAdded);

    const pickHypoName = () => {
      const nNew = newH.name || "";
      const nOld = oldH.name || "";
      if (preferNewHypo && nNew && !nNew.includes("調査中") && !nNew.includes("震源情報")) return nNew;
      if (nOld && !nOld.includes("調査中") && !nOld.includes("震源情報")) return nOld;
      return nNew || nOld;
    };

    const oldStations = n(old.data.detectedStations);
    const newStations = n(entry.data.detectedStations);
    const mergedStations =
      oldStations !== null && newStations !== null
        ? Math.max(oldStations, newStations)
        : newStations ?? oldStations;
    const oldRank = n(old.data.accuracyEpicenterRank);
    const newRank = n(entry.data.accuracyEpicenterRank);
    const mergedRank =
      oldRank !== null && newRank !== null
        ? Math.max(oldRank, newRank)
        : newRank ?? oldRank;
    const hasMultiStationProof =
      (mergedStations !== null && mergedStations >= 2) ||
      (mergedRank !== null && mergedRank >= 2 && mergedRank <= 8);
    const mergedOnePoint =
      !Boolean(old.data.cancelled || entry.data.cancelled) &&
      !hasMultiStationProof &&
      Boolean(old.data.isOnePoint || entry.data.isOnePoint);

    const oldMagVal = n(oldH.magnitude);
    const newMagVal = n(newH.magnitude);
    const oldDepVal = n(oldH.depth);
    const newDepVal = n(newH.depth);
    const validOldMag = oldMagVal !== null && oldMagVal > 1.0 ? oldH.magnitude : null;
    const validNewMag = newMagVal !== null && newMagVal > 1.0 ? newH.magnitude : null;
    const validOldDep = oldDepVal !== null && oldDepVal >= 0 ? oldH.depth : null;
    const validNewDep = newDepVal !== null && newDepVal >= 0 ? newH.depth : null;

    const mergedViaSet = new Set<string>([
      ...(old.data.receivedVia ? old.data.receivedVia.split("＋") : [old.source]),
      ...(entry.data.receivedVia ? entry.data.receivedVia.split("＋") : [source]),
    ]);
    const combinedVia = [...mergedViaSet].filter(Boolean).join("＋");

    const mergedData: QuakeEvent = {
      ...old.data,
      ...entry.data,
      id: old.data.id,
      canonicalKey: old.canonicalKey || entry.canonicalKey,
      source: old.source !== source ? "HYBRID" : source,
      receivedVia: combinedVia,
      isWarn: old.isWarn || isWarn,
      isFinal: old.isFinal || isFinal,
      cancelled: Boolean(old.data.cancelled || entry.data.cancelled),
      isAssumption:
        Boolean(old.data.isAssumption && entry.data.isAssumption) ||
        (!preferNewHypo && Boolean(old.data.isAssumption) && validNewMag === null),
      isOnePoint: mergedOnePoint,
      accuracyEpicenterRank: mergedRank,
      detectedStations: mergedStations,
      conflicts: combinedConflicts,
      areas: mergeEewAreas(old.data.areas, entry.data.areas, preferNewHypo),
      earthquake: {
        ...old.data.earthquake,
        ...(preferNewHypo ? entry.data.earthquake : {}),
        maxScale: Math.max(old.scale, entry.scale),
        hypocenter: {
          ...oldH,
          ...(preferNewHypo ? newH : {}),
          name: pickHypoName(),
          latitude: (preferNewHypo ? newH.latitude : oldH.latitude) ?? oldH.latitude ?? newH.latitude,
          longitude: (preferNewHypo ? newH.longitude : oldH.longitude) ?? oldH.longitude ?? newH.longitude,
          depth: (preferNewHypo ? validNewDep : validOldDep) ?? validOldDep ?? validNewDep,
          magnitude:
            preferNewHypo && validNewMag !== null
              ? validNewMag
              : validOldMag ?? validNewMag ?? oldH.magnitude ?? newH.magnitude,
        },
      },
    };
    const mergedEntry: EewEntry = {
      ...old,
      source: old.source !== source ? "HYBRID" : source,
      announcedAtMs: Number.isFinite(announcedMs) ? Math.max(oldAnnMs, announcedMs) : old.announcedAtMs,
      isWarn: old.isWarn || isWarn,
      isFinal: old.isFinal || isFinal,
      isOnePoint: mergedOnePoint,
      scale: Math.max(old.scale, entry.scale),
      label: pickHypoName() || old.label,
      conflicts: combinedConflicts,
      data: mergedData,
    };
    nextList.splice(dupIdx, 1, mergedEntry);

    if (!old.data.cancelled && entry.data.cancelled) {
      return {
        nextList,
        entry: mergedEntry,
        decision: "cancel",
        shouldUpgradeWarnSound: false,
        conflictsAdded,
      };
    }
    return {
      nextList,
      entry: mergedEntry,
      decision: oldPkt === newPkt ? "ignore" : "merge",
      shouldUpgradeWarnSound: !old.isWarn && isWarn,
      conflictsAdded,
    };
  }

  // Cancellation packet for this group
  if (data.cancelled) {
    if (groupCancelled) {
      return {
        nextList: prevList,
        entry,
        decision: "ignore",
        shouldUpgradeWarnSound: false,
        conflictsAdded: [],
      };
    }
    entry.data.lifecycleState = "eew_cancelled";
    nextList = [entry, ...nextList].slice(0, 120);
    return {
      nextList,
      entry,
      decision: "cancel",
      shouldUpgradeWarnSound: false,
      conflictsAdded: [],
    };
  }

  // Terminal cancellation guard: do NOT resurrect or pollute cancelled group with stale packets
  if (groupCancelled) {
    return {
      nextList: prevList,
      entry,
      decision: "ignore",
      shouldUpgradeWarnSound: false,
      conflictsAdded: [],
    };
  }

  // Strict Anti-Downgrade: reject older serials arriving late without inserting them into nextList!
  if (groupEntries.length > 0 && serialNum > 0 && serialNum < groupMaxSerial) {
    return {
      nextList: prevList,
      entry,
      decision: "ignore",
      shouldUpgradeWarnSound: false,
      conflictsAdded: [],
    };
  }

  // Reject stale announcement timestamp when serial is missing or equal without correction
  if (
    groupEntries.length > 0 &&
    infoType !== "correction" &&
    ((groupFinal && serialNum <= groupMaxSerial) ||
      (serialNum === 0 &&
        Number.isFinite(announcedMs) &&
        groupMaxAnnouncedMs > 0 &&
        announcedMs < groupMaxAnnouncedMs))
  ) {
    return {
      nextList: prevList,
      entry,
      decision: "ignore",
      shouldUpgradeWarnSound: false,
      conflictsAdded: [],
    };
  }

  // Detect any cross-source field divergence against latest report in this EEW group
  const latestGroupEntry = groupEntries[0];
  const conflictsAdded = latestGroupEntry
    ? detectFieldConflicts({
        existingHypo: latestGroupEntry.data.earthquake?.hypocenter,
        existingMaxScale: latestGroupEntry.scale,
        existingSource: latestGroupEntry.source,
        incomingHypo: h,
        incomingMaxScale: max,
        incomingSource: source,
        resolutionForIncoming: "accepted_incoming",
        recordedAt: Date.now(),
      })
    : [];
  const mergedGroupConflicts = mergeConflicts(latestGroupEntry?.conflicts, conflictsAdded);
  if (mergedGroupConflicts.length) {
    entry.conflicts = mergedGroupConflicts;
    entry.data.conflicts = mergedGroupConflicts;
  }
  entry.data.lifecycleState = isFinal
    ? "awaiting_post_quake"
    : groupEntries.length > 0
      ? "eew_updating"
      : "eew_received";

  nextList = [entry, ...nextList].slice(0, 120);

  return {
    nextList,
    entry,
    decision: "activate",
    shouldUpgradeWarnSound: groupEntries.length > 0 && !groupHadWarn && isWarn,
    conflictsAdded,
  };
}

function eewScaleMaxSafe(data?: QuakeEvent | null): number {
  return eewMaxScale(data);
}

export function buildEewGroups(entries: EewEntry[]): EewGroup[] {
  const map = new Map<string, EewGroup>();
  for (const item of entries) {
    const key = item.groupKey;
    if (!map.has(key)) {
      map.set(key, {
        key,
        time: item.time,
        label: item.label,
        scale: item.scale,
        isWarn: item.isWarn,
        maxSerial: item.serialNum,
        isFinal: item.isFinal,
        isCancelled: Boolean(item.data.cancelled),
        reports: [],
      });
    }
    const g = map.get(key)!;
    g.reports.push(item);
    if (item.scale > g.scale) g.scale = item.scale;
    if (item.isWarn) g.isWarn = true;
    if (item.serialNum > g.maxSerial) g.maxSerial = item.serialNum;
    if (item.isFinal) g.isFinal = true;
    if (item.data.cancelled) g.isCancelled = true;
    if (item.label && !item.label.includes("EEW取消") && !item.label.includes("震源情報")) {
      g.label = item.label;
    }
  }

  const now = syncedNowMs();
  const groups = [...map.values()];
  for (const g of groups) {
    g.reports.sort(
      (a, b) =>
        (b.serialNum || 0) - (a.serialNum || 0) ||
        (b.announcedAtMs ?? (parseJstTimeMs(b.time) || 0)) -
          (a.announcedAtMs ?? (parseJstTimeMs(a.time) || 0))
    );
    const newest = g.reports[0];
    const tMs = parseJstTimeMs(newest.time);
    const finished = Number.isFinite(tMs) && now - tMs > 180000;
    g.reports.forEach((r, idx) => {
      r.isFinal = Boolean(
        r.isFinal ||
          r.data?.isFinal ||
          r.data?.issue?.isFinal ||
          (finished && idx === 0 && !r.data?.cancelled)
      );
    });
  }

  return groups.sort((a, b) => (parseJstTimeMs(b.time) || 0) - (parseJstTimeMs(a.time) || 0));
}

export function resolveEewWindowTopTime(params: {
  historicalOriginTime?: string | null;
  selectedEewKey?: string | null;
  filteredEewGroups: EewGroup[];
  eewGroups: EewGroup[];
  fallbackTime?: string | null;
}): string | undefined {
  if (params.historicalOriginTime) return params.historicalOriginTime;
  const selectedGroup = params.selectedEewKey
    ? params.filteredEewGroups.find((g) => g.reports.some((r) => r.data.id === params.selectedEewKey)) ||
      params.eewGroups.find((g) => g.reports.some((r) => r.data.id === params.selectedEewKey))
    : undefined;
  return (
    selectedGroup?.time ||
    params.filteredEewGroups[0]?.time ||
    params.eewGroups[0]?.time ||
    params.fallbackTime ||
    undefined
  );
}

function eventOriginMs(ev: QuakeEvent): number {
  return extractOriginMs(ev);
}

function pointExactCoordCount(ev: QuakeEvent): number {
  if (!Array.isArray(ev.points)) return 0;
  let c = 0;
  for (const p of ev.points) {
    if (n(p.latitude ?? p.lat) !== null && n(p.longitude ?? p.lon ?? p.lng) !== null) c++;
  }
  return c;
}

/**
 * Determine if two earthquake events represent the exact same seismic event.
 */
export function areSameEarthquake(
  a: QuakeEvent | null | undefined,
  b: QuakeEvent | null | undefined
): boolean {
  return resolveSameEarthquake(a, b);
}

export interface AssociatedQuakeDetails {
  hypoName: string;
  latitude: number | null;
  longitude: number | null;
  depth: number | null;
  magnitude: number | null;
  maxScale: number | null;
  maxLabel: string;
  tsunamiText: string;
  isTsunamiWarning: boolean;
  isTsunamiSafe: boolean;
  supplementSource: string;
  hypoSourceKind: "confirmed" | "estimated" | "assumption" | "unknown";
  hasHypo: boolean;
  points?: any[];
}

export function findRelatedQuakeInfo(
  current: QuakeEvent | null | undefined,
  history: QuakeEvent[],
  eewEntries: EewEntry[] = []
): AssociatedQuakeDetails {
  const currentEq = current?.earthquake || {};
  const currentHypo = currentEq.hypocenter || {};
  const currentHypoName = norm(currentHypo.name || "");
  const currentIsEew = current?.issue?.type === "EEW" || current?.code === 556;

  if (current?.hypoPending) {
    const rawScale = n(currentEq.maxScale);
    const maxScale = rawScale !== null && rawScale >= 0 ? rawScale : null;
    const maxLabel = maxScale !== null ? scaleName(maxScale) : "未発表";
    return {
      hypoName: "震源調査中",
      latitude: null,
      longitude: null,
      depth: null,
      magnitude: null,
      maxScale: rawScale,
      maxLabel,
      tsunamiText: "",
      isTsunamiWarning: false,
      isTsunamiSafe: false,
      supplementSource: "",
      hypoSourceKind: "unknown",
      hasHypo: false,
      points: undefined,
    };
  }

  const currentHasRealHypo = Boolean(
    currentHypoName &&
      !currentHypoName.includes("調査中") &&
      !currentHypoName.includes("震源情報") &&
      n(currentHypo.latitude) !== null &&
      n(currentHypo.longitude) !== null
  );

  let hypoName = currentHypo.name || "";
  let latitude = n(currentHypo.latitude);
  let longitude = n(currentHypo.longitude);
  let depth = n(currentHypo.depth);
  let magnitude = n(currentHypo.magnitude);
  let supplementSource = "";
  let hypoSourceKind: AssociatedQuakeDetails["hypoSourceKind"] = currentIsEew
    ? current?.isAssumption
      ? "assumption"
      : "estimated"
    : currentHasRealHypo
      ? "confirmed"
      : "unknown";
  let associatedPoints: any[] | undefined = undefined;

  // 1. Search ONLY confirmed reports for confirmed hypocenter if missing on current (ScalePrompt or EEW lookup)
  if (!currentHasRealHypo && current) {
    for (const other of history) {
      if (other === current) continue;
      if (areSameEarthquake(current, other)) {
        const oH = other.earthquake?.hypocenter;
        const oName = norm(oH?.name || "");
        if (oName && !oName.includes("調査中") && !oName.includes("震源情報")) {
          hypoName = oH?.name || "";
          latitude = n(oH?.latitude);
          longitude = n(oH?.longitude);
          depth = n(oH?.depth);
          magnitude = n(oH?.magnitude);
          supplementSource = other.issue?.type === "Destination" ? "震源情報" : "各地震度情報";
          hypoSourceKind = "confirmed";
          break;
        }
      }
    }

    // 2. If still no confirmed hypocenter and current is a ScalePrompt, check ONLY strictly matched EEW as reference
    if (!supplementSource && current.issue?.type === "ScalePrompt") {
      for (const eew of eewEntries) {
        if (!eew.data.cancelled && areSameEarthquake(current, eew.data)) {
          const eH = eew.data.earthquake?.hypocenter;
          const eName = norm(eH?.name || "");
          if (eName && !eName.includes("調査中") && !eName.includes("震源情報") && n(eH?.latitude) !== null) {
            hypoName = eH?.name || "";
            latitude = n(eH?.latitude);
            longitude = n(eH?.longitude);
            depth = n(eH?.depth);
            // Never surface dummy assumption M1.0 from EEW as valid magnitude
            const eMag = n(eH?.magnitude);
            magnitude = eew.data.isAssumption && eMag !== null && eMag <= 1.0 ? null : eMag;
            supplementSource = "EEW推定・参考";
            hypoSourceKind = eew.data.isAssumption ? "assumption" : "estimated";
            break;
          }
        }
      }
    }
  }

  // Resolve dummy (<= 1.0 from PLUM/assumption) or missing magnitude: prefer confirmed history first, EEW only when current itself is EEW
  if ((magnitude === null || magnitude <= 1.0) && current) {
    for (const other of history) {
      if (other === current) continue;
      if (areSameEarthquake(current, other)) {
        const oH = other.earthquake?.hypocenter;
        const oMag = n(oH?.magnitude);
        if (oMag !== null && oMag > 1.0) {
          magnitude = oMag;
          break;
        }
      }
    }
    if ((magnitude === null || magnitude <= 1.0) && currentIsEew) {
      for (const eew of eewEntries) {
        if (!eew.data.cancelled && areSameEarthquake(current, eew.data)) {
          const eH = eew.data.earthquake?.hypocenter;
          const eMag = n(eH?.magnitude);
          if (eMag !== null && eMag > 1.0) {
            magnitude = eMag;
            break;
          }
        }
      }
    }
    if (magnitude !== null && magnitude <= 1.0) {
      magnitude = null;
    }
  }

  // 3. Resolve maxScale from confirmed reports only (never mix EEW predicted maxScale into confirmed cards)
  let maxScale = n(currentEq.maxScale);
  if (currentIsEew && maxScale !== null && (maxScale < 10 || maxScale > 70)) {
    maxScale = -1;
  }
  if ((maxScale === null || maxScale < 0) && current) {
    for (const other of history) {
      if (other === current) continue;
      if (areSameEarthquake(current, other)) {
        const oScale = n(other.earthquake?.maxScale);
        if (oScale !== null && oScale >= 0) {
          maxScale = oScale;
          if (Array.isArray(other.points) && other.points.length > 0) {
            associatedPoints = other.points;
          }
          break;
        }
      }
    }
  }

  const hasHypo = Boolean(hypoName && !hypoName.includes("調査中") && !hypoName.includes("震源情報"));
  const maxLabel =
    maxScale !== null && maxScale >= 0 && !(currentIsEew && (maxScale < 10 || maxScale > 70))
      ? scaleName(maxScale)
      : current?.issue?.type === "Destination"
        ? "観測震度なし"
        : currentIsEew
          ? "不明"
          : "未発表";

  // 4. Resolve Tsunami info from confirmed reports (never let fallback/provisional text mask confirmed safe/warning)
  const bestTsunami = {
    ...resolveNormalizedTsunamiPair(currentEq.domesticTsunami, currentEq.tsunamiNotice),
  };
  let bestTsunamiMs = parseJstTimeMs(current?.issue?.time || current?.time || "") || 0;

  if (current) {
    for (const other of history) {
      if (other === current) continue;
      if (areSameEarthquake(current, other)) {
        const oEq = other.earthquake || {};
        const oPair = resolveNormalizedTsunamiPair(oEq.domesticTsunami, oEq.tsunamiNotice);
        const oMs = parseJstTimeMs(other.issue?.time || other.time || "") || 0;
        const allowUpdate =
          bestTsunami.rank < 2
            ? oPair.rank > bestTsunami.rank
            : oMs > bestTsunamiMs
              ? oPair.rank >= 2 && oPair.rank !== bestTsunami.rank
              : oMs === bestTsunamiMs && oPair.rank > bestTsunami.rank && oPair.rank >= 3;
        if (allowUpdate) {
          bestTsunami.domesticTsunami = oPair.domesticTsunami;
          bestTsunami.tsunamiNotice = oPair.tsunamiNotice;
          bestTsunami.rank = oPair.rank;
          if (oMs > 0) bestTsunamiMs = oMs;
        }
      }
    }
  }

  const tsunamiText =
    bestTsunami.tsunamiNotice ||
    (bestTsunami.domesticTsunami ? tsunamiNoticeFromDomestic(bestTsunami.domesticTsunami) : "");
  const isTsunamiWarning =
    bestTsunami.rank >= 4 ||
    bestTsunami.domesticTsunami === "Watch" ||
    bestTsunami.domesticTsunami === "Warning" ||
    bestTsunami.domesticTsunami === "MajorWarning" ||
    Boolean(
      tsunamiText.includes("警報") ||
        (tsunamiText.includes("注意") && !tsunamiText.includes("今後の情報に注意"))
    );
  const isTsunamiSafe =
    !isTsunamiWarning &&
    (bestTsunami.rank === 2 ||
      bestTsunami.rank === 3 ||
      bestTsunami.domesticTsunami === "None" ||
      bestTsunami.domesticTsunami === "NonEffective" ||
      Boolean(
        tsunamiText.includes("心配なし") ||
          tsunamiText.includes("心配はありません") ||
          tsunamiText.includes("海面変動")
      ));

  return {
    hypoName: hypoName || (current?.issue?.type === "ScalePrompt" ? "震源調査中" : "震源情報"),
    latitude,
    longitude,
    depth,
    magnitude,
    maxScale,
    maxLabel,
    tsunamiText,
    isTsunamiWarning,
    isTsunamiSafe,
    supplementSource,
    hypoSourceKind,
    hasHypo,
    points: associatedPoints,
  };
}

export function shouldShowPromptHypoCard(
  layoutMode: "eew" | "prompt" | "detail",
  selected: QuakeEvent | null | undefined,
  relatedInfo: AssociatedQuakeDetails
): boolean {
  if (layoutMode !== "prompt" || !selected) return false;
  if (selected.hypoPending) return false;
  return relatedInfo.hypoSourceKind === "confirmed" && relatedInfo.hasHypo;
}

export interface ConfirmedSideReportItem {
  key: string;
  stage: "prompt" | "destination" | "detail";
  label: string;
  event: QuakeEvent;
}

export function buildConfirmedSideReports(params: {
  selConfirmed: QuakeEvent | null | undefined;
  selected: QuakeEvent | null | undefined;
  history: QuakeEvent[];
  replayConfirmedReports?: ConfirmedSideReportItem[];
  replayActiveConfirmedKey?: string | null;
}): {
  items: ConfirmedSideReportItem[];
  activeKey: string | null;
} {
  if (Array.isArray(params.replayConfirmedReports) && params.replayConfirmedReports.length > 0) {
    return {
      items: params.replayConfirmedReports,
      activeKey: params.replayActiveConfirmedKey ?? params.replayConfirmedReports[0].key,
    };
  }

  const selConfirmed = params.selConfirmed;
  if (!selConfirmed) {
    return { items: [], activeKey: null };
  }

  const pool = Array.isArray(params.history) ? params.history : [];
  const siblings: QuakeEvent[] = [];
  const seenIds = new Set<string>();
  const addUnique = (ev: QuakeEvent | null | undefined) => {
    if (!ev || ev.issue?.type === "EEW" || ev.code === 556) return;
    const eid = `${idOf(ev)}|${ev.issue?.type || ""}`;
    if (seenIds.has(eid)) return;
    seenIds.add(eid);
    siblings.push(ev);
  };

  const selId = idOf(selConfirmed);
  for (const h of pool) {
    const hId = idOf(h);
    if ((selId && hId && hId === selId) || areConfirmedSiblingReports(h, selConfirmed)) {
      addUnique(h);
    }
  }
  addUnique(selConfirmed);

  let detailRep: QuakeEvent | null = null;
  let destRep: QuakeEvent | null = null;
  let promptRep: QuakeEvent | null = null;
  let otherRep: QuakeEvent | null = null;

  for (const s of siblings) {
    const t = s.issue?.type || "";
    if (t === "DetailScale" || t === "ScaleAndDestination") {
      if (
        !detailRep ||
        pointExactCoordCount(s) > pointExactCoordCount(detailRep) ||
        (s.points?.length || 0) > (detailRep.points?.length || 0)
      ) {
        detailRep = s;
      }
    } else if (t === "Destination") {
      if (!destRep || (s.earthquake?.hypocenter?.name && !destRep.earthquake?.hypocenter?.name)) {
        destRep = s;
      }
    } else if (t === "ScalePrompt") {
      if (!promptRep || (s.points?.length || 0) >= (promptRep.points?.length || 0)) {
        promptRep = s;
      }
    } else if (!otherRep) {
      otherRep = s;
    }
  }

  const items: ConfirmedSideReportItem[] = [];
  let detailKey: string | null = null;
  let destKey: string | null = null;
  let promptKey: string | null = null;

  if (detailRep) {
    detailKey = `${idOf(detailRep)}:detail`;
    items.push({
      key: detailKey,
      stage: "detail",
      label: `各地震度 震度${qmShortScale(detailRep.earthquake?.maxScale)}`,
      event: detailRep,
    });
  }

  if (destRep) {
    destKey = `${idOf(destRep)}:destination`;
    const promptScale = n(promptRep?.earthquake?.maxScale);
    const destScale = n(destRep.earthquake?.maxScale);
    const destEvent: QuakeEvent = {
      ...destRep,
      hypoPending: false,
      points:
        Array.isArray(promptRep?.points) && promptRep.points.length > 0
          ? promptRep.points
          : destRep.points,
      earthquake: {
        ...destRep.earthquake,
        maxScale:
          destScale !== null && destScale >= 10
            ? destScale
            : promptScale !== null && promptScale >= 10
              ? promptScale
              : destRep.earthquake?.maxScale,
      },
    };
    items.push({
      key: destKey,
      stage: "destination",
      label: "震源情報",
      event: destEvent,
    });
  }

  if (promptRep) {
    promptKey = `${idOf(promptRep)}:prompt`;
    const promptEvent: QuakeEvent =
      destRep || detailRep
        ? {
            ...promptRep,
            hypoPending: true,
            earthquake: {
              ...promptRep.earthquake,
              domesticTsunami: undefined,
              tsunamiNotice: undefined,
              hypocenter: {
                name: "震源調査中",
                latitude: null,
                longitude: null,
                depth: null,
                magnitude: null,
              },
            },
          }
        : promptRep;
    items.push({
      key: promptKey,
      stage: "prompt",
      label: `震度速報 震度${qmShortScale(promptRep.earthquake?.maxScale)}`,
      event: promptEvent,
    });
  }

  if (items.length === 0 && otherRep) {
    const otherKey = `${idOf(otherRep)}:other`;
    items.push({
      key: otherKey,
      stage: "detail",
      label: `各地震度 震度${qmShortScale(otherRep.earthquake?.maxScale)}`,
      event: otherRep,
    });
  }

  let activeKey: string | null = items[0]?.key ?? null;
  const selected = params.selected;
  if (selected && selected.issue?.type !== "EEW") {
    const selType = selected.issue?.type || "";
    if (selected.hypoPending && promptKey) {
      activeKey = promptKey;
    } else if (selType === "Destination" && destKey) {
      activeKey = destKey;
    } else if (selType === "ScalePrompt") {
      if (destKey && !selected.hypoPending) {
        const sH = selected.earthquake?.hypocenter;
        const hasConfirmedHypo = Boolean(
          sH?.name &&
            !sH.name.includes("調査中") &&
            !sH.name.includes("震源情報") &&
            n(sH.latitude) !== null &&
            n(sH.longitude) !== null
        );
        activeKey = hasConfirmedHypo ? destKey : promptKey ?? items[0]?.key ?? null;
      } else {
        activeKey = promptKey ?? items[0]?.key ?? null;
      }
    } else if (detailKey) {
      activeKey = detailKey;
    }
  }

  return { items, activeKey };
}

function enrichPromptWithHypo(promptItem: QuakeEvent, hypoSource: QuakeEvent): QuakeEvent {
  const hInc = hypoSource.earthquake?.hypocenter;
  if (!hInc || (n(hInc.latitude) === null && (!hInc.name || hInc.name.includes("調査中")))) {
    return promptItem;
  }
  const curH = promptItem.earthquake?.hypocenter;
  const conflicts = mergeConflicts(
    promptItem.conflicts,
    detectFieldConflicts({
      existingHypo: curH,
      existingMaxScale: promptItem.earthquake?.maxScale,
      existingTsunami: promptItem.earthquake?.domesticTsunami,
      existingSource: promptItem.receivedVia || promptItem.source || "P2P",
      incomingHypo: hInc,
      incomingMaxScale: hypoSource.earthquake?.maxScale,
      incomingTsunami: hypoSource.earthquake?.domesticTsunami,
      incomingSource: hypoSource.receivedVia || hypoSource.source || "P2P",
      resolutionForIncoming: "merged",
      recordedAt: Date.now(),
    })
  );
  const promptAnnMs = extractAnnouncedMs(promptItem);
  const hypoAnnMs = extractAnnouncedMs(hypoSource);
  const mergedTsunami = mergeTsunamiInfo(promptItem.earthquake, hypoSource.earthquake, {
    preferIncoming: true,
    existingTimeMs: promptAnnMs,
    incomingTimeMs: hypoAnnMs,
    incomingIsOlder:
      Number.isFinite(promptAnnMs) && Number.isFinite(hypoAnnMs) && hypoAnnMs < promptAnnMs,
  });
  return {
    ...promptItem,
    conflicts: conflicts.length ? conflicts : promptItem.conflicts,
    earthquake: {
      ...promptItem.earthquake,
      domesticTsunami: mergedTsunami.domesticTsunami,
      tsunamiNotice: mergedTsunami.tsunamiNotice,
      tsunamiCancelled: mergedTsunami.tsunamiCancelled,
      hypocenter: {
        ...curH,
        name: hInc.name && !hInc.name.includes("調査中") ? hInc.name : curH?.name,
        latitude: hInc.latitude ?? curH?.latitude,
        longitude: hInc.longitude ?? curH?.longitude,
        depth: hInc.depth ?? curH?.depth,
        magnitude:
          n(hInc.magnitude) !== null && n(hInc.magnitude)! > 1.0 ? hInc.magnitude : curH?.magnitude,
      },
    },
  };
}

export function mergeQuakePoints(
  curPoints: QuakePoint[] | undefined,
  incPoints: QuakePoint[] | undefined,
  reportType: string,
  isCorrection: boolean,
  preferInc: boolean
): QuakePoint[] {
  const curList = Array.isArray(curPoints) ? curPoints : [];
  const incList = Array.isArray(incPoints) ? incPoints : [];
  const sourceCur = isCorrection && incList.length > 0 ? [] : curList;
  const sourceInc = isCorrection && incList.length === 0 ? curList : incList;
  if (sourceCur.length === 0 && sourceInc.length === 0) return [];

  const allPoints = [...sourceCur, ...sourceInc];
  const isAreaMode =
    reportType === "ScalePrompt" ||
    (allPoints.length > 0 && allPoints.every((p) => p?.isArea !== false) && allPoints.some((p) => p?.isArea));

  const pointKey = (pt: QuakePoint): string => {
    if (isAreaMode || pt.isArea) {
      const areaKey = subdivisionAreaIdentityKey(pt);
      if (areaKey) return areaKey;
    }
    return detailStationIdentityKey(pt);
  };

  const isCoarseCoord = (p: QuakePoint): boolean => {
    const plat = n(p.latitude ?? p.lat);
    const plon = n(p.longitude ?? p.lon ?? p.lng);
    if (plat === null || plon === null) return false;
    return (
      Math.abs(plat * 100 - Math.round(plat * 100)) < 1e-7 &&
      Math.abs(plon * 100 - Math.round(plon * 100)) < 1e-7
    );
  };

  const mergedMap = new Map<string, { pt: QuakePoint; fromIncoming: boolean }>();

  const upsert = (pt: QuakePoint, incoming: boolean) => {
    if (!pt || typeof pt !== "object") return;
    let key = pointKey(pt);
    const isStationKey = key.startsWith("ST:");
    if (isStationKey) {
      const parts = key.split("|");
      const baseCoordlessKey = parts.length >= 2 ? `${parts[0]}|${parts[1]}` : "";
      const hasCoordSuffix = parts.length >= 3 && Boolean(parts[2]);
      if (hasCoordSuffix && baseCoordlessKey) {
        const coordlessPrev = mergedMap.get(baseCoordlessKey);
        if (coordlessPrev && coordlessPrev.fromIncoming !== incoming && !mergedMap.has(key)) {
          mergedMap.delete(baseCoordlessKey);
          mergedMap.set(key, coordlessPrev);
        } else if (!mergedMap.has(key)) {
          const ptCoarse = isCoarseCoord(pt);
          const ptLat = n(pt.latitude ?? pt.lat);
          const ptLon = n(pt.longitude ?? pt.lon ?? pt.lng);
          const prefix = `${baseCoordlessKey}|`;
          const crossMatches: Array<[string, { pt: QuakePoint; fromIncoming: boolean }]> = [];
          for (const [existingKey, existingEntry] of mergedMap.entries()) {
            if (existingKey.startsWith(prefix) && existingEntry.fromIncoming !== incoming) {
              crossMatches.push([existingKey, existingEntry]);
            }
          }
          if (crossMatches.length === 1 && ptLat !== null && ptLon !== null) {
            const [existingKey, existingEntry] = crossMatches[0];
            const prevCoarse = isCoarseCoord(existingEntry.pt);
            const prevLat = n(existingEntry.pt.latitude ?? existingEntry.pt.lat);
            const prevLon = n(existingEntry.pt.longitude ?? existingEntry.pt.lon ?? existingEntry.pt.lng);
            if (
              prevLat !== null &&
              prevLon !== null &&
              prevCoarse !== ptCoarse &&
              distKm({ lat: prevLat, lng: prevLon }, { lat: ptLat, lng: ptLon }) <= 15
            ) {
              if (prevCoarse && !ptCoarse) {
                mergedMap.delete(existingKey);
                mergedMap.set(key, existingEntry);
              } else if (!prevCoarse && ptCoarse) {
                key = existingKey;
              }
            }
          }
        }
      } else if (!hasCoordSuffix && baseCoordlessKey) {
        const prefix = `${baseCoordlessKey}|`;
        const matches: string[] = [];
        for (const existingKey of mergedMap.keys()) {
          if (existingKey.startsWith(prefix)) matches.push(existingKey);
        }
        if (matches.length === 1) {
          key = matches[0];
        }
      }
    }

    const prevEntry = mergedMap.get(key);
    if (!prevEntry) {
      mergedMap.set(key, { pt, fromIncoming: incoming });
      return;
    }

    const prev = prevEntry.pt;
    const prevScale = scaleValue(prev.scale ?? prev.maxScale ?? prev.scaleTo ?? prev.scaleFrom) ?? -1;
    const nextScale = scaleValue(pt.scale ?? pt.maxScale ?? pt.scaleTo ?? pt.scaleFrom) ?? -1;
    const isCrossUpdate = incoming && !prevEntry.fromIncoming;
    const resolvedScale = isCrossUpdate
      ? preferInc
        ? nextScale >= 0
          ? nextScale
          : prevScale
        : prevScale >= 0
          ? prevScale
          : nextScale
      : Math.max(prevScale, nextScale);

    const prevHasCoords = n(prev.latitude ?? prev.lat) !== null && n(prev.longitude ?? prev.lon ?? prev.lng) !== null;
    const nextHasCoords = n(pt.latitude ?? pt.lat) !== null && n(pt.longitude ?? pt.lon ?? pt.lng) !== null;
    const prevCoarse = prevHasCoords && isCoarseCoord(prev);
    const nextCoarse = nextHasCoords && isCoarseCoord(pt);
    const useNextCoords =
      nextHasCoords &&
      (!prevHasCoords || (prevCoarse && !nextCoarse) || (incoming && preferInc && !(!prevCoarse && nextCoarse)));
    const useIncomingFields = isCrossUpdate ? preferInc : incoming;

    mergedMap.set(key, {
      fromIncoming: prevEntry.fromIncoming || incoming,
      pt: {
        ...prev,
        ...(useIncomingFields ? pt : {}),
        scale: resolvedScale >= 0 ? resolvedScale : pt.scale ?? prev.scale,
        latitude: useNextCoords ? (pt.latitude ?? pt.lat) : (prev.latitude ?? prev.lat ?? pt.latitude ?? pt.lat),
        longitude: useNextCoords
          ? (pt.longitude ?? pt.lon ?? pt.lng)
          : (prev.longitude ?? prev.lon ?? prev.lng ?? pt.longitude ?? pt.lon ?? pt.lng),
        stationCode: (useIncomingFields ? pt.stationCode || prev.stationCode : prev.stationCode || pt.stationCode),
        areaCode: (useIncomingFields ? pt.areaCode || prev.areaCode : prev.areaCode || pt.areaCode),
        pref: useIncomingFields ? pt.pref || prev.pref : prev.pref || pt.pref,
        addr: useIncomingFields ? pt.addr || prev.addr : prev.addr || pt.addr,
        isArea: isAreaMode ? true : prev.isArea ?? pt.isArea,
      },
    });
  };

  for (const pt of sourceCur) upsert(pt, false);
  for (const pt of sourceInc) upsert(pt, true);

  return [...mergedMap.values()].map((entry) => entry.pt);
}

/**
 * Hybrid Merger for Confirmed Earthquakes (JMA Official JSON + P2PQuake WebSocket)
 * Enforces strict event identity, chronological/correction precedence, conflict tracking,
 * and out-of-order protection without ever merging distinct earthquakes.
 */
export function mergeConfirmedEvents(
  existing: QuakeEvent[],
  incomingList: QuakeEvent[]
): { merged: QuakeEvent[]; newlyAdded: QuakeEvent[]; updatedEvents: QuakeEvent[] } {
  const list = [...existing];
  const newlyAdded: QuakeEvent[] = [];
  const updatedEvents: QuakeEvent[] = [];

  for (const rawInc of incomingList) {
    const { event: normInc, metadata } = normalizeIncomingEvent(rawInc, rawInc.source);
    const inc: QuakeEvent = {
      ...normInc,
      source: normInc.source || "P2P",
      receivedVia:
        normInc.receivedVia ||
        (normInc.source === "JMA"
          ? "気象庁公式"
          : normInc.source === "DMDATA"
            ? "DMDATA.JP"
            : "P2P"),
      firstReceivedAt: normInc.firstReceivedAt || Date.now(),
      canonicalKey: normInc.canonicalKey || canonicalEventKey(normInc),
    };

    const incType = inc.issue?.type || "";
    const incEvId = extractExplicitEventId(inc);
    const incAnnMs = metadata.announcedAtMs;
    const incSerial = metadata.serialNum;
    const isCorrection = metadata.infoType === "correction";

    const incIdStr = idOf(inc);
    const matchIdx = list.findIndex((cur) => {
      const curEvId = extractExplicitEventId(cur);
      if (curEvId && incEvId && curEvId !== incEvId) return false;
      const curIdStr = idOf(cur);
      if (curIdStr && incIdStr && curIdStr === incIdStr) return true;
      if ((cur.issue?.type || "") !== incType) return false;
      return resolveSameEarthquake(cur, inc);
    });

    if (matchIdx < 0) {
      // Out-of-order ScalePrompt arriving after Destination or DetailScale inherits confirmed hypocenter
      let preparedInc = inc;
      if (incType === "ScalePrompt") {
        for (const existingItem of list) {
          if (
            (existingItem.issue?.type === "Destination" || existingItem.issue?.type === "DetailScale") &&
            resolveSameEarthquake(existingItem, preparedInc)
          ) {
            preparedInc = enrichPromptWithHypo(preparedInc, existingItem);
            break;
          }
        }
      }

      list.push(preparedInc);
      newlyAdded.push(preparedInc);

      // When Destination or DetailScale arrives after ScalePrompt, enrich that ScalePrompt
      if (incType === "Destination" || incType === "DetailScale") {
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          if (item.issue?.type === "ScalePrompt" && resolveSameEarthquake(item, preparedInc)) {
            list[i] = enrichPromptWithHypo(item, preparedInc);
          }
        }
      }
    } else {
      const cur = list[matchIdx];
      const curAnnMs = extractAnnouncedMs(cur);
      const curSerial = extractSerialNum(cur);

      // Exact packet deduplication
      if (cur.source === inc.source && buildPacketKey(cur) === metadata.packetKey) {
        continue;
      }

      // Chronological / serial anti-downgrade guard for same source & report type
      if (
        !isCorrection &&
        cur.source === inc.source &&
        ((curSerial > 0 && incSerial > 0 && incSerial < curSerial) ||
          (Number.isFinite(curAnnMs) && Number.isFinite(incAnnMs) && incAnnMs < curAnnMs))
      ) {
        continue;
      }

      const curExact = pointExactCoordCount(cur);
      const incExact = pointExactCoordCount(inc);
      const curPointsLen = cur.points?.length || 0;
      const incPointsLen = inc.points?.length || 0;

      const newerIncTime =
        isCorrection ||
        (Number.isFinite(incAnnMs) && (!Number.isFinite(curAnnMs) || incAnnMs > curAnnMs)) ||
        (incSerial > curSerial && curSerial > 0);

      // Avoid redundant point array churn on periodic polls when HYBRID already absorbed this source
      const curViaTokens = cur.receivedVia ? cur.receivedVia.split("＋") : [];
      if (
        !isCorrection &&
        cur.source === "HYBRID" &&
        inc.source &&
        curViaTokens.includes(inc.source) &&
        !newerIncTime &&
        incSerial <= curSerial &&
        incExact <= curExact &&
        incPointsLen <= curPointsLen
      ) {
        continue;
      }

      // Prefer JMA official points/coordinates or richer/newer station lists
      const useIncPoints =
        isCorrection ||
        incExact > curExact ||
        (incExact === curExact && incPointsLen > curPointsLen) ||
        (inc.source === "JMA" && incPointsLen >= curPointsLen && incPointsLen > 0) ||
        (newerIncTime && incPointsLen > 0 && (incExact >= curExact || cur.source === inc.source));

      const sources = new Set<string>([
        ...(cur.receivedVia ? cur.receivedVia.split("＋") : []),
        ...(inc.receivedVia ? inc.receivedVia.split("＋") : []),
      ]);
      const combinedVia = [...sources].join("＋");

      const preferIncHypo =
        isCorrection ||
        inc.source === "JMA" ||
        (cur.source !== "JMA" && newerIncTime) ||
        Boolean(
          (!cur.earthquake?.hypocenter?.name || cur.earthquake.hypocenter.name.includes("調査中")) &&
            inc.earthquake?.hypocenter?.name &&
            !inc.earthquake.hypocenter.name.includes("調査中")
        );

      const conflictsAdded = detectFieldConflicts({
        existingHypo: cur.earthquake?.hypocenter,
        existingMaxScale: cur.earthquake?.maxScale,
        existingTsunami: cur.earthquake?.domesticTsunami,
        existingSource: cur.receivedVia || cur.source || "P2P",
        incomingHypo: inc.earthquake?.hypocenter,
        incomingMaxScale: inc.earthquake?.maxScale,
        incomingTsunami: inc.earthquake?.domesticTsunami,
        incomingSource: inc.receivedVia || inc.source || "P2P",
        resolutionForIncoming: preferIncHypo ? "accepted_incoming" : "kept_existing",
        recordedAt: Date.now(),
      });
      const combinedConflicts = mergeConflicts(cur.conflicts, conflictsAdded);

      const curH = cur.earthquake?.hypocenter || {};
      const incH = inc.earthquake?.hypocenter || {};
      const mergedMaxScale = isCorrection
        ? n(inc.earthquake?.maxScale) ?? cur.earthquake?.maxScale ?? -1
        : Math.max(cur.earthquake?.maxScale ?? -1, inc.earthquake?.maxScale ?? -1);

      const updated: QuakeEvent = {
        ...cur,
        id: cur.id, // preserve stable ID of first arrival
        canonicalKey: cur.canonicalKey || inc.canonicalKey,
        source: cur.source !== inc.source ? "HYBRID" : cur.source,
        receivedVia: combinedVia,
        jmaJsonFile: inc.jmaJsonFile || cur.jmaJsonFile,
        eventId: inc.eventId || cur.eventId,
        serial: incSerial > curSerial ? inc.serial : cur.serial || inc.serial,
        infoType: isCorrection ? "correction" : cur.infoType,
        conflicts: combinedConflicts.length ? combinedConflicts : undefined,
        issue: {
          ...cur.issue,
          time: newerIncTime && inc.issue?.time ? inc.issue.time : cur.issue?.time,
          eventId: inc.issue?.eventId || cur.issue?.eventId,
          serial: incSerial > curSerial ? inc.issue?.serial : cur.issue?.serial || inc.issue?.serial,
          correct: isCorrection || cur.issue?.correct,
        },
        earthquake: (() => {
          const incomingIsOlder =
            Number.isFinite(incAnnMs) && Number.isFinite(curAnnMs) && incAnnMs < curAnnMs;
          const mergedTsunami = mergeTsunamiInfo(cur.earthquake, inc.earthquake, {
            preferIncoming: preferIncHypo && !incomingIsOlder,
            isCorrection,
            allowDowngrade: newerIncTime,
            existingTimeMs: curAnnMs,
            incomingTimeMs: incAnnMs,
            incomingIsOlder,
          });
          return {
            ...cur.earthquake,
            ...(preferIncHypo ? inc.earthquake : {}),
            maxScale: mergedMaxScale,
            tsunamiNotice: mergedTsunami.tsunamiNotice,
            domesticTsunami: mergedTsunami.domesticTsunami,
            tsunamiCancelled: mergedTsunami.tsunamiCancelled,
            hypocenter: {
            ...curH,
            ...(preferIncHypo ? incH : {}),
            name:
              preferIncHypo && incH.name && !incH.name.includes("調査中")
                ? incH.name
                : curH.name && !curH.name.includes("調査中")
                  ? curH.name
                  : incH.name || curH.name,
            latitude: (preferIncHypo ? incH.latitude : curH.latitude) ?? curH.latitude ?? incH.latitude,
            longitude: (preferIncHypo ? incH.longitude : curH.longitude) ?? curH.longitude ?? incH.longitude,
            depth:
              (preferIncHypo && n(incH.depth) !== null && n(incH.depth)! >= 0 ? incH.depth : undefined) ??
              (n(curH.depth) !== null && n(curH.depth)! >= 0 ? curH.depth : undefined) ??
              (n(incH.depth) !== null && n(incH.depth)! >= 0 ? incH.depth : null),
            magnitude:
              preferIncHypo && n(incH.magnitude) !== null && n(incH.magnitude)! > 0
                ? incH.magnitude
                : n(curH.magnitude) !== null && n(curH.magnitude)! > 0
                  ? curH.magnitude
                  : n(incH.magnitude) !== null && n(incH.magnitude)! > 0
                    ? incH.magnitude
                    : curH.magnitude ?? incH.magnitude,
          },
          };
        })(),
        points: mergeQuakePoints(
          cur.points,
          inc.points,
          cur.issue?.type || incType,
          isCorrection,
          useIncPoints
        ),
      };
      list[matchIdx] = updated;
      updatedEvents.push(updated);

      if (incType === "Destination" || incType === "DetailScale") {
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          if (item.issue?.type === "ScalePrompt" && resolveSameEarthquake(item, updated)) {
            list[i] = enrichPromptWithHypo(item, updated);
          }
        }
      }
    }
  }

  list.sort((a, b) => {
    const bt = eventOriginMs(b) || parseJstTimeMs(b.time) || 0;
    const at = eventOriginMs(a) || parseJstTimeMs(a.time) || 0;
    if (bt !== at) return bt - at;
    // Prefer DetailScale > ScalePrompt (has observations) > Destination (hypocenter only) if same origin time
    const rank = (t?: string) => (t === "DetailScale" ? 3 : t === "ScalePrompt" ? 2 : t === "Destination" ? 1 : 0);
    return rank(b.issue?.type) - rank(a.issue?.type);
  });

  return { merged: list.slice(0, 200), newlyAdded, updatedEvents };
}

const CONFIRMED_ISSUE_RANK: Record<string, number> = {
  DetailScale: 5,
  ScaleAndDestination: 4,
  ScalePrompt: 3,
  Destination: 2,
  Foreign: 1,
};

function confirmedIssueRank(ev?: Partial<QuakeEvent> | null): number {
  const t = String(ev?.issue?.type || "");
  return CONFIRMED_ISSUE_RANK[t] ?? 0;
}

function confirmedSourceRank(ev?: Partial<QuakeEvent> | null): number {
  const s = String(ev?.source || "").toUpperCase();
  if (s === "HYBRID") return 4;
  if (s === "JMA") return 3;
  if (s === "DMDATA") return 2;
  if (s === "P2P") return 1;
  return 0;
}

function validConfirmedScale(ev?: Partial<QuakeEvent> | null): number | null {
  const s = n(ev?.earthquake?.maxScale);
  return s !== null && s >= 10 && s <= 70 ? s : null;
}

function isConfirmedStandaloneUnreceivedDestination(ev?: Partial<QuakeEvent> | null): boolean {
  if (!ev) return false;
  if (ev.issue?.type !== "Destination") return false;
  return validConfirmedScale(ev) === null;
}

/**
 * Determine whether two confirmed earthquake telegrams (ScalePrompt / Destination / DetailScale)
 * belong to the exact same seismic event for consolidated history list display.
 * Preserves strict separation for reports of the same issue.type (e.g., 25s-apart distinct quakes).
 */
export function areConfirmedSiblingReports(
  a: QuakeEvent | null | undefined,
  b: QuakeEvent | null | undefined
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.issue?.type === "EEW" || a.code === 556 || b.issue?.type === "EEW" || b.code === 556) {
    return false;
  }

  const evIdA = extractExplicitEventId(a);
  const evIdB = extractExplicitEventId(b);
  if (evIdA && evIdB) {
    return evIdA === evIdB;
  }
  if (
    a.canonicalKey &&
    b.canonicalKey &&
    a.canonicalKey === b.canonicalKey &&
    isStrongCanonicalKey(a.canonicalKey)
  ) {
    return true;
  }
  const idA = idOf(a);
  const idB = idOf(b);
  if (idA && idB && idA === idB) {
    return true;
  }
  if (resolveSameEarthquake(a, b)) {
    return true;
  }

  const typeA = String(a.issue?.type || "");
  const typeB = String(b.issue?.type || "");
  const sameSource = !a.source || !b.source || a.source === b.source;
  if (typeA && typeB && typeA === typeB && sameSource) {
    return false;
  }

  const aOrigin = extractOriginMs(a);
  const bOrigin = extractOriginMs(b);
  if (!Number.isFinite(aOrigin) || !Number.isFinite(bOrigin)) {
    return false;
  }
  const originDiff = Math.abs(aOrigin - bOrigin);
  // Allow ±2 min (120s) for cross-minute shifts & :00-truncated ScalePrompt/Destination vs exact DetailScale
  if (originDiff > 120_000) {
    return false;
  }

  const scaleA = validConfirmedScale(a);
  const scaleB = validConfirmedScale(b);
  if (!isWithinOneScaleStep(scaleA, scaleB)) {
    return false;
  }

  const aHypo = a.earthquake?.hypocenter;
  const bHypo = b.earthquake?.hypocenter;
  const aLat = n(aHypo?.latitude);
  const aLon = n(aHypo?.longitude);
  const bLat = n(bHypo?.latitude);
  const bLon = n(bHypo?.longitude);
  const bothHaveCoords =
    aLat !== null &&
    aLon !== null &&
    bLat !== null &&
    bLon !== null &&
    Math.abs(aLat) <= 90 &&
    Math.abs(aLon) <= 180 &&
    Math.abs(bLat) <= 90 &&
    Math.abs(bLon) <= 180;

  const aMag = n(aHypo?.magnitude);
  const bMag = n(bHypo?.magnitude);
  if (aMag !== null && bMag !== null && aMag > 1.0 && bMag > 1.0) {
    if (Math.abs(aMag - bMag) > 0.5) return false;
  }

  if (bothHaveCoords) {
    const km = distKm({ lat: aLat!, lng: aLon! }, { lat: bLat!, lng: bLon! });
    const aName = normText(aHypo?.name || "");
    const bName = normText(bHypo?.name || "");
    const bothNamed = Boolean(!isGenericHypoName(aName) && !isGenericHypoName(bName));
    const nameAligned = bothNamed && sameRegionName(aName, bName);
    if (km > (nameAligned ? 60 : 30)) return false;
    if (bothNamed && !nameAligned && km > 30) return false;

    const aDepth = n(aHypo?.depth);
    const bDepth = n(bHypo?.depth);
    if (aDepth !== null && bDepth !== null && aDepth >= 0 && bDepth >= 0) {
      if (Math.abs(aDepth - bDepth) > 35) return false;
    }
    return true;
  }

  return hasGeoCorroboration(a, b);
}

/**
 * Consolidates multiple confirmed telegrams (ScalePrompt / Destination / DetailScale)
 * of the same earthquake into a single highest-priority row (preferring DetailScale),
 * enriching missing fields from sibling telegrams and filtering standalone unreceived
 * Destination rows whose maxScale is "-" (< 10 / unreceived).
 */
export function consolidateConfirmedHistoryList(list: QuakeEvent[]): QuakeEvent[] {
  if (!Array.isArray(list) || list.length === 0) return [];

  const confirmedOnly = list.filter(
    (ev) => ev && typeof ev === "object" && ev.issue?.type !== "EEW" && ev.code !== 556
  );
  if (confirmedOnly.length === 0) return [];

  // Pass 1: Strict identity grouping
  const groups: QuakeEvent[][] = [];
  for (const ev of confirmedOnly) {
    let placed = false;
    for (const grp of groups) {
      if (grp.some((g) => resolveSameEarthquake(g, ev))) {
        grp.push(ev);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([ev]);
  }

  // Pass 2: Merge cross-type siblings (e.g., :00-rounded ScalePrompt + exact DetailScale/Destination)
  // Strictly requires disjoint issue.type sets so two distinct same-type events never merge.
  let mergedAny = true;
  while (mergedAny) {
    mergedAny = false;
    for (let i = 0; i < groups.length; i++) {
      const srcGrp = groups[i];
      if (!srcGrp.length) continue;
      const srcTypes = new Set(srcGrp.map((x) => String(x.issue?.type || "")).filter(Boolean));
      const srcEvIds = new Set(
        srcGrp.map((x) => extractExplicitEventId(x)).filter((x): x is string => Boolean(x))
      );

      let bestDstIdx = -1;
      let bestScore = Infinity;

      for (let j = 0; j < groups.length; j++) {
        if (i === j) continue;
        const dstGrp = groups[j];
        if (!dstGrp.length) continue;

        const dstTypes = new Set(dstGrp.map((x) => String(x.issue?.type || "")).filter(Boolean));
        let sharesType = false;
        for (const t of srcTypes) {
          if (dstTypes.has(t)) {
            sharesType = true;
            break;
          }
        }
        if (sharesType) continue;

        const dstEvIds = new Set(
          dstGrp.map((x) => extractExplicitEventId(x)).filter((x): x is string => Boolean(x))
        );
        if (srcEvIds.size > 0 && dstEvIds.size > 0) {
          let anyIdOverlap = false;
          for (const id of srcEvIds) {
            if (dstEvIds.has(id)) {
              anyIdOverlap = true;
              break;
            }
          }
          if (!anyIdOverlap) continue;
        }

        let matchedPair = false;
        let minDiff = Infinity;
        let scaleBonus = 0;
        for (const a of dstGrp) {
          for (const b of srcGrp) {
            if (areConfirmedSiblingReports(a, b)) {
              matchedPair = true;
              const at = extractOriginMs(a);
              const bt = extractOriginMs(b);
              const diff = Number.isFinite(at) && Number.isFinite(bt) ? Math.abs(at - bt) : 60_000;
              if (diff < minDiff) minDiff = diff;
              const sa = validConfirmedScale(a);
              const sb = validConfirmedScale(b);
              if (sa !== null && sb !== null && sa === sb) scaleBonus = 5000;
            }
          }
        }
        if (!matchedPair) continue;

        const dstHasDetail = dstGrp.some((x) => x.issue?.type === "DetailScale");
        const srcHasDetail = srcGrp.some((x) => x.issue?.type === "DetailScale");
        // Prefer merging smaller/lower-rank groups into higher-rank groups
        if (srcHasDetail && !dstHasDetail) continue;
        const rankBonus = dstHasDetail ? 2000 : 0;
        const score = minDiff - scaleBonus - rankBonus;
        if (score < bestScore) {
          bestScore = score;
          bestDstIdx = j;
        }
      }

      if (bestDstIdx >= 0) {
        groups[bestDstIdx].push(...srcGrp);
        groups[i] = [];
        mergedAny = true;
      }
    }
  }

  const consolidated: QuakeEvent[] = [];
  for (const grp of groups) {
    if (!grp.length) continue;
    grp.sort((a, b) => {
      const rankDiff = confirmedIssueRank(b) - confirmedIssueRank(a);
      if (rankDiff !== 0) return rankDiff;
      const aHasScale = validConfirmedScale(a) !== null ? 1 : 0;
      const bHasScale = validConfirmedScale(b) !== null ? 1 : 0;
      if (bHasScale !== aHasScale) return bHasScale - aHasScale;
      const aHypo = !isGenericHypoName(a.earthquake?.hypocenter?.name || "") && n(a.earthquake?.hypocenter?.latitude) !== null ? 1 : 0;
      const bHypo = !isGenericHypoName(b.earthquake?.hypocenter?.name || "") && n(b.earthquake?.hypocenter?.latitude) !== null ? 1 : 0;
      if (bHypo !== aHypo) return bHypo - aHypo;
      const exactDiff = pointExactCoordCount(b) - pointExactCoordCount(a);
      if (exactDiff !== 0) return exactDiff;
      const ptDiff = (b.points?.length || 0) - (a.points?.length || 0);
      if (ptDiff !== 0) return ptDiff;
      const srcDiff = confirmedSourceRank(b) - confirmedSourceRank(a);
      if (srcDiff !== 0) return srcDiff;
      return (extractAnnouncedMs(b) || 0) - (extractAnnouncedMs(a) || 0);
    });

    let primary: QuakeEvent = { ...grp[0] };
    for (let k = 1; k < grp.length; k++) {
      const sibling = grp[k];
      const pEq = primary.earthquake || {};
      const sEq = sibling.earthquake || {};
      const pH = pEq.hypocenter || {};
      const sH = sEq.hypocenter || {};
      const pName = norm(pH.name || "");
      const hasPrimaryHypoName = Boolean(pName && !isGenericHypoName(pName));
      const pHasCoords = n(pH.latitude) !== null && n(pH.longitude) !== null;
      const sName = norm(sH.name || "");
      const hasSiblingHypoName = Boolean(sName && !isGenericHypoName(sName));
      const sHasCoords = n(sH.latitude) !== null && n(sH.longitude) !== null;

      const pScale = validConfirmedScale(primary);
      const sScale = validConfirmedScale(sibling);
      const mergedPoints =
        primary.points && primary.points.length > 0
          ? sibling.issue?.type === primary.issue?.type && sibling.points && sibling.points.length > 0
            ? mergeQuakePoints(primary.points, sibling.points, primary.issue?.type || "", false, false)
            : primary.points
          : sibling.points;

      const nextHypo = {
        ...pH,
        name: hasPrimaryHypoName ? pH.name : hasSiblingHypoName ? sH.name : pH.name || sH.name,
        latitude: pHasCoords ? pH.latitude : sHasCoords ? sH.latitude : pH.latitude ?? sH.latitude,
        longitude: pHasCoords ? pH.longitude : sHasCoords ? sH.longitude : pH.longitude ?? sH.longitude,
        depth:
          n(pH.depth) !== null && n(pH.depth)! >= 0
            ? pH.depth
            : n(sH.depth) !== null && n(sH.depth)! >= 0
              ? sH.depth
              : pH.depth ?? sH.depth,
        magnitude:
          n(pH.magnitude) !== null && n(pH.magnitude)! > 0
            ? pH.magnitude
            : n(sH.magnitude) !== null && n(sH.magnitude)! > 0
              ? sH.magnitude
              : pH.magnitude ?? sH.magnitude,
      };

      const pAnnMs = extractAnnouncedMs(primary);
      const sAnnMs = extractAnnouncedMs(sibling);
      const siblingIsOlder = Number.isFinite(pAnnMs) && Number.isFinite(sAnnMs) && sAnnMs < pAnnMs;
      const siblingIsNewer = Number.isFinite(pAnnMs) && Number.isFinite(sAnnMs) && sAnnMs > pAnnMs;
      const mergedTsunami = mergeTsunamiInfo(pEq, sEq, {
        allowDowngrade: siblingIsNewer,
        existingTimeMs: pAnnMs,
        incomingTimeMs: sAnnMs,
        incomingIsOlder: siblingIsOlder,
      });

      primary = {
        ...primary,
        eventId: primary.eventId || sibling.eventId,
        canonicalKey: primary.canonicalKey || sibling.canonicalKey,
        jmaJsonFile: primary.jmaJsonFile || sibling.jmaJsonFile,
        points: mergedPoints,
        issue: primary.issue
          ? {
              ...primary.issue,
              eventId: primary.issue.eventId || sibling.issue?.eventId || sibling.eventId,
            }
          : sibling.issue,
        earthquake: {
          ...pEq,
          originTime: pEq.originTime || sEq.originTime,
          time: pEq.time || sEq.time,
          maxScale: pScale !== null ? pEq.maxScale : sScale !== null ? sEq.maxScale : pEq.maxScale,
          domesticTsunami: mergedTsunami.domesticTsunami,
          tsunamiNotice: mergedTsunami.tsunamiNotice,
          tsunamiCancelled: mergedTsunami.tsunamiCancelled,
          hypocenter: nextHypo,
        },
      };
    }

    if (isConfirmedStandaloneUnreceivedDestination(primary)) {
      continue;
    }
    consolidated.push(primary);
  }

  return consolidated.sort((a, b) => {
    const bt = eventOriginMs(b) || parseJstTimeMs(b.time) || 0;
    const at = eventOriginMs(a) || parseJstTimeMs(a.time) || 0;
    if (bt !== at) return bt - at;
    return confirmedIssueRank(b) - confirmedIssueRank(a);
  });
}

export function computeReplayTargetElapsed(
  event: PastEvent,
  userLoc?: UserLocation | null
): {
  targetSec: number;
  lastReportElapsed: number;
  farthestName: string;
  farthestDistKm: number;
  farthestSTravelSec: number;
  userDistKm: number | null;
  userSTravelSec: number | null;
} {
  const lastReportElapsed =
    event.reports.length > 0 ? event.reports[event.reports.length - 1].elapsed : 0;

  let farthestName = "";
  let farthestDistKm = 0;
  let farthestSTravelSec = 0;

  for (const [lat, lon, , name] of event.observations || []) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const d = distanceKm({ lat: event.latitude, lng: event.longitude }, { lat, lng: lon });
    if (d > farthestDistKm) {
      farthestDistKm = d;
      farthestName = name;
      farthestSTravelSec = estimateWaveArrivalTimes(event.depth, d).s;
    }
  }

  let userDistKm: number | null = null;
  let userSTravelSec: number | null = null;
  if (userLoc?.enabled && userLoc.lat !== null && userLoc.lon !== null) {
    const ud = distanceKm(
      { lat: event.latitude, lng: event.longitude },
      { lat: userLoc.lat, lng: userLoc.lon }
    );
    userDistKm = ud;
    userSTravelSec = estimateWaveArrivalTimes(event.depth, ud).s;
  }

  if (event.cancelTest) {
    return {
      targetSec: lastReportElapsed + 4,
      lastReportElapsed,
      farthestName,
      farthestDistKm,
      farthestSTravelSec,
      userDistKm,
      userSTravelSec,
    };
  }

  const userHoldSec =
    userSTravelSec !== null && userDistKm !== null && userDistKm <= 2000 ? userSTravelSec + 4 : 0;

  if (event.useRealIntervals) {
    const originMs = parseJstTimeMs(event.originTime);
    const firstPromptMs = event.scalePromptReports?.[0]?.time
      ? parseJstTimeMs(event.scalePromptReports[0].time)
      : NaN;
    let firstPromptOffsetSec = lastReportElapsed + 8;
    if (Number.isFinite(originMs) && Number.isFinite(firstPromptMs)) {
      const diffSec = (firstPromptMs - originMs) / 1000;
      if (diffSec > 0 && diffSec <= 600) {
        firstPromptOffsetSec = diffSec;
      }
    }
    const targetSec = Math.min(1200, firstPromptOffsetSec);
    return {
      targetSec,
      lastReportElapsed,
      farthestName,
      farthestDistKm,
      farthestSTravelSec,
      userDistKm,
      userSTravelSec,
    };
  }

  const targetSec = Math.min(
    1200,
    Math.max(lastReportElapsed + 6, farthestSTravelSec + 8, userHoldSec)
  );

  return {
    targetSec,
    lastReportElapsed,
    farthestName,
    farthestDistKm,
    farthestSTravelSec,
    userDistKm,
    userSTravelSec,
  };
}

export function computeScaledPhaseDelayMs(
  realDelayMs: number,
  replaySpeed: number,
  minFloorMs = 120
): number {
  if (!Number.isFinite(realDelayMs) || realDelayMs <= 0) return 0;
  const speed = Number.isFinite(replaySpeed) && replaySpeed > 0 ? replaySpeed : 1;
  return Math.max(minFloorMs, Math.round(realDelayMs / speed));
}

export function recomputeRemainingRealMs(
  phaseRealRemainingMs: number,
  startedAtMs: number,
  activeSpeed: number,
  nowMs: number
): number {
  if (!Number.isFinite(phaseRealRemainingMs) || phaseRealRemainingMs <= 0) return 0;
  const speed = Number.isFinite(activeSpeed) && activeSpeed > 0 ? activeSpeed : 1;
  const elapsedWallMs = startedAtMs > 0 && Number.isFinite(nowMs) ? Math.max(0, nowMs - startedAtMs) : 0;
  return Math.max(0, phaseRealRemainingMs - elapsedWallMs * speed);
}

export function computeHistoricalPhaseDelayMs(
  event: PastEvent,
  phase: "prompt" | "dest" | "detail",
  stepIdx = 0
): number {
  const promptReports = event.scalePromptReports || [];
  const detailReports = event.detailScaleReports || [];
  if (event.useRealIntervals) {
    if (phase === "prompt") {
      if (promptReports.length > 0) {
        const curMs = parseJstTimeMs(promptReports[stepIdx]?.time);
        if (stepIdx + 1 < promptReports.length) {
          const nextMs = parseJstTimeMs(promptReports[stepIdx + 1]?.time);
          if (Number.isFinite(curMs) && Number.isFinite(nextMs) && nextMs > curMs) {
            return Math.min(90_000, Math.max(3_000, nextMs - curMs));
          }
          return 15_000;
        }
        const destMs = event.destinationTime
          ? parseJstTimeMs(event.destinationTime)
          : detailReports[0]?.time
            ? parseJstTimeMs(detailReports[0].time) - 25_000
            : NaN;
        if (Number.isFinite(curMs) && Number.isFinite(destMs) && destMs > curMs) {
          return Math.min(90_000, Math.max(3_000, destMs - curMs));
        }
        return 18_000;
      }
      return 20_000;
    }
    if (phase === "dest") {
      const destMs = event.destinationTime
        ? parseJstTimeMs(event.destinationTime)
        : promptReports.length > 0
          ? parseJstTimeMs(promptReports[promptReports.length - 1].time) + 18_000
          : NaN;
      const detail0Ms = detailReports[0]?.time ? parseJstTimeMs(detailReports[0].time) : NaN;
      if (Number.isFinite(destMs) && Number.isFinite(detail0Ms) && detail0Ms > destMs) {
        return Math.min(150_000, Math.max(3_000, detail0Ms - destMs));
      }
      return 25_000;
    }
    if (phase === "detail" && stepIdx + 1 < detailReports.length) {
      const curMs = parseJstTimeMs(detailReports[stepIdx]?.time);
      const nextMs = parseJstTimeMs(detailReports[stepIdx + 1]?.time);
      if (Number.isFinite(curMs) && Number.isFinite(nextMs) && nextMs > curMs) {
        return Math.min(90_000, Math.max(3_000, nextMs - curMs));
      }
      return 60_000;
    }
    return 0;
  }

  if (phase === "prompt") {
    if (promptReports.length > 0) {
      return promptReports.length >= 3 ? 650 : 900;
    }
    return 2600;
  }
  if (phase === "dest") return 1800;
  if (phase === "detail" && stepIdx + 1 < detailReports.length) return 950;
  return 0;
}

export function detectHypocenterAnomalies(params: {
  lat: number | null;
  lon: number | null;
  depth: number | null;
  magnitude: number | null;
  originTime?: string;
  isReplay?: boolean;
  isAssumption?: boolean;
  serialRegression?: boolean;
  extrapolated?: boolean;
  nowMs?: number;
}): AnomalyIssue[] {
  const issues: AnomalyIssue[] = [];
  const nowMs = params.nowMs ?? syncedNowMs();
  const { lat, lon, depth, magnitude } = params;

  if (
    lat === null ||
    lon === null ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180 ||
    (lat === 0 && lon === 0)
  ) {
    issues.push({
      code: "invalid_coord",
      severity: "error",
      message: "震源座標異常",
    });
  } else if (lat < 15 || lat > 55 || lon < 115 || lon > 160) {
    issues.push({
      code: "invalid_coord",
      severity: "warn",
      message: `監視領域外座標(${lat.toFixed(1)},${lon.toFixed(1)})`,
    });
  }

  if (depth === null || !Number.isFinite(depth)) {
    issues.push({
      code: "missing_depth",
      severity: "warn",
      message: "深さ未定(10km仮定)",
    });
  } else if (depth < 0 || depth > 700) {
    issues.push({
      code: "invalid_depth",
      severity: "error",
      message: `深さJMA2001範囲外(${depth}km)`,
    });
  }

  if (magnitude !== null && (!Number.isFinite(magnitude) || magnitude < 0 || magnitude > 10)) {
    issues.push({
      code: "invalid_mag",
      severity: "error",
      message: `規模異常値(M${magnitude})`,
    });
  }

  if (params.originTime) {
    const oMs = parseJstTimeMs(params.originTime);
    if (!Number.isFinite(oMs)) {
      issues.push({
        code: "invalid_time",
        severity: "warn",
        message: "発震時刻形式不正",
      });
    } else if (!params.isReplay && oMs - nowMs > 30000) {
      issues.push({
        code: "invalid_time",
        severity: "error",
        message: `未来の発震時刻(+${Math.round((oMs - nowMs) / 1000)}s)`,
      });
    }
  }

  if (params.serialRegression) {
    issues.push({
      code: "serial_regression",
      severity: "warn",
      message: "EEW報番逆行パケット拒否",
    });
  }

  if (params.extrapolated) {
    issues.push({
      code: "distance_extrapolated",
      severity: "warn",
      message: "JMA2001 2000km超線形補外",
    });
  }

  if (params.isAssumption) {
    issues.push({
      code: "assumption_hypo",
      severity: "warn",
      message: "仮定震源法",
    });
  }

  return issues;
}

export function detectPastEventAnomalies(event: PastEvent): AnomalyIssue[] {
  const issues = detectHypocenterAnomalies({
    lat: n(event.latitude),
    lon: n(event.longitude),
    depth: n(event.depth),
    magnitude: n(event.magnitude),
    originTime: event.originTime,
    isReplay: true,
  });

  let prevElapsed = -Infinity;
  for (const r of event.reports) {
    if (!Number.isFinite(r.elapsed) || r.elapsed < 0 || r.elapsed < prevElapsed) {
      issues.push({
        code: "replay_backward",
        severity: "error",
        message: `シナリオ経過時刻異常(${r.elapsed}s)`,
      });
      break;
    }
    prevElapsed = r.elapsed;
  }

  if (event.scalePromptReports && event.scalePromptReports.length > 0) {
    let prevPromptMs = -Infinity;
    for (const pr of event.scalePromptReports) {
      const curMs = parseJstTimeMs(pr.time);
      if (!Number.isFinite(curMs)) {
        issues.push({
          code: "invalid_time",
          severity: "error",
          message: `震度速報時刻不正(${pr.time})`,
        });
        break;
      }
      if (prevPromptMs !== -Infinity && curMs <= prevPromptMs) {
        issues.push({
          code: "replay_backward",
          severity: "error",
          message: `震度速報時刻重複・逆行(${pr.time})`,
        });
        break;
      }
      prevPromptMs = curMs;
    }
  }

  return issues;
}

export const PREFECTURES_47: readonly string[] = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県",
  "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
  "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県",
  "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県",
  "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県",
  "徳島県", "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県",
  "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
];

const PREF_SET = new Set(PREFECTURES_47);
const PREF_BY_SHORT = new Map<string, string>(
  PREFECTURES_47.map((p) => [p === "北海道" ? "北海道" : p.replace(/[都府県]$/, ""), p])
);

export function normalizePrefName(raw: unknown): string | null {
  const s = norm(raw);
  if (!s) return null;
  if (PREF_SET.has(s)) return s;
  const fromShort = PREF_BY_SHORT.get(s);
  if (fromShort) return fromShort;
  // Prefix check only against full official names (e.g. 東京都２３区 -> 東京都, 大阪府北部 -> 大阪府)
  for (const full of PREFECTURES_47) {
    if (s.startsWith(full)) return full;
  }
  return null;
}

const registryPrefCache = new WeakMap<
  StationRegistry,
  {
    areaCodeToPref: Map<string, string>;
    areaNameToPref: Map<string, string>;
    uniqueCityToPref: Map<string, string | null>;
  }
>();

function getRegistryPrefLookup(registry: StationRegistry) {
  const cached = registryPrefCache.get(registry);
  if (cached) return cached;

  const areaCodeToPref = new Map<string, string>();
  const areaNameToPref = new Map<string, string>();
  const uniqueCityToPref = new Map<string, string | null>();

  for (const st of registry.list) {
    const p = normalizePrefName(st.pref);
    if (!p) continue;
    if (st.areaCode && !areaCodeToPref.has(st.areaCode)) {
      areaCodeToPref.set(st.areaCode, p);
    }
    if (st.areaName) {
      const ak = norm(st.areaName);
      if (ak && !areaNameToPref.has(ak)) areaNameToPref.set(ak, p);
    }
    if (st.city) {
      const ck = norm(st.city);
      if (ck) {
        if (!uniqueCityToPref.has(ck)) uniqueCityToPref.set(ck, p);
        else if (uniqueCityToPref.get(ck) !== p) uniqueCityToPref.set(ck, null); // ambiguous across prefectures
      }
    }
  }

  const entry = { areaCodeToPref, areaNameToPref, uniqueCityToPref };
  registryPrefCache.set(registry, entry);
  return entry;
}

const registryStationFallbackCache = new WeakMap<StationRegistry, Map<string, StationEntry>>();

function getRegistryStationFallback(registry: StationRegistry): Map<string, StationEntry> {
  const cached = registryStationFallbackCache.get(registry);
  if (cached) return cached;
  const fb = new Map<string, StationEntry>();
  const addKey = (key: string, st: StationEntry) => {
    if (key && !fb.has(key)) fb.set(key, st);
  };
  for (const st of registry.list) {
    const shortPref = st.pref ? st.pref.replace(/[都府県]$/, "") : "";
    addKey(normStationRelaxed(st.name, false), st);
    addKey(normStationRelaxed(st.name, true), st);
    if (shortPref) {
      addKey(normStationRelaxed(shortPref + st.name, false), st);
      addKey(normStationRelaxed(shortPref + st.name, true), st);
    }
  }
  for (const [k, st] of registry.byName) {
    addKey(normStationRelaxed(k, false), st);
    addKey(normStationRelaxed(k, true), st);
  }
  registryStationFallbackCache.set(registry, fb);
  return fb;
}

function lookupStationByName(
  registry: StationRegistry,
  rawName: string,
  pref?: string | null
): StationEntry | undefined {
  const nKey = normStationName(rawName);
  const shortPref = pref ? String(pref).replace(/[都府県]$/, "") : "";
  const exact =
    registry.byName.get(nKey) ||
    (shortPref ? registry.byName.get(normStationName(shortPref + rawName)) : undefined);
  if (exact) return exact;

  const fb = getRegistryStationFallback(registry);
  return (
    fb.get(normStationRelaxed(rawName, false)) ||
    (shortPref ? fb.get(normStationRelaxed(shortPref + rawName, false)) : undefined) ||
    fb.get(normStationRelaxed(rawName, true)) ||
    (shortPref ? fb.get(normStationRelaxed(shortPref + rawName, true)) : undefined)
  );
}

export function resolvePointLocationMeta(
  point: QuakePoint,
  registry: StationRegistry,
  areaFeatures: GeoJSON.Feature[],
  coords?: { lat: number; lng: number; precision?: "exact" | "area" | "fallback" }
): { pref: string | null; city: string | null; areaCode: string | null; areaName: string | null } {
  const lookup = getRegistryPrefLookup(registry);
  let resolvedPref = normalizePrefName(point.pref);
  let resolvedCity: string | null = point.city ? String(point.city).trim() : null;
  let resolvedAreaCode: string | null = null;
  let resolvedAreaName: string | null = null;

  const validCode = (raw: unknown): string | null => {
    const c = String(raw ?? "").trim();
    return c && JMA_AREA_BY_CODE.has(c) ? c : null;
  };

  if (point.stationCode && registry.byCode.has(point.stationCode)) {
    const st = registry.byCode.get(point.stationCode)!;
    resolvedPref = resolvedPref || normalizePrefName(st.pref);
    resolvedCity = resolvedCity || (st.city ? st.city : null);
    if (!resolvedAreaCode) resolvedAreaCode = validCode(st.areaCode);
  }

  const addrRaw = String(point.addr || point.name || point.region || "").trim();
  if (!resolvedPref && addrRaw) {
    resolvedPref = normalizePrefName(addrRaw);
  }

  if (addrRaw && (registry.byName.size || registry.list.length)) {
    const st = lookupStationByName(registry, addrRaw, resolvedPref);
    if (st) {
      resolvedPref = resolvedPref || normalizePrefName(st.pref);
      resolvedCity = resolvedCity || (st.city ? st.city : null);
      if (!resolvedAreaCode) resolvedAreaCode = validCode(st.areaCode);
    }
  }

  const pointExplicitCode = validCode(point.areaCode);
  const polyHit =
    coords &&
    coords.precision !== "fallback" &&
    Math.abs(coords.lat) <= 90 &&
    Math.abs(coords.lng) <= 180
      ? findAreaFeatureAt(coords.lng, coords.lat, areaFeatures)
      : null;

  if (point.isArea) {
    resolvedAreaCode =
      pointExplicitCode ||
      resolveJmaAreaCode(point.area || addrRaw, resolvedPref) ||
      resolvedAreaCode ||
      (polyHit ? polyHit.code : null);
  } else {
    // For station points with non-fallback coordinates, prefer actual containing jma_areas polygon
    // so coordinates and area shading always match properties.code cleanly.
    resolvedAreaCode =
      (polyHit ? polyHit.code : null) ||
      resolvedAreaCode ||
      pointExplicitCode ||
      resolveJmaAreaCode(point.area || addrRaw, resolvedPref);
  }

  if (!resolvedPref && point.areaCode) {
    resolvedPref = lookup.areaCodeToPref.get(point.areaCode) || null;
  }

  if (!resolvedPref && (point.area || addrRaw)) {
    const ak = norm(point.area || addrRaw);
    if (ak && lookup.areaNameToPref.has(ak)) {
      resolvedPref = lookup.areaNameToPref.get(ak)!;
    }
  }

  if (!resolvedPref && addrRaw) {
    const ck = norm(cityNameOf(addrRaw));
    if (ck) {
      const uniq = lookup.uniqueCityToPref.get(ck);
      if (uniq) {
        resolvedPref = uniq;
        if (!resolvedCity) resolvedCity = cityNameOf(addrRaw);
      }
    }
  }

  if (resolvedAreaCode) {
    const meta = resolveJmaAreaByCode(resolvedAreaCode);
    if (meta) {
      resolvedAreaName = meta.name;
      resolvedPref = resolvedPref || meta.pref;
    }
  } else if (polyHit) {
    resolvedAreaCode = polyHit.code;
    resolvedAreaName = polyHit.name;
    resolvedPref = resolvedPref || polyHit.pref || null;
  }

  return {
    pref: resolvedPref,
    city: resolvedCity,
    areaCode: resolvedAreaCode,
    areaName: resolvedAreaName,
  };
}

export function aggregateRegionIntensities(
  points: RenderedStationPoint[],
  defaultKind: IntensitySourceKind
): Map<string, RegionIntensitySummary> {
  const byRegion = new Map<string, RegionIntensitySummary>();
  for (const pt of points) {
    const sc = scaleValue(pt.scale);
    if (sc === null || sc < 10 || sc > 70) continue; // Never map unknown or 0
    const rawCode = String(pt.areaCode || "").trim();
    const areaMeta = rawCode ? JMA_AREA_BY_CODE.get(rawCode) : null;
    if (!areaMeta) continue; // Only shade regions mapped to valid 3-digit properties.code

    const existing = byRegion.get(areaMeta.code);
    if (!existing) {
      byRegion.set(areaMeta.code, {
        regionKey: areaMeta.code,
        regionName: pt.areaName || areaMeta.name,
        level: "area",
        maxScale: sc,
        pointCount: 1,
        kind: pt.kind || defaultKind,
      });
    } else {
      existing.maxScale = Math.max(existing.maxScale, sc);
      existing.pointCount += 1;
    }
  }
  return byRegion;
}

export interface ArchiveSearchFilter {
  sinceDate?: string;
  untilDate?: string;
  minScale?: number;
  keyword?: string;
}

export function jstYmdOf(raw?: string | null): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const ms = parseJstTimeMs(s);
  if (Number.isFinite(ms)) {
    const jst = new Date(ms + 9 * 3600_000);
    const p = (v: number) => String(v).padStart(2, "0");
    return `${jst.getUTCFullYear()}-${p(jst.getUTCMonth() + 1)}-${p(jst.getUTCDate())}`;
  }
  const m = s.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}

function parseFlexibleDateInput(raw: string | undefined, boundary: "start" | "end"): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const full = trimmed.match(/^(\d{4})[\/\-]?(\d{2})[\/\-]?(\d{2})$/);
  if (full) {
    return `${full[1]}-${full[2]}-${full[3]}`;
  }
  const ym = trimmed.match(/^(\d{4})[\/\-]?(\d{2})$/);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2]);
    if (m >= 1 && m <= 12) {
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const dd = boundary === "start" ? "01" : String(lastDay).padStart(2, "0");
      return `${ym[1]}-${ym[2]}-${dd}`;
    }
  }
  return "";
}

export function normalizeArchiveDateRange(
  sinceDate?: string,
  untilDate?: string
): { sinceIso: string; untilIso: string; sinceYmd: string; untilYmd: string } {
  let sinceIso = parseFlexibleDateInput(sinceDate, "start");
  let untilIso = parseFlexibleDateInput(untilDate, "end");
  if (sinceIso && untilIso && sinceIso > untilIso) {
    const tmp = sinceIso;
    sinceIso = untilIso;
    untilIso = tmp;
  }
  return {
    sinceIso,
    untilIso,
    sinceYmd: sinceIso.replace(/-/g, ""),
    untilYmd: untilIso.replace(/-/g, ""),
  };
}

export function buildP2pArchiveSearchUrls(filter: ArchiveSearchFilter): string[] {
  const { sinceYmd, untilYmd } = normalizeArchiveDateRange(filter.sinceDate, filter.untilDate);
  const minScale = Number(filter.minScale || 0);
  const hasDateFilter = Boolean(sinceYmd || untilYmd);
  const hasMinScale = minScale >= 10;

  const jmaParams = new URLSearchParams({ limit: "100" });
  if (sinceYmd) jmaParams.set("since_date", sinceYmd);
  if (untilYmd) jmaParams.set("until_date", untilYmd);
  if (hasMinScale) jmaParams.set("min_scale", String(minScale));
  const jmaArchiveUrl = `https://api.p2pquake.net/v2/jma/quake?${jmaParams.toString()}`;
  const historyUrl = "https://api.p2pquake.net/v2/history?codes=551&limit=100";

  if (hasDateFilter || hasMinScale) {
    return [jmaArchiveUrl, historyUrl];
  }
  return [historyUrl, jmaArchiveUrl];
}

export function normalizeAndDedupeArchiveEvents(rawList: unknown[]): QuakeEvent[] {
  if (!Array.isArray(rawList)) return [];
  const normalized: QuakeEvent[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, any>;
    if (raw.code !== undefined && raw.code !== 551) continue;
    if (!raw.earthquake || typeof raw.earthquake !== "object") continue;
    if (isTestOrTrainingTelegram(raw)) continue;
    const { event } = normalizeIncomingEvent(raw as QuakeEvent, "P2P");
    normalized.push({
      ...event,
      source: "P2P",
      receivedVia: "P2Pアーカイブ",
      canonicalKey: event.canonicalKey || canonicalEventKey(event),
    });
  }

  return consolidateConfirmedHistoryList(normalized);
}

export function filterArchiveEvents(
  events: QuakeEvent[],
  filter: ArchiveSearchFilter
): QuakeEvent[] {
  const { sinceIso, untilIso } = normalizeArchiveDateRange(filter.sinceDate, filter.untilDate);
  const minScale = Number(filter.minScale || 0);
  const kw = norm(filter.keyword || "");

  return events.filter((ev) => {
    const scale = n(ev.earthquake?.maxScale) ?? -1;
    if (minScale >= 10 && scale < minScale) {
      return false;
    }
    if (sinceIso || untilIso) {
      const evYmd = jstYmdOf(ev.earthquake?.originTime || ev.earthquake?.time || ev.time);
      if (!evYmd) return false;
      if (sinceIso && evYmd < sinceIso) return false;
      if (untilIso && evYmd > untilIso) return false;
    }
    if (kw) {
      const hypoText = norm(ev.earthquake?.hypocenter?.name || "");
      const areaMatch =
        Array.isArray(ev.points) &&
        ev.points.some((p) => norm(p.pref || "").includes(kw) || norm(p.addr || "").includes(kw));
      if (!hypoText.includes(kw) && !areaMatch) {
        return false;
      }
    }
    return true;
  });
}

export function isLiveEewWithinWindow(data?: QuakeEvent | null, windowMs = 300_000): boolean {
  if (!data) return false;
  const raw = data.earthquake?.originTime || data.earthquake?.time || data.issue?.time || data.time;
  const t = parseJstTimeMs(raw);
  const now = syncedNowMs();
  return Number.isFinite(t) && now - t < windowMs && now - t > -60_000;
}

export interface LiveEewActivationDecision {
  shouldDropAsDuplicateOrIgnore: boolean;
  shouldSuppressScreenSwitch: boolean;
}

export function evaluateLiveEewActivation(params: {
  activateScreen: boolean;
  decision: "activate" | "merge" | "ignore" | "cancel";
  storeStatus: string;
  serialRegressed: boolean;
  alreadyAnnouncedGroup: boolean;
  shouldUpgradeWarnSound: boolean;
  hasConfirmedForThisEvent: boolean;
  selectedIsEew: boolean;
  hasSelectedEvent: boolean;
  isCancelled: boolean;
  isRecentForNewActivation: boolean;
  isRecentForOngoingUpdate: boolean;
}): LiveEewActivationDecision {
  if (!params.activateScreen) {
    return { shouldDropAsDuplicateOrIgnore: true, shouldSuppressScreenSwitch: true };
  }

  // Promote unannounced live EEWs that were only cached silently by background polling (e.g. P2P 556)
  const canPromoteUnannouncedLive =
    !params.alreadyAnnouncedGroup &&
    !params.isCancelled &&
    !params.hasConfirmedForThisEvent &&
    params.isRecentForNewActivation;

  if (params.decision === "ignore" || params.storeStatus === "duplicate") {
    if (canPromoteUnannouncedLive) {
      return { shouldDropAsDuplicateOrIgnore: false, shouldSuppressScreenSwitch: false };
    }
    return { shouldDropAsDuplicateOrIgnore: true, shouldSuppressScreenSwitch: true };
  }

  if (params.hasConfirmedForThisEvent) {
    return { shouldDropAsDuplicateOrIgnore: false, shouldSuppressScreenSwitch: true };
  }

  // Block stale days/hours-old cached EEW pushed by Wolfx WS onopen unless already tracking this group
  if (!params.alreadyAnnouncedGroup && !params.isCancelled && !params.isRecentForNewActivation) {
    return { shouldDropAsDuplicateOrIgnore: false, shouldSuppressScreenSwitch: true };
  }

  if (params.alreadyAnnouncedGroup && !params.isCancelled && !params.isRecentForOngoingUpdate) {
    return { shouldDropAsDuplicateOrIgnore: false, shouldSuppressScreenSwitch: true };
  }

  // While user is inspecting a confirmed/archive quake, do not hijack screen for minor same-serial merges
  // of an ALREADY-announced EEW unless it upgraded to Warning (警報) or was never announced yet.
  if (
    params.decision === "merge" &&
    params.hasSelectedEvent &&
    !params.selectedIsEew &&
    params.alreadyAnnouncedGroup &&
    !params.shouldUpgradeWarnSound
  ) {
    return { shouldDropAsDuplicateOrIgnore: false, shouldSuppressScreenSwitch: true };
  }

  return { shouldDropAsDuplicateOrIgnore: false, shouldSuppressScreenSwitch: false };
}

export function stationHoverIdentityKey(
  p: Pick<RenderedStationPoint, "areaCode" | "addr" | "lat" | "lng" | "kind">
): string {
  const latStr = Number.isFinite(p.lat) ? p.lat.toFixed(4) : "NaN";
  const lngStr = Number.isFinite(p.lng) ? p.lng.toFixed(4) : "NaN";
  return `${p.areaCode || ""}|${p.addr || ""}|${latStr}|${lngStr}|${p.kind || ""}`;
}

export function formatQuakeDepthText(depth: number | null | undefined, unknownText = "--"): string {
  if (depth === null || depth === undefined || !Number.isFinite(depth) || depth < 0) {
    return unknownText;
  }
  return depth < 10 ? "ごく浅い" : `${Math.floor(depth)}km`;
}

export function normalizeUiTheme(raw: unknown): UiTheme {
  if (raw === "dark") return "dark";
  if (raw === "slate") return "slate";
  return "blue";
}

export function resolveMapLayerThemeStyles(theme: UiTheme, cancelled: boolean) {
  if (theme === "dark") {
    return {
      areaStyle: cancelled
        ? { color: "#27354d", weight: 0.65, opacity: 0.95, fillColor: "#0e1421", fillOpacity: 1 }
        : { color: "#27354d", weight: 0.65, opacity: 0.95, fillColor: "#131b2b", fillOpacity: 1 },
      naturalEarthStyle: cancelled
        ? { color: "#202c40", weight: 0.65, opacity: 0.85, fillColor: "#0c111d", fillOpacity: 0.92 }
        : { color: "#27354d", weight: 0.65, opacity: 0.85, fillColor: "#0f1624", fillOpacity: 0.94 },
      prefBorderColor: "#27354d",
    };
  }
  if (theme === "slate") {
    return {
      areaStyle: cancelled
        ? { color: "#7d8fa4", weight: 0.65, opacity: 0.95, fillColor: "#d3dae2", fillOpacity: 1 }
        : { color: "#7d8fa4", weight: 0.65, opacity: 0.95, fillColor: "#F1F2F0", fillOpacity: 1 },
      naturalEarthStyle: cancelled
        ? { color: "#a2b1c4", weight: 0.8, opacity: 0.75, fillColor: "#212d3d", fillOpacity: 0.72 }
        : { color: "#b8c7d9", weight: 0.8, opacity: 0.75, fillColor: "#2b3b52", fillOpacity: 0.72 },
      prefBorderColor: "#7d8fa4",
    };
  }
  return {
    areaStyle: cancelled
      ? { color: "#959ca5", weight: 0.65, opacity: 0.95, fillColor: "#c2c8d0", fillOpacity: 1 }
      : { color: "#a8b4c0", weight: 0.65, opacity: 0.95, fillColor: "#f7f8fa", fillOpacity: 1 },
    naturalEarthStyle: cancelled
      ? { color: "#858f9c", weight: 0.65, opacity: 0.85, fillColor: "#aeb6c0", fillOpacity: 0.92 }
      : { color: "#96a6b8", weight: 0.65, opacity: 0.85, fillColor: "#dce3eb", fillOpacity: 0.94 },
    prefBorderColor: "#1b2c3f",
  };
}

export interface IntensityCircleThemeStyle {
  variant: "blue" | "slate" | "dark";
  outerStrokeColor: string;
  innerRimColor: string | null;
  textStrokeColor: string;
  dropShadowColor: string | null;
}

export function resolveIntensityCircleStyle(
  theme: UiTheme,
  kind?: IntensitySourceKind
): IntensityCircleThemeStyle {
  if (theme === "slate") {
    return {
      variant: "slate",
      outerStrokeColor: "#ffffff",
      innerRimColor: "rgba(24, 36, 52, 0.38)",
      textStrokeColor: "#111b27",
      dropShadowColor: "rgba(10, 18, 28, 0.55)",
    };
  }
  if (theme === "dark") {
    return {
      variant: "dark",
      outerStrokeColor: "#060a12",
      innerRimColor:
        kind === "predicted" ? "rgba(255, 255, 255, 0.86)" : "rgba(232, 242, 255, 0.68)",
      textStrokeColor: "#060a12",
      dropShadowColor: null,
    };
  }
  return {
    variant: "blue",
    outerStrokeColor: "#0e151f",
    innerRimColor: null,
    textStrokeColor: "#0b1118",
    dropShadowColor: null,
  };
}

export interface WaveCircleStyle {
  strokeStyle: string;
  lineWidth: number;
  shadowStrokeStyle: string | null;
  shadowLineWidth: number;
  fillGradientStops: ReadonlyArray<readonly [number, string]> | null;
}

export function getWaveCircleEdgeStyle(
  waveType: "P" | "S",
  theme: UiTheme = "blue"
): WaveCircleStyle {
  if (theme === "dark") {
    return waveType === "S"
      ? {
          strokeStyle: "rgba(255, 52, 52, 0.95)",
          lineWidth: 2.2,
          shadowStrokeStyle: "rgba(0, 0, 0, 0.65)",
          shadowLineWidth: 3.6,
          fillGradientStops: null,
        }
      : {
          strokeStyle: "rgba(205, 214, 224, 0.88)",
          lineWidth: 1.5,
          shadowStrokeStyle: "rgba(0, 0, 0, 0.55)",
          shadowLineWidth: 2.7,
          fillGradientStops: null,
        };
  }
  return waveType === "S"
    ? {
        strokeStyle: "rgba(255, 115, 120, 0.88)",
        lineWidth: 2.0,
        shadowStrokeStyle: null,
        shadowLineWidth: 0,
        fillGradientStops: [
          [0.0, "rgba(255, 90, 100, 0.02)"],
          [0.4, "rgba(255, 90, 100, 0.02)"],
          [0.75, "rgba(255, 90, 100, 0.14)"],
          [1.0, "rgba(255, 95, 105, 0.30)"],
        ],
      }
    : {
        strokeStyle: "rgba(115, 220, 255, 0.88)",
        lineWidth: 1.8,
        shadowStrokeStyle: null,
        shadowLineWidth: 0,
        fillGradientStops: [
          [0.0, "rgba(80, 200, 255, 0.01)"],
          [0.5, "rgba(80, 200, 255, 0.01)"],
          [0.8, "rgba(80, 200, 255, 0.10)"],
          [1.0, "rgba(80, 200, 255, 0.22)"],
        ],
      };
}

export function resolveHudLocationLabel(
  label?: string | null,
  query?: string | null
): string {
  const raw = String(label || query || "").trim();
  if (!raw) return "登録地点";
  const cleaned = raw.replace(/\s*[\(（]?\s*GPS\s*[\)）]?/gi, "").trim();
  return cleaned || "登録地点";
}

export function formatArrivalCountdownDigital(remainSec: number): string {
  if (!Number.isFinite(remainSec) || remainSec <= 0) return "00:00";
  const totalSec = Math.max(1, Math.ceil(remainSec));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const p = (v: number) => String(v).padStart(2, "0");
  return hrs > 0 ? `${p(hrs)}:${p(mins)}:${p(secs)}` : `${p(mins)}:${p(secs)}`;
}

export type ArrivalHudTier = "tier-low" | "tier-mid" | "tier-high" | "tier-extreme";

export function resolveArrivalHudSeverityTier(
  scale: number | null | undefined
): ArrivalHudTier {
  if (scale === null || scale === undefined || !Number.isFinite(scale) || scale < 30) {
    return "tier-low";
  }
  if (scale < 45) {
    return "tier-mid";
  }
  if (scale < 55) {
    return "tier-high";
  }
  return "tier-extreme";
}

export interface PastEewReplayTargets {
  hasConfirmedMatch: boolean;
  promptEvent: QuakeEvent | null;
  rawPromptEvent: QuakeEvent | null;
  destinationEvent: QuakeEvent | null;
  rawDestinationEvent: QuakeEvent | null;
  detailEvent: QuakeEvent | null;
}

export interface PastEewTimelineStep {
  entry: EewEntry;
  offsetFromClickSec: number;
  isSynthetic: boolean;
  cancelled: boolean;
}

export interface PastEewTimelinePlan {
  initialElapsedSec: number;
  phase1DurationSec: number;
  phase1EndElapsedSec: number;
  promptStartElapsedSec: number;
  waitForPromptSec: number;
  promptToDestDelaySec: number;
  destToDetailDelaySec: number;
  promptToDetailDelaySec: number;
  detailHoldSec: number;
  userSTravelSec: number | null;
  userDistKm: number | null;
}

function isConfirmedIntensityBearingEvent(ev: QuakeEvent | null | undefined): boolean {
  if (!ev) return false;
  const t = ev.issue?.type;
  if (t === "EEW" || ev.code === 556) return false;
  if (t === "ScalePrompt" || t === "DetailScale" || t === "ScaleAndDestination") return true;
  if (Array.isArray(ev.points) && ev.points.length > 0) return true;
  const maxS = n(ev.earthquake?.maxScale);
  return maxS !== null && maxS >= 10;
}

function hasConfirmedHypoFields(ev: QuakeEvent | null | undefined): boolean {
  const h = ev?.earthquake?.hypocenter;
  if (!h) return false;
  const name = norm(h.name || "");
  return Boolean(
    name &&
      !name.includes("調査中") &&
      !name.includes("震源情報") &&
      n(h.latitude) !== null &&
      n(h.longitude) !== null
  );
}

export function resolvePastEewReplayTargets(
  eewData: QuakeEvent | null | undefined,
  history: QuakeEvent[]
): PastEewReplayTargets {
  if (!eewData || !Array.isArray(history) || history.length === 0) {
    return {
      hasConfirmedMatch: false,
      promptEvent: null,
      rawPromptEvent: null,
      destinationEvent: null,
      rawDestinationEvent: null,
      detailEvent: null,
    };
  }

  const confirmedPool = history.filter((ev) => {
    if (!ev || typeof ev !== "object") return false;
    if (ev.issue?.type === "EEW" || ev.code === 556) return false;
    if (ev.test || (ev as any).isTest) return false;
    const rowId = idOf(ev);
    if (String(rowId || "").startsWith("HIST_")) return false;
    return true;
  });

  if (confirmedPool.length === 0) {
    return {
      hasConfirmedMatch: false,
      promptEvent: null,
      rawPromptEvent: null,
      destinationEvent: null,
      rawDestinationEvent: null,
      detailEvent: null,
    };
  }

  const matchesEew = (ev: QuakeEvent): boolean =>
    areSameEarthquake(eewData, ev) || matchesLiveEewForConfirmedTransition(eewData, ev);

  const matchedRaw = confirmedPool.filter(matchesEew);
  const consolidated = consolidateConfirmedHistoryList(confirmedPool);
  const eewOriginMs = extractOriginMs(eewData) || extractAnnouncedMs(eewData);

  const matchedConsolidated = consolidated
    .filter(
      (c) =>
        isConfirmedIntensityBearingEvent(c) &&
        (matchesEew(c) ||
          matchedRaw.some((m) => areSameEarthquake(c, m) || areConfirmedSiblingReports(c, m)))
    )
    .sort((a, b) => {
      const rankDiff = confirmedIssueRank(b) - confirmedIssueRank(a);
      if (rankDiff !== 0) return rankDiff;
      const at = extractOriginMs(a);
      const bt = extractOriginMs(b);
      const da =
        Number.isFinite(at) && Number.isFinite(eewOriginMs) ? Math.abs(at - eewOriginMs) : 1e12;
      const db =
        Number.isFinite(bt) && Number.isFinite(eewOriginMs) ? Math.abs(bt - eewOriginMs) : 1e12;
      return da - db;
    });

  let detailTarget: QuakeEvent | null = matchedConsolidated[0] || null;
  if (!detailTarget) {
    const rawIntensityMatches = matchedRaw
      .filter(isConfirmedIntensityBearingEvent)
      .sort((a, b) => confirmedIssueRank(b) - confirmedIssueRank(a));
    detailTarget = rawIntensityMatches[0] || null;
  }

  if (!detailTarget) {
    return {
      hasConfirmedMatch: false,
      promptEvent: null,
      rawPromptEvent: null,
      destinationEvent: null,
      rawDestinationEvent: null,
      detailEvent: null,
    };
  }

  const rawPrompt =
    confirmedPool.find(
      (ev) =>
        ev.issue?.type === "ScalePrompt" &&
        ((Array.isArray(ev.points) && ev.points.length > 0) ||
          (Array.isArray(ev.areas) && ev.areas.length > 0)) &&
        (matchesEew(ev) ||
          areSameEarthquake(detailTarget!, ev) ||
          areConfirmedSiblingReports(detailTarget!, ev))
    ) || null;

  const rawDestination =
    confirmedPool.find(
      (ev) =>
        ev.issue?.type === "Destination" &&
        (matchesEew(ev) ||
          areSameEarthquake(detailTarget!, ev) ||
          areConfirmedSiblingReports(detailTarget!, ev))
    ) || null;

  const detailMaxScale = scaleValue(detailTarget.earthquake?.maxScale);
  const isBelowScale3 = detailMaxScale !== null && detailMaxScale < 30;

  let promptEvent: QuakeEvent | null = null;
  if (rawPrompt) {
    // Phase 1 (震度速報): strip any merged/enriched hypocenter so Phase 1 shows square icons only with no hypocenter card
    promptEvent = {
      ...rawPrompt,
      test: true,
      hypoPending: true,
      earthquake: {
        ...rawPrompt.earthquake,
        domesticTsunami: undefined,
        tsunamiNotice: undefined,
        hypocenter: {
          name: "震源調査中",
          latitude: null,
          longitude: null,
          depth: null,
          magnitude: null,
        },
      },
    };
  } else if (!isBelowScale3) {
    const srcPoints = Array.isArray(detailTarget.points) ? detailTarget.points : [];
    const sc30Points = srcPoints.filter((pt) => (scaleValue(pt?.scale) ?? 0) >= 30);
    const basePoints = sc30Points.length
      ? sc30Points
      : srcPoints.filter((pt) => (scaleValue(pt?.scale) ?? 0) >= 10);

    let promptPoints: QuakePoint[] = basePoints
      .map((pt): QuakePoint | null => {
        const sc = scaleValue(pt.scale);
        if (sc === null || sc < 10) return null;
        const rawAreaName = String(
          (pt as { areaName?: string }).areaName || pt.area || pt.region || ""
        ).trim();
        const prefStr = String(pt.pref || "").trim();
        const inferredCode =
          pt.areaCode ||
          resolveJmaAreaCode(rawAreaName || String(pt.addr || ""), normalizePrefName(prefStr));
        const areaInfo = inferredCode ? resolveJmaAreaByCode(inferredCode) : null;
        const label =
          areaInfo?.name ||
          rawAreaName ||
          prefStr ||
          cityNameOf(String(pt.addr || "")) ||
          String(pt.addr || "");
        if (!label) return null;
        return {
          areaCode: inferredCode || undefined,
          addr: label,
          pref: prefStr || areaInfo?.pref || undefined,
          scale: sc,
          latitude: inferredCode || rawAreaName ? null : (n(pt.latitude ?? pt.lat) ?? null),
          longitude:
            inferredCode || rawAreaName ? null : (n(pt.longitude ?? pt.lon ?? pt.lng) ?? null),
          isArea: true,
        };
      })
      .filter((pt): pt is QuakePoint => Boolean(pt));

    if (promptPoints.length === 0 && Array.isArray(eewData.areas) && eewData.areas.length > 0) {
      promptPoints = eewData.areas
        .map((a): QuakePoint | null => {
          const sc =
            scaleValue(
              a.scaleTo === 99 || a.scaleTo === "over" || a.scaleTo === "程度以上"
                ? a.scaleFrom
                : a.scaleTo ?? a.scaleFrom ?? a.maxScale ?? a.scale
            ) ?? null;
          const label = String(a.name || a.area || a.region || a.pref || "").trim();
          if (!label || sc === null || sc < 10) return null;
          return {
            areaCode: a.code ? String(a.code) : undefined,
            addr: label,
            pref: a.pref ? String(a.pref) : undefined,
            scale: sc,
            isArea: true,
          };
        })
        .filter((pt): pt is QuakePoint => Boolean(pt));
    }

    if (promptPoints.length === 0) {
      const dh = detailTarget.earthquake?.hypocenter;
      const eh = eewData.earthquake?.hypocenter;
      const fallbackScale =
        scaleValue(detailTarget.earthquake?.maxScale) ??
        scaleValue(eewMaxScale(eewData)) ??
        10;
      const fallbackName = String(dh?.name || eh?.name || "震央付近");
      promptPoints = [
        {
          addr: fallbackName,
          scale: Math.max(10, fallbackScale),
          latitude: n(dh?.latitude ?? eh?.latitude),
          longitude: n(dh?.longitude ?? eh?.longitude),
          isArea: true,
        },
      ];
    }

    promptEvent = {
      id: `HIST_PROMPT_${idOf(detailTarget)}`,
      time: detailTarget.time,
      test: true,
      hypoPending: true,
      receivedVia: detailTarget.receivedVia || "履歴再現",
      issue: {
        type: "ScalePrompt",
        time: detailTarget.issue?.time || detailTarget.time,
      },
      earthquake: {
        time: detailTarget.earthquake?.time || detailTarget.time,
        originTime:
          detailTarget.earthquake?.originTime || detailTarget.earthquake?.time || detailTarget.time,
        maxScale: detailTarget.earthquake?.maxScale,
        hypocenter: {
          name: "震源調査中",
          latitude: null,
          longitude: null,
          depth: null,
          magnitude: null,
        },
      },
      points: promptPoints,
    };
  }

  // Phase 2 (震源に関する情報): keeps Phase 1 square icons + reveals confirmed hypocenter & tsunami
  const hypoSourceEvent = hasConfirmedHypoFields(rawDestination)
    ? rawDestination!
    : hasConfirmedHypoFields(detailTarget)
      ? detailTarget
      : hasConfirmedHypoFields(rawPrompt)
        ? rawPrompt!
        : null;

  const destinationEvent: QuakeEvent | null = hypoSourceEvent
    ? {
        id: rawDestination?.id || `HIST_DEST_${idOf(detailTarget)}`,
        time: rawDestination?.time || detailTarget.time,
        test: true,
        hypoPending: false,
        receivedVia: rawDestination?.receivedVia || detailTarget.receivedVia || "履歴再現",
        issue: {
          type: "Destination",
          time:
            rawDestination?.issue?.time ||
            rawDestination?.time ||
            detailTarget.issue?.time ||
            detailTarget.time,
        },
        earthquake: {
          time:
            rawDestination?.earthquake?.time ||
            promptEvent?.earthquake?.time ||
            detailTarget.earthquake?.time ||
            detailTarget.time,
          originTime:
            rawDestination?.earthquake?.originTime ||
            detailTarget.earthquake?.originTime ||
            detailTarget.earthquake?.time ||
            detailTarget.time,
          maxScale: promptEvent?.earthquake?.maxScale ?? detailTarget.earthquake?.maxScale,
          ...(() => {
            const detailAnnMs = extractAnnouncedMs(detailTarget);
            const destAnnMs = rawDestination ? extractAnnouncedMs(rawDestination) : NaN;
            const mergedTsunami = mergeTsunamiInfo(
              detailTarget.earthquake,
              rawDestination?.earthquake,
              {
                preferIncoming: true,
                existingTimeMs: detailAnnMs,
                incomingTimeMs: destAnnMs,
                incomingIsOlder:
                  Number.isFinite(detailAnnMs) && Number.isFinite(destAnnMs) && destAnnMs < detailAnnMs,
              }
            );
            return {
              domesticTsunami: mergedTsunami.domesticTsunami,
              tsunamiNotice: mergedTsunami.tsunamiNotice,
              tsunamiCancelled: mergedTsunami.tsunamiCancelled,
            };
          })(),
          hypocenter: {
            ...hypoSourceEvent.earthquake?.hypocenter,
          },
        },
        points: promptEvent?.points ?? detailTarget.points,
      }
    : null;

  return {
    hasConfirmedMatch: true,
    promptEvent,
    rawPromptEvent: rawPrompt,
    destinationEvent,
    rawDestinationEvent: rawDestination,
    detailEvent: detailTarget,
  };
}

const SCALE_LADDER = [10, 20, 30, 40, 45, 50, 55, 60, 70] as const;

function stepDownJmaScale(scale: number, steps: number, floor = 20): number {
  if (!Number.isFinite(scale) || scale < 10) return scale;
  const idx = SCALE_LADDER.findIndex((v) => v >= scale);
  const curIdx = idx < 0 ? SCALE_LADDER.length - 1 : idx;
  const targetIdx = Math.max(0, curIdx - steps);
  const stepped = SCALE_LADDER[targetIdx];
  return scale >= floor ? Math.max(floor, stepped) : stepped;
}

export function buildPastEewTimelineSteps(
  clickedEntry: EewEntry,
  groupEntries: EewEntry[] = []
): PastEewTimelineStep[] {
  const pool = groupEntries.length > 0 ? [...groupEntries] : [clickedEntry];
  const dedupedById = new Map<string, EewEntry>();
  for (const r of pool) {
    const k = String(r.key || r.data.id || `${r.serial}_${r.time}`);
    if (!dedupedById.has(k)) dedupedById.set(k, r);
  }
  if (
    !Array.from(dedupedById.values()).some(
      (r) => r.data.id === clickedEntry.data.id && r.serial === clickedEntry.serial
    )
  ) {
    dedupedById.set(String(clickedEntry.key || clickedEntry.data.id), clickedEntry);
  }

  const chron = Array.from(dedupedById.values()).sort((a, b) => {
    const ca = a.data.cancelled ? 1 : 0;
    const cb = b.data.cancelled ? 1 : 0;
    if (ca !== cb) return ca - cb;
    const sa = a.serialNum || 0;
    const sb = b.serialNum || 0;
    if (sa !== sb) return sa - sb;
    const ta = a.announcedAtMs ?? (extractAnnouncedMs(a.data) || parseJstTimeMs(a.time) || 0);
    const tb = b.announcedAtMs ?? (extractAnnouncedMs(b.data) || parseJstTimeMs(b.time) || 0);
    return ta - tb;
  });

  if (chron.length >= 2) {
    const latestRep = chron[chron.length - 1];
    const clickedIsLatest =
      clickedEntry.data.id === latestRep.data.id &&
      String(clickedEntry.serial) === String(latestRep.serial);
    const foundIdx = clickedIsLatest
      ? 0
      : chron.findIndex(
          (r) =>
            r.data.id === clickedEntry.data.id &&
            String(r.serial) === String(clickedEntry.serial)
        );
    const startIdx = foundIdx >= 0 ? foundIdx : 0;
    const slice = chron.slice(startIdx);
    const baseMs =
      slice[0].announcedAtMs ?? (extractAnnouncedMs(slice[0].data) || parseJstTimeMs(slice[0].time));

    let prevOffset = 0;
    return slice.map((rep, idx) => {
      let offset = 0;
      if (idx > 0) {
        const repMs =
          rep.announcedAtMs ?? (extractAnnouncedMs(rep.data) || parseJstTimeMs(rep.time));
        if (Number.isFinite(baseMs) && Number.isFinite(repMs)) {
          const diffSec = Math.min(300, Math.max(0, (repMs - baseMs) / 1000));
          offset = diffSec > prevOffset + 0.25 ? diffSec : prevOffset + 2;
        } else {
          offset = prevOffset + 6;
        }
      }
      prevOffset = offset;
      return {
        entry: rep,
        offsetFromClickSec: offset,
        isSynthetic: false,
        cancelled: Boolean(rep.data.cancelled),
      };
    });
  }

  const onlyEntry = chron[0] || clickedEntry;
  if (onlyEntry.data.cancelled) {
    return [
      {
        entry: onlyEntry,
        offsetFromClickSec: 0,
        isSynthetic: false,
        cancelled: true,
      },
    ];
  }

  const d = onlyEntry.data;
  const h = d.earthquake?.hypocenter || {};
  const finalMax = eewMaxScale(d);
  const parsedFinalMag = n(h.magnitude);
  const isAssump = Boolean(
    d.isAssumption ||
      (d as any).earthquake?.condition?.includes?.("仮定") ||
      (parsedFinalMag !== null && parsedFinalMag <= 1.0 && finalMax >= 30)
  );
  const validFinalMag =
    !isAssump && parsedFinalMag !== null && parsedFinalMag > 1.5 ? parsedFinalMag : null;

  const mag1 =
    validFinalMag !== null
      ? Math.max(2.0, Number((validFinalMag - 0.5).toFixed(1)))
      : h.magnitude ?? null;
  const mag2 =
    validFinalMag !== null
      ? Math.max(2.0, Number((validFinalMag - 0.2).toFixed(1)))
      : h.magnitude ?? null;

  const scale1 = finalMax >= 10 ? stepDownJmaScale(finalMax, 2, 20) : finalMax;
  const scale2 = finalMax >= 10 ? stepDownJmaScale(finalMax, 1, 20) : finalMax;

  const originMs = extractOriginMs(d) || extractAnnouncedMs(d);
  const step1Time = Number.isFinite(originMs) ? formatJstDateTime(originMs + 5_000) : onlyEntry.time;
  const step2Time = Number.isFinite(originMs)
    ? formatJstDateTime(originMs + 11_000)
    : onlyEntry.time;
  const step2SerialNum =
    onlyEntry.serialNum >= 4 ? Math.max(2, Math.floor(onlyEntry.serialNum / 2)) : 2;
  const step2Serial = String(step2SerialNum);

  const step1Entry: EewEntry = {
    ...onlyEntry,
    key: `${onlyEntry.key}_SYN_1`,
    serial: "1",
    serialNum: 1,
    announcedAtMs: Number.isFinite(originMs) ? originMs + 5_000 : onlyEntry.announcedAtMs,
    isWarn: false,
    isFinal: false,
    isOnePoint: true,
    time: step1Time,
    scale: scale1,
    data: {
      ...d,
      isWarn: false,
      isFinal: false,
      isOnePoint: true,
      detectedStations: 1,
      areas: [],
      issue: {
        ...d.issue,
        type: "EEW",
        time: step1Time,
        serial: "1",
        isFinal: false,
      },
      earthquake: {
        ...d.earthquake,
        maxScale: scale1 >= 10 ? scale1 : d.earthquake?.maxScale,
        hypocenter: {
          ...h,
          magnitude: mag1,
        },
      },
    },
  };

  const step2Entry: EewEntry = {
    ...onlyEntry,
    key: `${onlyEntry.key}_SYN_2`,
    serial: step2Serial,
    serialNum: step2SerialNum,
    announcedAtMs: Number.isFinite(originMs) ? originMs + 11_000 : onlyEntry.announcedAtMs,
    isWarn: false,
    isFinal: false,
    isOnePoint: false,
    time: step2Time,
    scale: scale2,
    data: {
      ...d,
      isWarn: false,
      isFinal: false,
      isOnePoint: false,
      detectedStations: Math.max(3, Math.min(d.detectedStations ?? 5, 5)),
      areas: [],
      issue: {
        ...d.issue,
        type: "EEW",
        time: step2Time,
        serial: step2Serial,
        isFinal: false,
      },
      earthquake: {
        ...d.earthquake,
        maxScale: scale2 >= 10 ? scale2 : d.earthquake?.maxScale,
        hypocenter: {
          ...h,
          magnitude: mag2,
        },
      },
    },
  };

  const finalStepEntry: EewEntry = {
    ...onlyEntry,
    isFinal: true,
  };

  return [
    {
      entry: step1Entry,
      offsetFromClickSec: 0,
      isSynthetic: true,
      cancelled: false,
    },
    {
      entry: step2Entry,
      offsetFromClickSec: 6,
      isSynthetic: true,
      cancelled: false,
    },
    {
      entry: finalStepEntry,
      offsetFromClickSec: 14,
      isSynthetic: false,
      cancelled: false,
    },
  ];
}

export function computePastEewTimeline(params: {
  eewData: QuakeEvent;
  steps: PastEewTimelineStep[];
  targets: PastEewReplayTargets;
  depthKm: number;
  hypoLat: number | null;
  hypoLon: number | null;
  userLoc?: UserLocation | null;
}): PastEewTimelinePlan {
  const safeDepth = Math.max(
    0,
    Math.min(700, Number.isFinite(params.depthKm) ? params.depthKm : 10)
  );
  const surfaceDelay = estimateWaveArrivalTimes(safeDepth, 0);

  const firstStep = params.steps[0];
  const eewOriginMs = extractOriginMs(params.eewData);
  const firstStepAnnMs = firstStep
    ? firstStep.entry.announcedAtMs ??
      (extractAnnouncedMs(firstStep.entry.data) || parseJstTimeMs(firstStep.entry.time))
    : NaN;

  let firstReportOriginOffsetSec = 5;
  if (firstStep && !firstStep.isSynthetic && Number.isFinite(eewOriginMs) && Number.isFinite(firstStepAnnMs)) {
    const rawFirstDiff = (firstStepAnnMs - eewOriginMs) / 1000;
    if (rawFirstDiff >= 2 && rawFirstDiff <= 120) {
      firstReportOriginOffsetSec = rawFirstDiff;
    }
  }

  const initialElapsedSec = Math.max(
    3,
    Number.isFinite(surfaceDelay.s) ? surfaceDelay.s + 0.5 : 3,
    firstReportOriginOffsetSec
  );

  let userDistKm: number | null = null;
  let userSTravelSec: number | null = null;
  if (
    params.userLoc?.enabled &&
    params.userLoc.lat !== null &&
    params.userLoc.lon !== null &&
    params.hypoLat !== null &&
    params.hypoLon !== null &&
    Number.isFinite(params.hypoLat) &&
    Number.isFinite(params.hypoLon) &&
    Math.abs(params.hypoLat) <= 90 &&
    Math.abs(params.hypoLon) <= 180
  ) {
    const ud = distanceKm(
      { lat: params.hypoLat, lng: params.hypoLon },
      { lat: params.userLoc.lat, lng: params.userLoc.lon }
    );
    userDistKm = ud;
    const arr = estimateWaveArrivalTimes(safeDepth, ud);
    if (Number.isFinite(arr.s)) {
      userSTravelSec = arr.s;
    }
  }

  const lastStepOffsetSec =
    params.steps.length > 0 ? params.steps[params.steps.length - 1].offsetFromClickSec : 0;
  const userHoldFromClickSec =
    userSTravelSec !== null && userDistKm !== null && userDistKm <= 2000
      ? Math.max(0, userSTravelSec - initialElapsedSec) + 3
      : 0;

  if (!params.targets.hasConfirmedMatch) {
    const standaloneDurationSec = Math.max(180, lastStepOffsetSec + 30, userHoldFromClickSec);
    return {
      initialElapsedSec,
      phase1DurationSec: standaloneDurationSec,
      phase1EndElapsedSec: initialElapsedSec + standaloneDurationSec,
      promptStartElapsedSec: initialElapsedSec + standaloneDurationSec,
      waitForPromptSec: 0,
      promptToDestDelaySec: 0,
      destToDetailDelaySec: 0,
      promptToDetailDelaySec: 0,
      detailHoldSec: 0,
      userSTravelSec,
      userDistKm,
    };
  }

  const detailEv = params.targets.detailEvent;
  const rawPromptEv = params.targets.rawPromptEvent;
  const rawDestEv = params.targets.rawDestinationEvent;
  const detailOriginMs = detailEv ? extractOriginMs(detailEv) : NaN;
  const refOriginMs = Number.isFinite(eewOriginMs) ? eewOriginMs : detailOriginMs;
  const rawPromptIssuedMs = rawPromptEv ? extractAnnouncedMs(rawPromptEv) : NaN;
  const rawDestIssuedMs = rawDestEv ? extractAnnouncedMs(rawDestEv) : NaN;
  const rawDetailIssuedMs = detailEv ? extractAnnouncedMs(detailEv) : NaN;

  let detailFromOriginSec = NaN;
  if (Number.isFinite(refOriginMs) && Number.isFinite(rawDetailIssuedMs)) {
    const dSec = (rawDetailIssuedMs - refOriginMs) / 1000;
    if (dSec >= 40 && dSec <= 1200) {
      detailFromOriginSec = dSec;
    }
  }

  let promptFromOriginSec = 75;
  if (Number.isFinite(refOriginMs) && Number.isFinite(rawPromptIssuedMs)) {
    const pSec = (rawPromptIssuedMs - refOriginMs) / 1000;
    if (pSec >= 25 && pSec <= 600) {
      promptFromOriginSec = Math.min(180, pSec);
    }
  } else if (Number.isFinite(detailFromOriginSec)) {
    promptFromOriginSec = Math.max(60, Math.min(100, Math.round(detailFromOriginSec * 0.45)));
  }

  const rawPromptFromClickSec = Math.max(
    lastStepOffsetSec + 2,
    promptFromOriginSec - initialElapsedSec
  );
  const promptStartFromClickSec = Math.max(rawPromptFromClickSec, userHoldFromClickSec);
  const phase1DurationSec = promptStartFromClickSec;
  const waitForPromptSec = 0;
  const phase1EndElapsedSec = initialElapsedSec + phase1DurationSec;
  const promptStartElapsedSec = phase1EndElapsedSec;

  let promptToDetailDelaySec = 75;
  if (
    Number.isFinite(detailFromOriginSec) &&
    detailFromOriginSec >= promptStartElapsedSec + 10
  ) {
    promptToDetailDelaySec = detailFromOriginSec - promptStartElapsedSec;
  } else if (Number.isFinite(rawPromptIssuedMs) && Number.isFinite(rawDetailIssuedMs)) {
    const realPromptGapSec = (rawDetailIssuedMs - rawPromptIssuedMs) / 1000;
    if (realPromptGapSec >= 10 && realPromptGapSec <= 600) {
      promptToDetailDelaySec = realPromptGapSec;
    }
  }
  promptToDetailDelaySec = Math.max(10, Math.min(180, promptToDetailDelaySec));

  let promptToDestDelaySec = 0;
  let destToDetailDelaySec = promptToDetailDelaySec;
  if (params.targets.destinationEvent) {
    let resolvedDestGap = NaN;
    if (Number.isFinite(rawPromptIssuedMs) && Number.isFinite(rawDestIssuedMs)) {
      const gap = (rawDestIssuedMs - rawPromptIssuedMs) / 1000;
      if (gap >= 3 && gap <= promptToDetailDelaySec - 3) {
        resolvedDestGap = gap;
      }
    } else if (Number.isFinite(refOriginMs) && Number.isFinite(rawDestIssuedMs)) {
      const destFromOriginSec = (rawDestIssuedMs - refOriginMs) / 1000;
      const gap = destFromOriginSec - promptStartElapsedSec;
      if (gap >= 3 && gap <= promptToDetailDelaySec - 3) {
        resolvedDestGap = gap;
      }
    }
    if (Number.isFinite(resolvedDestGap)) {
      promptToDestDelaySec = Math.max(3, Math.min(90, resolvedDestGap));
    } else {
      promptToDestDelaySec =
        promptToDetailDelaySec >= 35
          ? 25
          : Math.max(3, Math.min(25, Math.round(promptToDetailDelaySec * 0.4)));
    }
    destToDetailDelaySec = Math.max(3, Math.min(150, promptToDetailDelaySec - promptToDestDelaySec));
  }

  return {
    initialElapsedSec,
    phase1DurationSec,
    phase1EndElapsedSec,
    promptStartElapsedSec,
    waitForPromptSec,
    promptToDestDelaySec,
    destToDetailDelaySec,
    promptToDetailDelaySec,
    detailHoldSec: 10,
    userSTravelSec,
    userDistKm,
  };
}

export function computeLiveEewExpiresAt(params: {
  firstActivatedAtMs: number;
  lastUpdateAtMs: number;
  originMs?: number;
  depthKm?: number | null;
  hypoLat?: number | null;
  hypoLon?: number | null;
  userLoc?: UserLocation | null;
  nowMs?: number;
  syncedNowMsVal?: number;
}): number {
  const baseExpiresAt = params.firstActivatedAtMs + 180_000;

  if (
    params.userLoc?.enabled &&
    params.userLoc.lat !== null &&
    params.userLoc.lon !== null &&
    params.hypoLat !== null &&
    params.hypoLat !== undefined &&
    params.hypoLon !== null &&
    params.hypoLon !== undefined &&
    Number.isFinite(params.hypoLat) &&
    Number.isFinite(params.hypoLon) &&
    Math.abs(params.hypoLat) <= 90 &&
    Math.abs(params.hypoLon) <= 180
  ) {
    const epiKm = distanceKm(
      { lat: params.hypoLat, lng: params.hypoLon },
      { lat: params.userLoc.lat, lng: params.userLoc.lon }
    );
    if (Number.isFinite(epiKm) && epiKm <= 2000) {
      const safeDepth = Math.max(
        0,
        Math.min(700, Number.isFinite(params.depthKm ?? NaN) ? (params.depthKm ?? 10) : 10)
      );
      const { s: sTravelSec } = estimateWaveArrivalTimes(safeDepth, epiKm);
      if (Number.isFinite(sTravelSec) && params.originMs !== undefined && Number.isFinite(params.originMs)) {
        const nowW = params.nowMs ?? Date.now();
        const syncedW = params.syncedNowMsVal ?? syncedNowMs();
        const sPassWallMs = nowW + (params.originMs + (sTravelSec + 3) * 1000 - syncedW);
        if (Number.isFinite(sPassWallMs)) {
          return Math.max(baseExpiresAt, sPassWallMs);
        }
      }
    }
  }

  return baseExpiresAt;
}

function eewEntryOrderMs(entry: EewEntry): number {
  const ann =
    entry.announcedAtMs ??
    (extractAnnouncedMs(entry.data) || parseJstTimeMs(entry.time) || entry.receivedAt || 0);
  return Number.isFinite(ann) ? ann : 0;
}

export function selectNewestEewEntriesForStorage(
  entries: EewEntry[],
  maxCount = 50
): EewEntry[] {
  if (!Array.isArray(entries) || entries.length === 0 || maxCount <= 0) return [];
  const sorted = [...entries].sort((a, b) => {
    const ta = eewEntryOrderMs(a);
    const tb = eewEntryOrderMs(b);
    if (tb !== ta) return tb - ta;
    const sa = a.serialNum || 0;
    const sb = b.serialNum || 0;
    if (sb !== sa) return sb - sa;
    return (b.receivedAt || 0) - (a.receivedAt || 0);
  });
  const seen = new Set<string>();
  const out: EewEntry[] = [];
  for (const item of sorted) {
    if (!item || typeof item !== "object" || !item.data || item.data.test) continue;
    const k = String(item.key || `${item.groupKey}_${item.serial}_${item.time}`);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function sanitizeLoadedEewEntries(
  raw: unknown,
  maxCount = 50
): EewEntry[] {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter((item): item is EewEntry => {
    if (!item || typeof item !== "object") return false;
    const e = item as Partial<EewEntry>;
    return Boolean(
      e.data &&
        typeof e.data === "object" &&
        !e.data.test &&
        typeof e.groupKey === "string" &&
        e.groupKey.length > 0 &&
        typeof e.time === "string" &&
        e.serial !== undefined
    );
  });
  return selectNewestEewEntriesForStorage(valid, maxCount);
}

export function computePastEewPhase1TargetElapsed(params: {
  depthKm: number;
  hypoLat: number | null;
  hypoLon: number | null;
  userLoc?: UserLocation | null;
  hasConfirmedMatch: boolean;
}): {
  initialElapsedSec: number;
  phase1DurationSec: number;
  phase1EndElapsedSec: number;
  userSTravelSec: number | null;
} {
  const dummyEvent: QuakeEvent = {
    id: "DUMMY_TIMING",
    time: "2026/05/01 12:00:00",
    earthquake: {
      originTime: "2026/05/01 12:00:00",
      hypocenter: {
        latitude: params.hypoLat,
        longitude: params.hypoLon,
        depth: params.depthKm,
        magnitude: 5.5,
      },
    },
  };
  const plan = computePastEewTimeline({
    eewData: dummyEvent,
    steps: [
      {
        entry: {
          key: "SYN_3",
          groupKey: "G",
          serial: "3",
          serialNum: 3,
          source: "P2P",
          receivedAt: 0,
          isWarn: false,
          isFinal: true,
          time: "2026/05/01 12:00:23",
          label: "震源地",
          scale: 40,
          data: dummyEvent,
        },
        offsetFromClickSec: 14,
        isSynthetic: false,
        cancelled: false,
      },
    ],
    targets: {
      hasConfirmedMatch: params.hasConfirmedMatch,
      promptEvent: params.hasConfirmedMatch ? dummyEvent : null,
      rawPromptEvent: null,
      destinationEvent: null,
      rawDestinationEvent: null,
      detailEvent: params.hasConfirmedMatch ? dummyEvent : null,
    },
    depthKm: params.depthKm,
    hypoLat: params.hypoLat,
    hypoLon: params.hypoLon,
    userLoc: params.userLoc,
  });
  return {
    initialElapsedSec: plan.initialElapsedSec,
    phase1DurationSec: plan.phase1DurationSec,
    phase1EndElapsedSec: plan.phase1EndElapsedSec,
    userSTravelSec: plan.userSTravelSec,
  };
}

export interface ConfirmedSoundStateEntry {
  anchorEvent: QuakeEvent;
  eventKey: string;
  eventId: string | null;
  promptAnnounced: boolean;
  lastPromptMaxScale: number | null;
  destAnnounced: boolean;
  detailAnnounced: boolean;
  lastDetailMaxScale: number | null;
  updatedAt: number;
}

export type ConfirmedSoundDecision =
  | { action: "none" }
  | {
      action: "scalePrompt";
      maxScale: number | null;
      tsunamiText: string | undefined;
      interruptSpeech: false;
    }
  | {
      action: "destination";
      maxScale: number | null;
      tsunamiText: string | undefined;
      interruptSpeech: false;
    }
  | {
      action: "detailScale";
      maxScale: number | null;
      tsunamiText: string | undefined;
      defaultTtsText: string;
      interruptSpeech: boolean;
    };

function classifyConfirmedSoundStage(
  d: QuakeEvent
): "scalePrompt" | "destination" | "detailScale" | null {
  const issueType = d.issue?.type || "";
  if (issueType === "ScalePrompt") return "scalePrompt";
  if (issueType === "Destination") return "destination";
  if (
    issueType === "DetailScale" ||
    issueType === "ScaleAndDestination" ||
    (Array.isArray(d.points) && d.points.length > 0)
  ) {
    return "detailScale";
  }
  return null;
}

function findOrCreateConfirmedSoundEntry(
  tracker: ConfirmedSoundStateEntry[],
  d: QuakeEvent,
  nowMs: number
): ConfirmedSoundStateEntry {
  const cKey = canonicalEventKey(d);
  const evId = extractExplicitEventId(d) || null;

  let existing = tracker.find((entry) => {
    if (evId && entry.eventId) {
      return evId === entry.eventId;
    }
    if (cKey && isStrongCanonicalKey(cKey) && entry.eventKey === cKey) return true;
    return (
      areSameEarthquake(entry.anchorEvent, d) ||
      areConfirmedSiblingReports(entry.anchorEvent, d)
    );
  });

  if (!existing) {
    existing = {
      anchorEvent: d,
      eventKey: cKey,
      eventId: evId,
      promptAnnounced: false,
      lastPromptMaxScale: null,
      destAnnounced: false,
      detailAnnounced: false,
      lastDetailMaxScale: null,
      updatedAt: nowMs,
    };
    tracker.push(existing);
    if (tracker.length > 200) {
      tracker.shift();
    }
  } else {
    if (!existing.eventId && evId) existing.eventId = evId;
    existing.updatedAt = nowMs;
  }
  return existing;
}

export function seedConfirmedSoundTracker(
  tracker: ConfirmedSoundStateEntry[],
  events: QuakeEvent[],
  nowMs = Date.now()
): void {
  for (const ev of events) {
    if (!ev || ev.issue?.type === "EEW" || ev.code === 556) continue;
    const stage = classifyConfirmedSoundStage(ev);
    if (!stage) continue;
    const entry = findOrCreateConfirmedSoundEntry(tracker, ev, nowMs);
    const sc = scaleValue(ev.earthquake?.maxScale);
    if (stage === "scalePrompt") {
      entry.promptAnnounced = true;
      if (sc !== null) entry.lastPromptMaxScale = sc;
    } else if (stage === "destination") {
      entry.destAnnounced = true;
    } else if (stage === "detailScale") {
      entry.detailAnnounced = true;
      if (sc !== null) entry.lastDetailMaxScale = sc;
    }
    entry.anchorEvent = ev;
  }
}

export function evaluateConfirmedSoundDecision(
  tracker: ConfirmedSoundStateEntry[],
  d: QuakeEvent,
  currentHistory: QuakeEvent[],
  options?: { skipRecentCheck?: boolean; nowMs?: number }
): ConfirmedSoundDecision {
  if (!d || d.issue?.type === "EEW" || d.code === 556) {
    return { action: "none" };
  }
  if (!options?.skipRecentCheck && !recentEnough(d)) {
    return { action: "none" };
  }

  const stage = classifyConfirmedSoundStage(d);
  if (!stage) return { action: "none" };

  const nowMs = options?.nowMs ?? Date.now();
  const entry = findOrCreateConfirmedSoundEntry(tracker, d, nowMs);
  const curScale = scaleValue(d.earthquake?.maxScale);
  const tsunamiText = d.earthquake?.domesticTsunami || d.earthquake?.tsunamiNotice;

  const historyHasDetail = currentHistory.some(
    (hItem) =>
      hItem !== d &&
      (hItem.issue?.type === "DetailScale" || hItem.issue?.type === "ScaleAndDestination") &&
      (areSameEarthquake(hItem, d) || areConfirmedSiblingReports(hItem, d))
  );
  if (historyHasDetail && stage !== "detailScale") {
    entry.detailAnnounced = true;
  }

  if (stage === "scalePrompt") {
    // Do not play ScalePrompt if DetailScale already arrived/played for the same earthquake.
    if (entry.detailAnnounced || historyHasDetail) {
      return { action: "none" };
    }
    // Report #1 always announces; 2nd+ reports announce ONLY when maxScale changes/updates.
    if (entry.promptAnnounced) {
      if (curScale === null || curScale === entry.lastPromptMaxScale) {
        return { action: "none" };
      }
    }
    entry.promptAnnounced = true;
    entry.lastPromptMaxScale = curScale;
    entry.anchorEvent = d;
    return {
      action: "scalePrompt",
      maxScale: curScale,
      tsunamiText,
      interruptSpeech: false,
    };
  }

  if (stage === "destination") {
    if (entry.detailAnnounced || historyHasDetail || entry.destAnnounced) {
      return { action: "none" };
    }
    entry.destAnnounced = true;
    entry.anchorEvent = d;
    return {
      action: "destination",
      maxScale: curScale,
      tsunamiText,
      interruptSpeech: false,
    };
  }

  // DetailScale / ScaleAndDestination / station-point observation report:
  // Initial arrival interrupts any lingering ScalePrompt/Destination TTS so
  // "各地の震度情報が発表されました" plays cleanly without being overwritten or cut off.
  if (!entry.detailAnnounced) {
    entry.detailAnnounced = true;
    entry.lastDetailMaxScale = curScale;
    entry.anchorEvent = d;
    return {
      action: "detailScale",
      maxScale: curScale,
      tsunamiText,
      defaultTtsText: "各地の震度情報が発表されました",
      interruptSpeech: true,
    };
  }

  return { action: "none" };
}

export interface PromptCoord {
  lat: number;
  lng: number;
}

export interface PromptViewportPadding {
  topLeft: [number, number];
  bottomRight: [number, number];
}

export interface PromptViewportFollowupInput {
  allCoords: PromptCoord[];
  addedCoords: PromptCoord[];
  isFollowup: boolean;
  viewportSize: { x: number; y: number };
  responsivePadding: PromptViewportPadding;
  addedScreenPoints?: Array<{ x: number; y: number }>;
  currentGeoBounds?: { south: number; west: number; north: number; east: number } | null;
}

export interface PromptViewportFollowupResult {
  shouldMove: boolean;
  reason: "initial" | "overflow" | "no_coords" | "no_new_coords" | "already_visible";
  bounds: { south: number; west: number; north: number; east: number } | null;
  maxZoom: number;
  fitPadding: PromptViewportPadding;
}

function clampPromptPadding(
  pad: PromptViewportPadding,
  viewportSize: { x: number; y: number }
): PromptViewportPadding {
  const maxSumX = Math.max(0, Math.round(viewportSize.x * 0.7));
  const maxSumY = Math.max(0, Math.round(viewportSize.y * 0.7));
  let tlX = Math.max(0, pad.topLeft[0] + 24);
  let tlY = Math.max(0, pad.topLeft[1] + 20);
  let brX = Math.max(0, pad.bottomRight[0] + 24);
  let brY = Math.max(0, pad.bottomRight[1] + 20);

  if (tlX + brX > maxSumX && tlX + brX > 0) {
    const scaleX = maxSumX / (tlX + brX);
    tlX = Math.floor(tlX * scaleX);
    brX = Math.floor(brX * scaleX);
  }
  if (tlY + brY > maxSumY && tlY + brY > 0) {
    const scaleY = maxSumY / (tlY + brY);
    tlY = Math.floor(tlY * scaleY);
    brY = Math.floor(brY * scaleY);
  }
  return {
    topLeft: [tlX, tlY],
    bottomRight: [brX, brY],
  };
}

export function evaluatePromptViewportFollowup(
  input: PromptViewportFollowupInput
): PromptViewportFollowupResult {
  const isValidCoord = (c: PromptCoord | null | undefined): c is PromptCoord =>
    Boolean(
      c &&
        Number.isFinite(c.lat) &&
        Number.isFinite(c.lng) &&
        Math.abs(c.lat) <= 90 &&
        Math.abs(c.lng) <= 180
    );

  const validAll = (input.allCoords || []).filter(isValidCoord);
  const fitPadding = clampPromptPadding(input.responsivePadding, input.viewportSize);

  if (validAll.length === 0) {
    return {
      shouldMove: false,
      reason: "no_coords",
      bounds: null,
      maxZoom: 7.0,
      fitPadding,
    };
  }

  let south = Infinity;
  let west = Infinity;
  let north = -Infinity;
  let east = -Infinity;
  for (const c of validAll) {
    if (c.lat < south) south = c.lat;
    if (c.lat > north) north = c.lat;
    if (c.lng < west) west = c.lng;
    if (c.lng > east) east = c.lng;
  }

  const bounds = { south, west, north, east };
  const spanLat = Math.abs(north - south);
  const spanLng = Math.abs(east - west);
  const isSingleOrTiny = validAll.length <= 1 || (spanLat < 0.08 && spanLng < 0.08);
  const maxZoom = isSingleOrTiny ? 7.0 : 7.4;

  if (!input.isFollowup) {
    return {
      shouldMove: true,
      reason: "initial",
      bounds,
      maxZoom,
      fitPadding,
    };
  }

  const validAdded = (input.addedCoords || []).filter(isValidCoord);
  if (validAdded.length === 0) {
    return {
      shouldMove: false,
      reason: "no_new_coords",
      bounds,
      maxZoom,
      fitPadding,
    };
  }

  const szX = Math.max(1, input.viewportSize.x);
  const szY = Math.max(1, input.viewportSize.y);
  const safeLeft = Math.min(szX * 0.35, Math.max(24, input.responsivePadding.topLeft[0] - 8));
  const safeTop = Math.min(szY * 0.35, Math.max(24, input.responsivePadding.topLeft[1] - 8));
  const safeRight =
    szX - Math.min(szX * 0.35, Math.max(24, input.responsivePadding.bottomRight[0] - 8));
  const safeBottom =
    szY - Math.min(szY * 0.35, Math.max(24, input.responsivePadding.bottomRight[1] - 8));

  let overflows = false;
  if (Array.isArray(input.addedScreenPoints) && input.addedScreenPoints.length > 0) {
    for (const pt of input.addedScreenPoints) {
      if (
        !Number.isFinite(pt.x) ||
        !Number.isFinite(pt.y) ||
        pt.x < safeLeft ||
        pt.x > safeRight ||
        pt.y < safeTop ||
        pt.y > safeBottom
      ) {
        overflows = true;
        break;
      }
    }
  }

  if (!overflows && input.currentGeoBounds) {
    const gb = input.currentGeoBounds;
    const latMargin = Math.max(0, (gb.north - gb.south) * 0.06);
    const lngMargin = Math.max(0, (gb.east - gb.west) * 0.06);
    const innerS = gb.south + latMargin;
    const innerN = gb.north - latMargin;
    const innerW = gb.west + lngMargin;
    const innerE = gb.east - lngMargin;
    for (const c of validAdded) {
      if (c.lat < innerS || c.lat > innerN || c.lng < innerW || c.lng > innerE) {
        overflows = true;
        break;
      }
    }
  }

  return {
    shouldMove: overflows,
    reason: overflows ? "overflow" : "already_visible",
    bounds,
    maxZoom,
    fitPadding,
  };
}

