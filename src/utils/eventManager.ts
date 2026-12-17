import { validateJmaAreaCodeName } from "../data/jmaAreas";
import { resolveJmaAreaCodeForMunicipality } from "../data/jmaMunicipalities";
import type {
  EventInfoType,
  EventLifecycleState,
  EventReportKind,
  FieldConflict,
  NormalizedQuakeMetadata,
  QuakeEvent,
  QuakeEventRecord,
  QuakeHypocenter,
  QuakeSource,
} from "../types/quake";

function nVal(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const x = Number(String(v).replace(/[NSEW]/gi, ""));
  return Number.isFinite(x) ? x : null;
}

export function normText(s: unknown): string {
  return String(s || "")
    .normalize("NFKC")
    .replace(/[\s　]/g, "")
    .replace(/ヶ/g, "ケ");
}

export interface TsunamiTextAnalysis {
  activeText: string;
  hasFullCancelClause: boolean;
  hasNegatedOrPartialCancel: boolean;
  hasActiveHazard: boolean;
}

function hasHazardInActiveText(activeText: string): boolean {
  return (
    activeText.includes("大津波警報") ||
    activeText.includes("津波警報") ||
    activeText.includes("津波注意報") ||
    (activeText.includes("津波") &&
      activeText.includes("注意") &&
      !activeText.includes("今後の情報に注意")) ||
    activeText.includes("若干の海面変動")
  );
}

export function analyzeTsunamiText(rawInput: unknown): TsunamiTextAnalysis {
  const raw = String(rawInput || "").trim();
  if (!raw) {
    return {
      activeText: "",
      hasFullCancelClause: false,
      hasNegatedOrPartialCancel: false,
      hasActiveHazard: false,
    };
  }
  const clauses = raw
    .split(/[。\n、，]+|(?<=解除し)/)
    .map((c) => c.trim())
    .filter(Boolean);

  let hasFullCancelClause = false;
  let hasNegatedOrPartialCancel = false;
  const activeClauses: string[] = [];

  for (const c of clauses) {
    const hasTsunamiAlertWord = /(?:大津波警報|津波(?:の)?(?:警報|注意報|予報))/.test(c);
    // Negated / future cancellation must never be read as a full cancellation:
    // 解除されません / 解除されてはいません / 解除はされていません /
    // 解除する見込み・予定 / 解除の見込み etc. all mean the alert continues.
    const alreadyCancelled = /解除(?:し|され)(?:まし)?た/.test(c);
    const isNegatedCancel =
      /解除され(?:てい|ておら|てな)|解除(?:いたしま|しま)?せん|解除せず|未解除|継続/.test(c) ||
      /解除[^、。]{0,10}?(?:されません|されてはいません|はされていません|されていません|されていない|されておらず|されず|しない|しません|いたしません|できません|には至|に至ら)/.test(
        c
      ) ||
      (!alreadyCancelled &&
        /解除(?:する|される|の|が|は)?(?:見込|予定|めど)/.test(c)) ||
      (!alreadyCancelled && /解除[^、。]{0,8}?(?:見込|予定)/.test(c));
    // Region-limited cancellation (e.g. 北海道の津波警報を解除しました /
    // 北海道太平洋沿岸中部の津波注意報は解除しました /
    // 北海道に発表されていた津波警報は解除 / 津波警報を北海道で解除)
    // is partial, not a full cancellation. Err on the safe side: any
    // geographic qualifier attached to the alert means other regions may
    // still be under warning, so the banner/sound must not be cleared.
    // Only explicit all-region wording (全国/すべて/全域/各地...) counts
    // as a full cancellation despite a geographic-looking prefix.
    const geoSuffix =
      "(?:県|府|都|道|地方|沿岸|海岸|湾|半島|諸島|群島|列島|島|市|町|村|部|沖|側|周辺|一帯|区域|海域|水域|付近|方面|灘|海|峡)";
    const alertWord = "(?:大津波警報|津波(?:の)?(?:警報|注意報|予報))";
    const isRegionLimitedCancel =
      !/(?:全国|すべて|全て|全域|全地域|全ての地域|各地|日本沿岸のすべて)/.test(c) &&
      (new RegExp(
        `^(?![^、。]*(?:発表中|出されている|発表されている)の)[^、。]{1,24}の${alertWord}(?:は|が|を|も|については|についても)?解除`
      ).test(c) ||
        new RegExp(`${geoSuffix}の${alertWord}`).test(c) ||
        new RegExp(
          `${alertWord}(?:は|が|を)[^、。]{0,20}?${geoSuffix}(?:で|では|において|については)解除`
        ).test(c) ||
        new RegExp(
          `[^、。]{0,24}?${geoSuffix}(?:では|において|については|に発表されていた|に出されていた|に発表された|に出された|に発表中の|に出されている)[^、。]{0,12}?${alertWord}(?:は|が|を|も)?解除`
        ).test(c) ||
        new RegExp(
          `^[^、。]{1,24}?(?:に発表されていた|に出されていた|に発表された|に出された)${alertWord}(?:は|が|を|も)?解除`
        ).test(c));
    const isPartialCancel = /一部/.test(c) || isRegionLimitedCancel;
    const isEvacOrOtherWord =
      /(?:避難指示|避難勧告|避難命令|警戒区域|通行止め|運転見合わせ|避難解除)/.test(c);
    const isTsunamiContextCancel =
      c.includes("解除") && (!isEvacOrOtherWord || hasTsunamiAlertWord);

    if (isTsunamiContextCancel && (isNegatedCancel || isPartialCancel)) {
      hasNegatedOrPartialCancel = true;
    }

    const isExplicitFullCancelClause =
      isTsunamiContextCancel &&
      !isNegatedCancel &&
      !isPartialCancel &&
      (hasTsunamiAlertWord || /(?:すべて|全て|全面)解除/.test(c));

    if (isExplicitFullCancelClause) {
      hasFullCancelClause = true;
    } else {
      activeClauses.push(c);
    }
  }

  const activeText = activeClauses.join(" ");
  const hasActiveHazard = hasHazardInActiveText(activeText);
  return {
    activeText,
    hasFullCancelClause,
    hasNegatedOrPartialCancel,
    hasActiveHazard,
  };
}

export function hasExplicitTsunamiCancellation(
  notice?: unknown,
  cancelledFlag?: unknown
): boolean {
  if (cancelledFlag === true) return true;
  const raw = String(notice || "").trim();
  if (!raw || !raw.includes("解除")) return false;
  const analysis = analyzeTsunamiText(raw);
  return (
    analysis.hasFullCancelClause &&
    !analysis.hasActiveHazard &&
    !analysis.hasNegatedOrPartialCancel
  );
}

export function normalizeTsunamiNoticeText(notice?: unknown): string {
  const raw = String(notice || "").trim();
  if (!raw) return "";
  const cleaned = raw.replace(/[。\s　]+$/g, "");
  const { activeText, hasFullCancelClause, hasNegatedOrPartialCancel } =
    analyzeTsunamiText(cleaned);
  const hasActiveHazard =
    activeText.includes("警報") ||
    (activeText.includes("注意") && !activeText.includes("今後の情報に注意")) ||
    activeText.includes("海面変動");
  if (
    !hasActiveHazard &&
    !hasNegatedOrPartialCancel &&
    (cleaned === "この地震による津波の心配はありません" ||
      cleaned === "津波の心配はありません" ||
      cleaned === "津波の心配なし" ||
      hasFullCancelClause ||
      cleaned.includes("津波の心配はありません") ||
      cleaned.includes("津波の心配なし"))
  ) {
    return "津波の心配なし";
  }
  return raw;
}

export function isFallbackOrProvisionalTsunamiNotice(notice?: unknown): boolean {
  const raw = String(notice || "").trim();
  if (!raw) return true;
  if (raw.includes("今後の情報に注意")) return true;
  if (raw.includes("調査中") || raw.includes("津波の有無")) return true;
  return false;
}

export function tsunamiNoticeFromDomestic(domesticTsunami?: unknown): string {
  const d = String(domesticTsunami || "").trim();
  const map: Record<string, string> = {
    None: "津波の心配なし",
    Checking: "津波の有無を調査中",
    NonEffective: "若干の海面変動あり",
    Watch: "津波注意報を発表中",
    Warning: "津波警報等を発表中",
    MajorWarning: "大津波警報を発表中",
  };
  return map[d] || "";
}

export function classifyTsunamiRank(
  domesticTsunami?: unknown,
  tsunamiNotice?: unknown
): number {
  const d = String(domesticTsunami || "").trim();
  const rawNotice = String(tsunamiNotice || "").trim();
  const nText = normalizeTsunamiNoticeText(rawNotice);
  const analysis = analyzeTsunamiText(nText);
  const { activeText, hasNegatedOrPartialCancel } = analysis;
  // A structured hazard status (domesticTsunami) is authoritative over
  // free-text cancellation wording, mirroring dmdata code priority.
  const hasStructuredHazard = ["MajorWarning", "Warning", "Watch", "NonEffective"].includes(d);
  if (!hasStructuredHazard && hasExplicitTsunamiCancellation(rawNotice)) return 2;

  if (d === "MajorWarning" || activeText.includes("大津波警報")) return 6;
  if (d === "Warning" || activeText.includes("津波警報")) return 5;
  if (
    d === "Watch" ||
    activeText.includes("津波注意報") ||
    (activeText.includes("津波") && activeText.includes("注意") && !activeText.includes("今後の情報に注意"))
  ) {
    return 4;
  }
  if (d === "NonEffective" || activeText.includes("若干の海面変動")) return 3;
  if (hasNegatedOrPartialCancel) return 0;
  if (d === "None" || nText === "津波の心配なし") return 2;
  if (d === "Checking" || activeText.includes("調査中") || activeText.includes("津波の有無")) return 1;
  if (!nText || activeText.includes("今後の情報に注意")) return 0;
  if (
    activeText.includes("津波") &&
    !/(?:避難指示|避難勧告|避難命令|警戒区域|避難解除)/.test(activeText)
  ) {
    return 3;
  }
  return 0;
}

export function resolveNormalizedTsunamiPair(
  domesticTsunami?: unknown,
  tsunamiNotice?: unknown
): { domesticTsunami?: string; tsunamiNotice?: string; rank: number } {
  const rawD = String(domesticTsunami || "").trim();
  const rawNotice = String(tsunamiNotice || "").trim();
  const normN = normalizeTsunamiNoticeText(rawNotice);
  const rank = classifyTsunamiRank(rawD, rawNotice);

  if (rank === 2) {
    return {
      domesticTsunami: "None",
      tsunamiNotice: "津波の心配なし",
      rank: 2,
    };
  }
  if (rank >= 3) {
    const finalNotice =
      normN && !isFallbackOrProvisionalTsunamiNotice(normN)
        ? normN
        : tsunamiNoticeFromDomestic(rawD) || normN;
    const finalDomestic =
      rawD && rawD !== "Unknown" && rawD !== "Checking" && rawD !== "None"
        ? rawD
        : rank === 6 || rank === 5
          ? "Warning"
          : rank === 4
            ? "Watch"
            : "NonEffective";
    return {
      domesticTsunami: finalDomestic,
      tsunamiNotice: finalNotice || undefined,
      rank,
    };
  }
  if (rank === 1) {
    return {
      domesticTsunami: "Checking",
      tsunamiNotice:
        normN && !normN.includes("今後の情報に注意") ? normN : "津波の有無を調査中",
      rank: 1,
    };
  }
  return {
    domesticTsunami: rawD || undefined,
    tsunamiNotice: normN || undefined,
    rank: 0,
  };
}

export function mergeTsunamiInfo(
  existingEq?: { domesticTsunami?: unknown; tsunamiNotice?: unknown; tsunamiCancelled?: unknown } | null,
  incomingEq?: { domesticTsunami?: unknown; tsunamiNotice?: unknown; tsunamiCancelled?: unknown } | null,
  options?: {
    preferIncoming?: boolean;
    isCorrection?: boolean;
    allowDowngrade?: boolean;
    existingTimeMs?: number;
    incomingTimeMs?: number;
    incomingIsOlder?: boolean;
  }
): { domesticTsunami?: string; tsunamiNotice?: string; tsunamiCancelled?: boolean } {
  const cur = resolveNormalizedTsunamiPair(existingEq?.domesticTsunami, existingEq?.tsunamiNotice);
  const inc = resolveNormalizedTsunamiPair(incomingEq?.domesticTsunami, incomingEq?.tsunamiNotice);
  const curCancelled =
    cur.rank === 2 &&
    hasExplicitTsunamiCancellation(existingEq?.tsunamiNotice, existingEq?.tsunamiCancelled);
  const explicitCancellation =
    inc.rank === 2 &&
    hasExplicitTsunamiCancellation(incomingEq?.tsunamiNotice, incomingEq?.tsunamiCancelled);

  const hasBothTimes =
    Number.isFinite(options?.existingTimeMs) && Number.isFinite(options?.incomingTimeMs);
  const incomingStrictlyOlder =
    Boolean(options?.incomingIsOlder) ||
    (hasBothTimes && Number(options!.incomingTimeMs) < Number(options!.existingTimeMs));
  const incomingNewerOrEqual =
    !incomingStrictlyOlder &&
    (!hasBothTimes || Number(options!.incomingTimeMs) >= Number(options!.existingTimeMs));

  const wrapCur = () => ({
    domesticTsunami: cur.domesticTsunami,
    tsunamiNotice: cur.tsunamiNotice,
    ...(curCancelled ? { tsunamiCancelled: true } : {}),
  });
  const wrapInc = (cancelledFlag = explicitCancellation) => ({
    domesticTsunami: inc.domesticTsunami,
    tsunamiNotice: inc.tsunamiNotice,
    ...(inc.rank === 2 && cancelledFlag ? { tsunamiCancelled: true } : {}),
  });

  // Never allow a strictly older report (stale cancellation or stale warning) to overwrite
  // a newer confirmed tsunami decision unless explicitly marked as a correction.
  if (incomingStrictlyOlder && !options?.isCorrection && cur.rank >= 2) {
    return wrapCur();
  }

  if (explicitCancellation && inc.rank === 2 && (incomingNewerOrEqual || options?.isCorrection)) {
    return wrapInc(true);
  }
  if (inc.rank > cur.rank) {
    return wrapInc(false);
  }
  if (inc.rank === cur.rank) {
    if (options?.preferIncoming && !incomingStrictlyOlder && (inc.tsunamiNotice || inc.domesticTsunami)) {
      return {
        domesticTsunami: inc.domesticTsunami || cur.domesticTsunami,
        tsunamiNotice: inc.tsunamiNotice || cur.tsunamiNotice,
        ...(inc.rank === 2 && (explicitCancellation || curCancelled)
          ? { tsunamiCancelled: true }
          : {}),
      };
    }
    return {
      domesticTsunami: cur.domesticTsunami || inc.domesticTsunami,
      tsunamiNotice: cur.tsunamiNotice || inc.tsunamiNotice,
      ...(cur.rank === 2 && (curCancelled || (explicitCancellation && incomingNewerOrEqual))
        ? { tsunamiCancelled: true }
        : {}),
    };
  }
  if (
    (options?.isCorrection || (options?.allowDowngrade && !incomingStrictlyOlder)) &&
    inc.rank >= 2
  ) {
    return wrapInc(explicitCancellation);
  }
  return wrapCur();
}

function parseTimeMs(raw: unknown): number {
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

function formatJstTimestamp(ms: number): string {
  const jst = new Date(ms + 9 * 3600_000);
  const p = (v: number) => String(v).padStart(2, "0");
  return `${jst.getUTCFullYear()}/${p(jst.getUTCMonth() + 1)}/${p(jst.getUTCDate())} ${p(
    jst.getUTCHours()
  )}:${p(jst.getUTCMinutes())}:${p(jst.getUTCSeconds())}`;
}

export function distKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = (x: number) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat);
  const dLng = r(b.lng - a.lng);
  const q =
    Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(q), Math.sqrt(Math.max(0, 1 - q)));
}

function scaleNum(v: unknown): number | null {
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
  const value = nVal(v);
  if (value === null) return null;
  return value >= 10 ? value : value >= 1 && value <= 4 ? value * 10 : null;
}

function concreteScaleNum(v: unknown): number | null {
  const s = scaleNum(v);
  return s !== null && s >= 10 && s <= 70 ? s : null;
}

function eewScaleMax(d?: QuakeEvent | null): number {
  if (!d) return -1;
  let m = concreteScaleNum(d.earthquake?.maxScale) ?? -1;
  if (Array.isArray(d.areas)) {
    for (const a of d.areas) {
      const rawScale =
        a.scaleTo === 99 || a.scaleTo === "over" || a.scaleTo === "程度以上"
          ? a.scaleFrom
          : a.scaleTo ?? a.scaleFrom ?? a.maxScale ?? a.scale;
      const s = concreteScaleNum(rawScale);
      if (s !== null && s > m) m = s;
    }
  }
  return m;
}

export type EewFaultType = "crustal" | "interplate" | "intraslab";

export interface JmaIntensityCalcParams {
  epiKm: number;
  depth: number | null | undefined;
  magnitude: number | null | undefined;
  arv?: number | null;
  faultType?: EewFaultType | null;
  d?: number | null;
}

/**
 * 気象庁 緊急地震速報 予測震度計算
 * - 深さ D > 150km: 異常震域領域のため計算対象外 (null)
 * - Mw = Mj - 0.171 (宇津 1982)
 * - R = hypot(epi, D), halfFault = 0.5 * 10^(0.5*Mw - 1.85), X = max(3, R - halfFault)
 * - log10(PGV600) = 0.58*Mw + 0.0038*D + d - 1.29 - log10(X + 0.0028*10^(0.5*Mw)) - 0.002*X (司・翠川 1999)
 * - PGV700 = 0.9 * PGV600, PGV = PGV700 * ARV (デフォルト ARV = 1.4, 松岡・翠川 1994)
 * - I = 2.68 + 1.72 * log10(PGV) (翠川ほか 1999)
 */
export function computeJmaInstrumentalIntensityCore(params: JmaIntensityCalcParams): number | null {
  const mj = nVal(params.magnitude);
  if (mj === null || !(mj > 0)) return null;

  const rawDepth = nVal(params.depth);
  const depthVal = rawDepth !== null ? rawDepth : 10;
  if (depthVal > 150) return null;
  const D = Math.max(0, depthVal);

  const epi = Math.max(0, Number.isFinite(params.epiKm) ? params.epiKm : 0);
  const Mw = mj - 0.171;
  const R = Math.hypot(epi, D);
  const halfFault = 0.5 * Math.pow(10, 0.5 * Mw - 1.85);
  const X = Math.max(3, R - halfFault);

  let d = 0;
  if (params.d !== null && params.d !== undefined && Number.isFinite(params.d)) {
    d = params.d;
  } else if (params.faultType === "interplate") {
    d = -0.02;
  } else if (params.faultType === "intraslab") {
    d = D >= 60 ? 0.12 : 0;
  }

  const log10Pgv600 =
    0.58 * Mw +
    0.0038 * D +
    d -
    1.29 -
    Math.log10(X + 0.0028 * Math.pow(10, 0.5 * Mw)) -
    0.002 * X;
  const pgv600 = Math.pow(10, log10Pgv600);
  const pgv700 = 0.9 * pgv600;
  const arv =
    params.arv !== null && params.arv !== undefined && Number.isFinite(params.arv) && params.arv > 0
      ? params.arv
      : 1.4;
  const pgv = pgv700 * arv;
  if (!(pgv > 0) || !Number.isFinite(pgv)) return null;

  const inst = 2.68 + 1.72 * Math.log10(pgv);
  return Number.isFinite(inst) ? inst : null;
}

export const DEFAULT_ARV = 1.4;
export const ARV_GRID_CELL_DEG = 0.1;

export interface ArvSpatialBucketPoint {
  lat: number;
  lon: number;
  arv: number;
}

export interface ArvSpatialIndex {
  cellDeg: number;
  buckets: Map<number, ArvSpatialBucketPoint[]>;
  stationCount: number;
}

function arvCellKey(row: number, col: number): number {
  return (row + 1800) * 8192 + (col + 3600);
}

/**
 * 観測点リストの緯度・経度から約0.1度空間バケットインデックスを事前構築し、
 * EEWグリッド計算時にO(1)で近傍観測点のARV（地盤増幅率）を参照可能にする。
 */
export function buildArvSpatialIndex(
  stations: ReadonlyArray<{ lat: number; lon: number; arv?: number | null }>,
  cellDeg = ARV_GRID_CELL_DEG
): ArvSpatialIndex {
  const buckets = new Map<number, ArvSpatialBucketPoint[]>();
  let stationCount = 0;
  for (let i = 0; i < stations.length; i++) {
    const st = stations[i];
    if (
      !st ||
      !Number.isFinite(st.lat) ||
      !Number.isFinite(st.lon) ||
      Math.abs(st.lat) > 90 ||
      Math.abs(st.lon) > 180
    ) {
      continue;
    }
    const arv = st.arv;
    if (arv === null || arv === undefined || !Number.isFinite(arv) || !(arv > 0)) {
      continue;
    }
    const row = Math.floor(st.lat / cellDeg);
    const col = Math.floor(st.lon / cellDeg);
    const key = arvCellKey(row, col);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push({ lat: st.lat, lon: st.lon, arv });
    stationCount++;
  }
  return { cellDeg, buckets, stationCount };
}

/**
 * 近傍3x3セル（約0.1度単位）をO(1)探索して最寄り観測点のARVを返す。
 * 近傍に観測点が存在しない場合はデフォルトARV（1.4）へフォールバックする。
 */
export function lookupNearestStationArv(
  index: ArvSpatialIndex | null | undefined,
  lat: number,
  lon: number,
  fallbackArv = DEFAULT_ARV,
  maxDistKm = 25
): number {
  if (!index || index.stationCount === 0 || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return fallbackArv;
  }
  const cellDeg = index.cellDeg;
  const baseRow = Math.floor(lat / cellDeg);
  const baseCol = Math.floor(lon / cellDeg);
  const cosLat = Math.max(0.25, Math.cos((lat * Math.PI) / 180));
  const maxDegDistSq = (maxDistKm / 111.32) ** 2;

  let bestDistSq = Infinity;
  let bestArv = fallbackArv;

  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const list = index.buckets.get(arvCellKey(baseRow + dr, baseCol + dc));
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        const pt = list[i];
        const dLat = pt.lat - lat;
        const dLon = (pt.lon - lon) * cosLat;
        const dSq = dLat * dLat + dLon * dLon;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestArv = pt.arv;
        }
      }
    }
  }

  return bestDistSq <= maxDegDistSq ? bestArv : fallbackArv;
}

export interface ScreenCullCandidate<T> {
  item: T;
  x: number;
  y: number;
  scale: number;
}

/**
 * 画面ピクセル座標上の軽量バウンディングボックス衝突判定を行い、
 * 高震度優先で重なるラベルを非表示（間引き）にする。
 */
export function cullOverlappingScreenLabels<T>(
  candidates: ReadonlyArray<ScreenCullCandidate<T>>,
  boxWidth = 36,
  boxHeight = 36
): { visible: T[]; hidden: T[] } {
  const ordered = [...candidates].sort((a, b) => b.scale - a.scale);
  const halfW = boxWidth / 2;
  const halfH = boxHeight / 2;
  const placed: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  const visible: T[] = [];
  const hidden: T[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i];
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) {
      hidden.push(c.item);
      continue;
    }
    const left = c.x - halfW;
    const right = c.x + halfW;
    const top = c.y - halfH;
    const bottom = c.y + halfH;

    let overlaps = false;
    for (let j = 0; j < placed.length; j++) {
      const p = placed[j];
      if (left < p.right && right > p.left && top < p.bottom && bottom > p.top) {
        overlaps = true;
        break;
      }
    }
    if (overlaps) {
      hidden.push(c.item);
    } else {
      placed.push({ left, right, top, bottom });
      visible.push(c.item);
    }
  }

  return { visible, hidden };
}

export function instrumentalIntensityToScale(inst: number | null | undefined): number | null {
  if (inst === null || inst === undefined || !Number.isFinite(inst)) return null;
  if (inst >= 6.5) return 70;
  if (inst >= 6.0) return 60;
  if (inst >= 5.5) return 55;
  if (inst >= 5.0) return 50;
  if (inst >= 4.5) return 45;
  if (inst >= 3.5) return 40;
  if (inst >= 2.5) return 30;
  if (inst >= 1.5) return 20;
  if (inst >= 0.5) return 10;
  return null;
}

export function scaleToMinInstrumentalIntensity(scale: number | null | undefined): number | null {
  const sc = scaleNum(scale);
  switch (sc) {
    case 70:
      return 6.5;
    case 60:
      return 6.0;
    case 55:
      return 5.5;
    case 50:
      return 5.0;
    case 45:
    case 46:
      return 4.5;
    case 40:
      return 3.5;
    case 30:
      return 2.5;
    case 20:
      return 1.5;
    case 10:
      return 0.5;
    default:
      return null;
  }
}

export function detectEewStationCount(raw: Record<string, any> | null | undefined): number | null {
  if (!raw || typeof raw !== "object") return null;
  const directCandidates = [
    raw.detectedStations,
    raw.stationCount,
    raw.detectPoints,
    raw.numStations,
    raw.Stations,
    raw.Accuracy?.Stations,
    raw.accuracy?.stations,
  ];
  for (const val of directCandidates) {
    const parsed = nVal(val);
    if (parsed !== null && parsed >= 0) {
      return Math.floor(parsed);
    }
  }

  const textCandidates = [
    raw.Accuracy?.Epicenter,
    raw.accuracy?.epicenter,
    raw.Accuracy?.Magnitude,
    raw.accuracy?.magnitude,
    raw.Accuracy?.Depth,
    raw.Condition,
    raw.condition,
    raw.earthquake?.condition,
    raw.issue?.info,
    raw.Title,
    raw.title,
    raw.Hypocenter,
  ];
  for (const txt of textCandidates) {
    if (!txt) continue;
    const normalized = String(txt).normalize("NFKC");
    const m = normalized.match(/(?:IPF\s*法[（(]|PLUM\s*法[（(]|着未着法[（(])?\s*(\d+)\s*点/i);
    if (m) {
      const cnt = Number(m[1]);
      if (Number.isFinite(cnt) && cnt >= 0) return Math.floor(cnt);
    }
    if (/単独\s*観測点|単一点|1点検知/.test(normalized)) {
      return 1;
    }
  }
  return null;
}

export function detectEewAccuracyInfo(raw: Record<string, any> | null | undefined): {
  isOnePoint: boolean;
  detectedStations: number | null;
  epicenterRank: number | null;
} {
  if (!raw || typeof raw !== "object") {
    return { isOnePoint: false, detectedStations: null, epicenterRank: null };
  }
  const detectedStations = detectEewStationCount(raw);
  const rankCandidates = [
    raw.accuracyEpicenterRank,
    raw.accuracy?.epicenterRank,
    Array.isArray(raw.accuracy?.epicenters) ? raw.accuracy.epicenters[0] : undefined,
    Array.isArray(raw.Accuracy?.Epicenters) ? raw.Accuracy.Epicenters[0] : undefined,
    Array.isArray(raw.earthquake?.accuracy?.epicenters) ? raw.earthquake.accuracy.epicenters[0] : undefined,
    raw.earthquake?.hypocenter?.accuracy?.epicenters?.[0],
    raw.Accuracy?.EpicenterRank,
  ];
  let epicenterRank: number | null = null;
  for (const rc of rankCandidates) {
    const parsed = nVal(rc);
    if (parsed !== null && parsed >= 0 && parsed <= 9) {
      epicenterRank = Math.floor(parsed);
      break;
    }
  }

  const explicitFlag =
    raw.is_one_point === true || raw.isOnePoint === true || raw.is_one_point === 1 || raw.isOnePoint === 1
      ? true
      : raw.is_one_point === false || raw.isOnePoint === false || raw.is_one_point === 0 || raw.isOnePoint === 0
        ? false
        : null;

  const textBlob = [
    raw.Accuracy?.Epicenter,
    raw.accuracy?.epicenter,
    raw.Condition,
    raw.condition,
    raw.earthquake?.condition,
    raw.Hypocenter,
    raw.Title,
    raw.title,
  ]
    .filter(Boolean)
    .map((x) => String(x).normalize("NFKC"))
    .join(" ");

  const isPlumOrAssumption = Boolean(
    raw.isPlum === true ||
      raw.isAssumption === true ||
      /仮定|PLUM|レベル法|単独\s*観測点|単一点|1点検知/.test(textBlob)
  );

  // Explicit multi-station observation (>=2) or IPF rank 2..8 immediately clears 1-point flag
  let isOnePoint = false;
  if (detectedStations !== null) {
    isOnePoint = detectedStations === 1;
  } else if (explicitFlag !== null) {
    isOnePoint = explicitFlag;
  } else if (epicenterRank !== null && epicenterRank >= 2 && epicenterRank <= 8) {
    isOnePoint = false;
  } else if (epicenterRank === 1 || epicenterRank === 9 || isPlumOrAssumption) {
    isOnePoint = true;
  }

  return {
    isOnePoint,
    detectedStations:
      detectedStations !== null
        ? detectedStations
        : epicenterRank === 1
          ? 1
          : epicenterRank === 2
            ? 2
            : epicenterRank === 3
              ? 3
              : epicenterRank === 4
                ? 5
                : null,
    epicenterRank,
  };
}

export interface EewAnnouncementInput {
  isCancelled?: boolean;
  detectedStations?: number | null;
  hasWarnFlag?: boolean;
  explicitIsWarn?: boolean | null;
  explicitForecastTitle?: boolean;
  maxScale?: number | null;
  maxInstrumentalIntensity?: number | null;
  magnitude?: number | null;
  depth?: number | null;
  faultType?: EewFaultType | null;
  d?: number | null;
}

export interface EewAnnouncementResult {
  kind: "warning" | "forecast" | "cancel" | "none";
  isWarn: boolean;
  isForecast: boolean;
  detectedStations: number | null;
  maxInstrumentalIntensity: number | null;
  maxScale: number | null;
}

/**
 * 気象庁 緊急地震速報「警報」「予報」判定:
 * - 警報 (warning): 検知観測点数 >= 2（または観測点数未記載かつ警報フラグあり）かつ 最大予測震度 5弱 (I >= 4.5) 以上
 * - 予報 (forecast): 検知観測点数 >= 1（1点検知ノイズを含む、または点数未記載）かつ (I >= 2.5 または Mj >= 3.5)
 */
export function classifyEewAnnouncementCore(input: EewAnnouncementInput): EewAnnouncementResult {
  const detectedStations =
    input.detectedStations !== undefined &&
    input.detectedStations !== null &&
    Number.isFinite(input.detectedStations) &&
    input.detectedStations >= 0
      ? Math.floor(input.detectedStations)
      : null;

  const rawMaxScale = concreteScaleNum(input.maxScale);
  const mag = nVal(input.magnitude);
  const dep = nVal(input.depth);

  let calcI: number | null =
    input.maxInstrumentalIntensity !== undefined &&
    input.maxInstrumentalIntensity !== null &&
    Number.isFinite(input.maxInstrumentalIntensity)
      ? input.maxInstrumentalIntensity
      : null;

  if (calcI === null && mag !== null && mag > 0 && (dep === null || dep <= 150)) {
    calcI = computeJmaInstrumentalIntensityCore({
      epiKm: 0,
      depth: dep ?? 10,
      magnitude: mag,
      faultType: input.faultType,
      d: input.d,
    });
  }

  const calcScale = instrumentalIntensityToScale(calcI);
  const effectiveScale = rawMaxScale !== null && rawMaxScale >= 10 ? rawMaxScale : calcScale;
  const scaleMinI = scaleToMinInstrumentalIntensity(rawMaxScale);
  const effectiveI =
    rawMaxScale !== null && rawMaxScale >= 10
      ? scaleMinI !== null && calcI !== null && calcScale === rawMaxScale
        ? Math.max(scaleMinI, calcI)
        : scaleMinI
      : calcI;

  if (input.isCancelled) {
    return {
      kind: "cancel",
      isWarn: false,
      isForecast: false,
      detectedStations,
      maxInstrumentalIntensity: effectiveI,
      maxScale: effectiveScale,
    };
  }

  if (detectedStations === 0) {
    return {
      kind: "none",
      isWarn: false,
      isForecast: false,
      detectedStations,
      maxInstrumentalIntensity: effectiveI,
      maxScale: effectiveScale,
    };
  }

  const forecastMet =
    (effectiveI !== null && effectiveI >= 2.5) ||
    (effectiveScale !== null && effectiveScale >= 30) ||
    (mag !== null && mag >= 3.5);

  // 1点検知（東京湾M9.1誤報のような1点ノイズ電文を含む）は絶対に「警報」としない
  if (detectedStations === 1) {
    if (forecastMet || input.explicitForecastTitle) {
      return {
        kind: "forecast",
        isWarn: false,
        isForecast: true,
        detectedStations,
        maxInstrumentalIntensity: effectiveI,
        maxScale: effectiveScale,
      };
    }
    return {
      kind: "none",
      isWarn: false,
      isForecast: false,
      detectedStations,
      maxInstrumentalIntensity: effectiveI,
      maxScale: effectiveScale,
    };
  }

  const warnThresholdMet =
    (effectiveI !== null && effectiveI >= 4.5) || (effectiveScale !== null && effectiveScale >= 45);
  const explicitNoWarn = input.explicitIsWarn === false || Boolean(input.explicitForecastTitle);
  const warnEligible =
    detectedStations !== null
      ? detectedStations >= 2 && input.explicitIsWarn !== false
      : !explicitNoWarn && (Boolean(input.hasWarnFlag) || input.explicitIsWarn === true);

  if (warnEligible && warnThresholdMet) {
    return {
      kind: "warning",
      isWarn: true,
      isForecast: true,
      detectedStations,
      maxInstrumentalIntensity: effectiveI,
      maxScale: effectiveScale,
    };
  }

  if (forecastMet || input.explicitIsWarn === false || input.explicitForecastTitle) {
    return {
      kind: "forecast",
      isWarn: false,
      isForecast: true,
      detectedStations,
      maxInstrumentalIntensity: effectiveI,
      maxScale: effectiveScale,
    };
  }

  return {
    kind: "none",
    isWarn: false,
    isForecast: false,
    detectedStations,
    maxInstrumentalIntensity: effectiveI,
    maxScale: effectiveScale,
  };
}

const PREF_LIST = [
  "北海道",
  "青森",
  "岩手",
  "宮城",
  "秋田",
  "山形",
  "福島",
  "茨城",
  "栃木",
  "群馬",
  "埼玉",
  "千葉",
  "東京",
  "神奈川",
  "新潟",
  "富山",
  "石川",
  "福井",
  "山梨",
  "長野",
  "岐阜",
  "静岡",
  "愛知",
  "三重",
  "滋賀",
  "京都",
  "大阪",
  "兵庫",
  "奈良",
  "和歌山",
  "鳥取",
  "島根",
  "岡山",
  "広島",
  "山口",
  "徳島",
  "香川",
  "愛媛",
  "高知",
  "福岡",
  "佐賀",
  "長崎",
  "熊本",
  "大分",
  "宮崎",
  "鹿児島",
  "沖縄",
] as const;

const PREF_CENTROIDS: Record<string, { lat: number; lng: number }> = {
  北海道: { lat: 43.06, lng: 141.35 },
  青森: { lat: 40.82, lng: 140.74 },
  岩手: { lat: 39.7, lng: 141.15 },
  宮城: { lat: 38.27, lng: 140.87 },
  秋田: { lat: 39.72, lng: 140.1 },
  山形: { lat: 38.24, lng: 140.36 },
  福島: { lat: 37.75, lng: 140.47 },
  茨城: { lat: 36.34, lng: 140.45 },
  栃木: { lat: 36.57, lng: 139.88 },
  群馬: { lat: 36.39, lng: 139.06 },
  埼玉: { lat: 35.86, lng: 139.65 },
  千葉: { lat: 35.61, lng: 140.12 },
  東京: { lat: 35.69, lng: 139.69 },
  神奈川: { lat: 35.45, lng: 139.64 },
  新潟: { lat: 37.9, lng: 139.02 },
  富山: { lat: 36.7, lng: 137.21 },
  石川: { lat: 36.59, lng: 136.63 },
  福井: { lat: 36.07, lng: 136.22 },
  山梨: { lat: 35.66, lng: 138.57 },
  長野: { lat: 36.65, lng: 138.18 },
  岐阜: { lat: 35.39, lng: 136.72 },
  静岡: { lat: 34.98, lng: 138.38 },
  愛知: { lat: 35.18, lng: 136.91 },
  三重: { lat: 34.73, lng: 136.51 },
  滋賀: { lat: 35.0, lng: 135.87 },
  京都: { lat: 35.02, lng: 135.76 },
  大阪: { lat: 34.69, lng: 135.52 },
  兵庫: { lat: 34.69, lng: 135.18 },
  奈良: { lat: 34.69, lng: 135.83 },
  和歌山: { lat: 34.23, lng: 135.17 },
  鳥取: { lat: 35.5, lng: 134.24 },
  島根: { lat: 35.47, lng: 133.05 },
  岡山: { lat: 34.66, lng: 133.93 },
  広島: { lat: 34.4, lng: 132.46 },
  山口: { lat: 34.19, lng: 131.47 },
  徳島: { lat: 34.07, lng: 134.56 },
  香川: { lat: 34.34, lng: 134.04 },
  愛媛: { lat: 33.84, lng: 132.77 },
  高知: { lat: 33.56, lng: 133.53 },
  福岡: { lat: 33.61, lng: 130.42 },
  佐賀: { lat: 33.25, lng: 130.3 },
  長崎: { lat: 32.74, lng: 129.87 },
  熊本: { lat: 32.79, lng: 130.74 },
  大分: { lat: 33.24, lng: 131.61 },
  宮崎: { lat: 31.91, lng: 131.42 },
  鹿児島: { lat: 31.56, lng: 130.56 },
  沖縄: { lat: 26.21, lng: 127.68 },
};

const OFFSHORE_PREF_MAP: Array<[string, string[]]> = [
  ["日向灘", ["宮崎", "大分", "鹿児島", "熊本", "高知", "愛媛"]],
  ["相模湾", ["神奈川", "静岡", "東京", "千葉"]],
  ["駿河湾", ["静岡", "山梨", "愛知", "神奈川"]],
  ["東京湾", ["東京", "神奈川", "千葉", "埼玉"]],
  ["大阪湾", ["大阪", "兵庫", "和歌山", "奈良"]],
  ["伊勢湾", ["愛知", "三重", "岐阜"]],
  ["瀬戸内海", ["広島", "愛媛", "山口", "岡山", "香川", "大分"]],
  ["豊後水道", ["大分", "愛媛", "宮崎", "高知"]],
  ["紀伊水道", ["和歌山", "徳島", "兵庫", "大阪"]],
  ["能登", ["石川", "富山", "新潟", "福井"]],
  ["佐渡", ["新潟", "富山", "山形"]],
  ["若狭湾", ["福井", "京都", "滋賀"]],
  ["三陸", ["岩手", "宮城", "青森", "秋田"]],
  ["十勝", ["北海道"]],
  ["釧路", ["北海道"]],
  ["根室", ["北海道"]],
  ["浦河", ["北海道"]],
  ["胆振", ["北海道"]],
  ["日高", ["北海道"]],
  ["宗谷", ["北海道"]],
  ["留萌", ["北海道"]],
  ["網走", ["北海道"]],
  ["渡島", ["北海道", "青森"]],
  ["桧山", ["北海道"]],
  ["後志", ["北海道"]],
  ["石狩", ["北海道"]],
  ["空知", ["北海道"]],
  ["上川", ["北海道"]],
  ["津軽海峡", ["青森", "北海道"]],
  ["下北", ["青森", "北海道"]],
  ["房総", ["千葉", "東京", "神奈川", "茨城"]],
  ["伊豆", ["静岡", "東京", "神奈川"]],
  ["小笠原", ["東京"]],
  ["父島", ["東京"]],
  ["八丈島", ["東京"]],
  ["三宅島", ["東京"]],
  ["新島", ["東京", "静岡"]],
  ["トカラ", ["鹿児島", "沖縄"]],
  ["奄美", ["鹿児島", "沖縄"]],
  ["薩摩", ["鹿児島", "熊本", "宮崎"]],
  ["大隅", ["鹿児島", "宮崎"]],
  ["種子島", ["鹿児島", "宮崎"]],
  ["屋久島", ["鹿児島"]],
  ["五島", ["長崎", "佐賀", "福岡"]],
  ["天草", ["熊本", "長崎", "鹿児島"]],
  ["有明海", ["熊本", "長崎", "佐賀", "福岡"]],
  ["橘湾", ["長崎", "熊本"]],
  ["国後", ["北海道"]],
  ["択捉", ["北海道"]],
  ["色丹", ["北海道"]],
  ["千島", ["北海道"]],
  ["宮古島", ["沖縄"]],
  ["石垣島", ["沖縄"]],
  ["与那国", ["沖縄"]],
  ["西表", ["沖縄"]],
  ["沖縄本島", ["沖縄"]],
  ["周防灘", ["山口", "福岡", "大分"]],
  ["伊予灘", ["愛媛", "大分", "山口"]],
  ["安芸灘", ["広島", "愛媛"]],
  ["播磨灘", ["兵庫", "香川", "岡山", "徳島"]],
  ["遠州灘", ["静岡", "愛知"]],
  ["熊野灘", ["三重", "和歌山"]],
  ["土佐湾", ["高知"]],
];

export function cleanExplicitEventId(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!s || s === "undefined" || s === "null") return null;
  if (/^(EEW_|HIST_|PAST_EEW_|JMA_|P2P_|WOLFX_)/.test(s)) return null;
  return s;
}

export function extractExplicitEventId(ev?: Partial<QuakeEvent> | null): string | null {
  if (!ev) return null;
  return cleanExplicitEventId(ev.issue?.eventId) || cleanExplicitEventId(ev.eventId);
}

export function extractOriginMs(ev?: Partial<QuakeEvent> | null): number {
  if (!ev) return NaN;
  const raw =
    ev.earthquake?.originTime ||
    ev.earthquake?.time ||
    (ev.cancelled ? ev.time : undefined);
  return parseTimeMs(raw);
}

export function extractAnnouncedMs(ev?: Partial<QuakeEvent> | null): number {
  if (!ev) return NaN;
  return parseTimeMs(ev.issue?.time || ev.time || ev.earthquake?.originTime || ev.earthquake?.time);
}

export function extractSerialNum(ev?: Partial<QuakeEvent> | null): number {
  if (!ev) return 0;
  const raw = ev.issue?.serial ?? ev.issue?.report ?? ev.serial ?? "";
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function extractInfoType(ev?: Partial<QuakeEvent> | null): EventInfoType {
  if (!ev) return "normal";
  if (ev.infoType === "cancel" || ev.infoType === "correction" || ev.infoType === "normal") {
    return ev.infoType;
  }
  const issueType = String(ev.issue?.type || "");
  const infoStr = String(ev.issue?.infoType || "");
  if (ev.cancelled || issueType === "Cancel" || infoStr.includes("取消")) return "cancel";
  const corr = ev.issue?.correct;
  if (
    corr === true ||
    (typeof corr === "string" && corr !== "" && corr !== "None" && corr !== "false") ||
    infoStr.includes("訂正")
  ) {
    return "correction";
  }
  return "normal";
}

export function isGenericHypoName(name: string): boolean {
  const s = normText(name);
  return !s || s.includes("調査中") || s.includes("震源情報") || s === "震源地";
}

const PREF_FULL_PAIRS: ReadonlyArray<readonly [full: string, short: string]> = PREF_LIST.map(
  (short) => [
    short === "北海道"
      ? "北海道"
      : short === "東京"
        ? "東京都"
        : short === "京都" || short === "大阪"
          ? `${short}府`
          : `${short}県`,
    short,
  ]
);

export function extractPrefTokens(text: string): string[] {
  const n = normText(text);
  if (!n) return [];
  const hits: string[] = [];
  const addHit = (short: string) => {
    if (!hits.includes(short)) hits.push(short);
  };

  for (const [full, short] of PREF_FULL_PAIRS) {
    if (n === full || n === short) {
      addHit(short);
      return hits;
    }
  }

  let remaining = n;
  for (const [full, short] of PREF_FULL_PAIRS) {
    if (remaining.includes(full)) {
      addHit(short);
      remaining = remaining.split(full).join(" ");
    }
  }

  const segments = remaining.split(/[・,、\/（）()\[\]\s]+/).filter(Boolean);
  for (const seg of segments) {
    for (const [, short] of PREF_FULL_PAIRS) {
      if (seg === short || seg.startsWith(short)) {
        addHit(short);
      }
    }
  }

  for (const [kw, prefs] of OFFSHORE_PREF_MAP) {
    if (n.includes(normText(kw))) {
      for (const p of prefs) {
        addHit(p);
      }
    }
  }
  return hits;
}

interface EventGeoSignals {
  hypoName: string;
  hypoKnown: boolean;
  lat: number | null;
  lon: number | null;
  prefs: Set<string>;
  areas: Set<string>;
  pointCoords: Array<{ lat: number; lng: number }>;
}

function extractEventGeoSignals(ev: QuakeEvent): EventGeoSignals {
  const h = ev.earthquake?.hypocenter;
  const hypoName = normText(h?.name || "");
  const hypoKnown = Boolean(hypoName && !isGenericHypoName(hypoName));
  const lat = nVal(h?.latitude);
  const lon = nVal(h?.longitude);
  const prefs = new Set<string>();
  const areas = new Set<string>();
  const pointCoords: Array<{ lat: number; lng: number }> = [];

  if (hypoKnown) {
    for (const p of extractPrefTokens(hypoName)) prefs.add(p);
  }

  for (const pt of ev.points || []) {
    if (pt.pref) {
      for (const p of extractPrefTokens(pt.pref)) prefs.add(p);
    }
    const addrText = String(pt.area || pt.addr || pt.name || pt.region || "");
    if (addrText) {
      const nAddr = normText(addrText);
      if (nAddr) areas.add(nAddr);
      for (const p of extractPrefTokens(nAddr)) prefs.add(p);
    }
    const pLat = nVal(pt.latitude ?? pt.lat);
    const pLon = nVal(pt.longitude ?? pt.lon ?? pt.lng);
    if (pLat !== null && pLon !== null && Math.abs(pLat) <= 90 && Math.abs(pLon) <= 180) {
      pointCoords.push({ lat: pLat, lng: pLon });
    }
  }

  for (const ar of ev.areas || []) {
    if (ar.pref) {
      for (const p of extractPrefTokens(ar.pref)) prefs.add(p);
    }
    const aText = String(ar.name || ar.area || ar.region || "");
    if (aText) {
      const nA = normText(aText);
      if (nA) areas.add(nA);
      for (const p of extractPrefTokens(nA)) prefs.add(p);
    }
    const aLat = nVal(ar.latitude ?? ar.lat);
    const aLon = nVal(ar.longitude ?? ar.lon ?? ar.lng);
    if (aLat !== null && aLon !== null && Math.abs(aLat) <= 90 && Math.abs(aLon) <= 180) {
      pointCoords.push({ lat: aLat, lng: aLon });
    }
  }

  return {
    hypoName,
    hypoKnown,
    lat: lat !== null && Math.abs(lat) <= 90 ? lat : null,
    lon: lon !== null && Math.abs(lon) <= 180 ? lon : null,
    prefs,
    areas,
    pointCoords,
  };
}

export function sameRegionName(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  const aPrefs = extractPrefTokens(a);
  const bPrefs = extractPrefTokens(b);
  return aPrefs.some((p) => bPrefs.includes(p));
}

export function hasGeoCorroboration(a: QuakeEvent, b: QuakeEvent): boolean {
  const ga = extractEventGeoSignals(a);
  const gb = extractEventGeoSignals(b);

  if (ga.hypoKnown && gb.hypoKnown) {
    if (sameRegionName(ga.hypoName, gb.hypoName)) return true;
    // Different known hypocenter names with no overlapping prefs -> check coords or reject
    if (ga.prefs.size > 0 && gb.prefs.size > 0) {
      const prefOverlap = [...ga.prefs].some((p) => gb.prefs.has(p));
      if (!prefOverlap) {
        if (ga.lat !== null && ga.lon !== null && gb.lat !== null && gb.lon !== null) {
          return distKm({ lat: ga.lat, lng: ga.lon }, { lat: gb.lat, lng: gb.lon }) <= 45;
        }
        return false;
      }
    }
  }

  // Shared prefecture or area/station token
  for (const p of ga.prefs) {
    if (gb.prefs.has(p)) return true;
  }
  for (const ar of ga.areas) {
    if (gb.areas.has(ar)) return true;
    if (gb.hypoKnown && (ar.includes(gb.hypoName) || gb.hypoName.includes(ar))) return true;
  }
  for (const ar of gb.areas) {
    if (ga.hypoKnown && (ar.includes(ga.hypoName) || ga.hypoName.includes(ar))) return true;
  }

  // If both know non-empty disjoint prefectures, reject before trying coordinate distance
  if (ga.prefs.size > 0 && gb.prefs.size > 0) {
    const anyOverlap = [...ga.prefs].some((p) => gb.prefs.has(p));
    // Allow spatial check only when distance is close (e.g., Tokyo/Chiba border)
    if (!anyOverlap) {
      if (ga.lat !== null && ga.lon !== null && gb.pointCoords.length > 0) {
        const minD = Math.min(...gb.pointCoords.map((pt) => distKm({ lat: ga.lat!, lng: ga.lon! }, pt)));
        return minD <= 120;
      }
      if (gb.lat !== null && gb.lon !== null && ga.pointCoords.length > 0) {
        const minD = Math.min(...ga.pointCoords.map((pt) => distKm({ lat: gb.lat!, lng: gb.lon! }, pt)));
        return minD <= 120;
      }
      // Check pref centroids if one side only has pref names and the other has hypocenter coords
      if (ga.lat !== null && ga.lon !== null && gb.prefs.size > 0) {
        const minPrefKm = Math.min(
          ...[...gb.prefs].map((p) =>
            PREF_CENTROIDS[p] ? distKm({ lat: ga.lat!, lng: ga.lon! }, PREF_CENTROIDS[p]) : Infinity
          )
        );
        return minPrefKm <= 220;
      }
      if (gb.lat !== null && gb.lon !== null && ga.prefs.size > 0) {
        const minPrefKm = Math.min(
          ...[...ga.prefs].map((p) =>
            PREF_CENTROIDS[p] ? distKm({ lat: gb.lat!, lng: gb.lon! }, PREF_CENTROIDS[p]) : Infinity
          )
        );
        return minPrefKm <= 220;
      }
      return false;
    }
  }

  // One has hypocenter coords and the other has point coords (no conflicting pref names)
  if (ga.lat !== null && ga.lon !== null && gb.pointCoords.length > 0) {
    const minD = Math.min(...gb.pointCoords.map((pt) => distKm({ lat: ga.lat!, lng: ga.lon! }, pt)));
    return minD <= 220;
  }
  if (gb.lat !== null && gb.lon !== null && ga.pointCoords.length > 0) {
    const minD = Math.min(...ga.pointCoords.map((pt) => distKm({ lat: gb.lat!, lng: gb.lon! }, pt)));
    return minD <= 220;
  }

  // One has hypocenter coords and the other only has pref tokens
  if (ga.lat !== null && ga.lon !== null && gb.prefs.size > 0) {
    const minPrefKm = Math.min(
      ...[...gb.prefs].map((p) =>
        PREF_CENTROIDS[p] ? distKm({ lat: ga.lat!, lng: ga.lon! }, PREF_CENTROIDS[p]) : Infinity
      )
    );
    return minPrefKm <= 260;
  }
  if (gb.lat !== null && gb.lon !== null && ga.prefs.size > 0) {
    const minPrefKm = Math.min(
      ...[...ga.prefs].map((p) =>
        PREF_CENTROIDS[p] ? distKm({ lat: gb.lat!, lng: gb.lon! }, PREF_CENTROIDS[p]) : Infinity
      )
    );
    return minPrefKm <= 260;
  }

  // NO geographic information at all on one or both -> NEVER guess!
  return false;
}

const JMA_SCALE_STEP_ORDER = [10, 20, 30, 40, 45, 50, 55, 60, 70] as const;

export function scaleStepIndex(raw: unknown): number {
  const s = nVal(raw);
  if (s === null || s < 10 || s > 70) return -1;
  if (s === 46) return 4; // 5弱以上と推定
  const exact = (JMA_SCALE_STEP_ORDER as readonly number[]).indexOf(s);
  if (exact >= 0) return exact;
  let bestIdx = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < JMA_SCALE_STEP_ORDER.length; i++) {
    const diff = Math.abs(JMA_SCALE_STEP_ORDER[i] - s);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function isWithinOneScaleStep(rawA: unknown, rawB: unknown): boolean {
  const idxA = scaleStepIndex(rawA);
  const idxB = scaleStepIndex(rawB);
  if (idxA < 0 || idxB < 0) return true;
  return Math.abs(idxA - idxB) <= 1;
}

/**
 * Strict Earthquake Identity Resolution:
 * 1. Differing explicit eventIds are ALWAYS treated as distinct earthquakes.
 * 2. Matching explicit eventIds are ALWAYS treated as the same earthquake.
 * 3. When explicit eventId is absent on at least one report:
 *    - Same-source & same-issueType confirmed reports stay strictly separated beyond 12s/15s.
 *    - Cross-source (P2P vs JMA vs DMDATA vs HYBRID) or cross-type (ScalePrompt / Destination / DetailScale)
 *      confirmed reports within ±120s consolidate when hypocenter matches (or <=30km),
 *      |magDiff| <= 0.5, and |maxScale step diff| <= 1.
 */
export function resolveSameEarthquake(
  a: QuakeEvent | null | undefined,
  b: QuakeEvent | null | undefined
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;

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
  if (a.id && b.id && a.id === b.id && cleanExplicitEventId(a.id)) {
    return true;
  }

  const aOrigin = extractOriginMs(a);
  const bOrigin = extractOriginMs(b);
  if (!Number.isFinite(aOrigin) || !Number.isFinite(bOrigin)) {
    return false;
  }
  const originDiff = Math.abs(aOrigin - bOrigin);

  const aIsEew = a.issue?.type === "EEW" || a.code === 556;
  const bIsEew = b.issue?.type === "EEW" || b.code === 556;
  const involvesEew = aIsEew || bIsEew;

  // Cancel-only EEW packet without hypocenter/areas matches an EEW at identical origin window
  if (aIsEew && bIsEew && (a.cancelled || b.cancelled)) {
    const cancelEv = a.cancelled ? a : b;
    const otherEv = a.cancelled ? b : a;
    const cancelGeo = extractEventGeoSignals(cancelEv);
    if (
      cancelGeo.lat === null &&
      !cancelGeo.hypoKnown &&
      cancelGeo.prefs.size === 0 &&
      cancelGeo.areas.size === 0
    ) {
      const cId = extractExplicitEventId(cancelEv);
      const oId = extractExplicitEventId(otherEv);
      if (cId && oId) return cId === oId;
      return originDiff <= 15_000;
    }
  }

  const typeA = String(a.issue?.type || "");
  const typeB = String(b.issue?.type || "");
  const isCrossTypeConfirmed = !involvesEew && Boolean(typeA && typeB && typeA !== typeB);
  const isCrossSourceConfirmed = !involvesEew && Boolean(a.source && b.source && a.source !== b.source);
  const allowExtendedConfirmedWindow = isCrossTypeConfirmed || isCrossSourceConfirmed;

  const aHypo = a.earthquake?.hypocenter;
  const bHypo = b.earthquake?.hypocenter;
  const aLat = nVal(aHypo?.latitude);
  const aLon = nVal(aHypo?.longitude);
  const bLat = nVal(bHypo?.latitude);
  const bLon = nVal(bHypo?.longitude);
  const bothHaveCoords =
    aLat !== null &&
    aLon !== null &&
    bLat !== null &&
    bLon !== null &&
    Math.abs(aLat) <= 90 &&
    Math.abs(aLon) <= 180 &&
    Math.abs(bLat) <= 90 &&
    Math.abs(bLon) <= 180;

  if (bothHaveCoords) {
    const maxOriginWindow = involvesEew
      ? 20_000
      : allowExtendedConfirmedWindow
        ? 120_000
        : 12_000;
    if (originDiff > maxOriginWindow) return false;

    const km = distKm({ lat: aLat!, lng: aLon! }, { lat: bLat!, lng: bLon! });
    const aName = normText(aHypo?.name || "");
    const bName = normText(bHypo?.name || "");
    const bothNamed = Boolean(!isGenericHypoName(aName) && !isGenericHypoName(bName));
    const nameAligned = bothNamed && sameRegionName(aName, bName);

    const maxDistKm = involvesEew
      ? nameAligned && originDiff <= 10_000
        ? 70
        : 45
      : allowExtendedConfirmedWindow && originDiff > 12_000
        ? nameAligned
          ? 60
          : 30
        : nameAligned
          ? 50
          : 35;
    if (km > maxDistKm) return false;

    // Depth consistency guard (separates nearby shallow vs deep earthquakes)
    const aDepth = nVal(aHypo?.depth);
    const bDepth = nVal(bHypo?.depth);
    if (aDepth !== null && bDepth !== null && aDepth >= 0 && bDepth >= 0) {
      const maxDepthDiff = involvesEew
        ? 45
        : allowExtendedConfirmedWindow && originDiff > 12_000
          ? 35
          : 30;
      if (Math.abs(aDepth - bDepth) > maxDepthDiff) return false;
    }

    // Magnitude consistency guard when both are non-assumption confirmed reports
    const aMag = nVal(aHypo?.magnitude);
    const bMag = nVal(bHypo?.magnitude);
    if (
      !involvesEew &&
      !a.isAssumption &&
      !b.isAssumption &&
      aMag !== null &&
      bMag !== null &&
      aMag > 1.0 &&
      bMag > 1.0
    ) {
      const maxMagDiff = allowExtendedConfirmedWindow ? 0.5 : 1.5;
      if (Math.abs(aMag - bMag) > maxMagDiff) return false;
    }

    // Max scale consistency guard for cross-source / cross-type confirmed deduplication
    if (!involvesEew && allowExtendedConfirmedWindow) {
      if (!isWithinOneScaleStep(a.earthquake?.maxScale, b.earthquake?.maxScale)) {
        return false;
      }
    }

    // Reject if both have distinct known non-overlapping prefecture names even if close
    if (bothNamed && !nameAligned && km > 30) {
      return false;
    }

    return true;
  }

  // At least one side lacks hypocenter coordinates (e.g. ScalePrompt before Destination)
  const maxPromptWindow = involvesEew
    ? 20_000
    : allowExtendedConfirmedWindow
      ? 120_000
      : 15_000;
  if (originDiff > maxPromptWindow) return false;

  if (!involvesEew && allowExtendedConfirmedWindow) {
    if (!isWithinOneScaleStep(a.earthquake?.maxScale, b.earthquake?.maxScale)) {
      return false;
    }
    const aMag = nVal(aHypo?.magnitude);
    const bMag = nVal(bHypo?.magnitude);
    if (
      !a.isAssumption &&
      !b.isAssumption &&
      aMag !== null &&
      bMag !== null &&
      aMag > 1.0 &&
      bMag > 1.0 &&
      Math.abs(aMag - bMag) > 0.5
    ) {
      return false;
    }
  }

  return hasGeoCorroboration(a, b);
}

/**
 * Permissive-yet-bounded matcher exclusively for triggering immediate 0s live EEW -> Confirmed switch.
 * Handles :00-truncated P2P ScalePrompt origin times (up to ±120s) and preliminary offshore EEW
 * hypocenter offsets (up to 150-180km) relative to JMA confirmed reports.
 */
export function matchesLiveEewForConfirmedTransition(
  eew: QuakeEvent | null | undefined,
  confirmed: QuakeEvent | null | undefined
): boolean {
  if (!eew || !confirmed) return false;
  const evIdA = extractExplicitEventId(eew);
  const evIdB = extractExplicitEventId(confirmed);
  if (evIdA && evIdB) {
    return evIdA === evIdB;
  }
  if (resolveSameEarthquake(eew, confirmed)) {
    return true;
  }

  const eOriginRaw = extractOriginMs(eew);
  const eTimeMs = Number.isFinite(eOriginRaw) ? eOriginRaw : extractAnnouncedMs(eew);
  const cTimeMs = extractOriginMs(confirmed);
  if (!Number.isFinite(eTimeMs) || !Number.isFinite(cTimeMs)) {
    return false;
  }
  const maxOriginDiff = Number.isFinite(eOriginRaw) ? 120_000 : 150_000;
  if (Math.abs(eTimeMs - cTimeMs) > maxOriginDiff) {
    return false;
  }

  const eH = eew.earthquake?.hypocenter;
  const cH = confirmed.earthquake?.hypocenter;
  const eLat = nVal(eH?.latitude);
  const eLon = nVal(eH?.longitude);
  const cLat = nVal(cH?.latitude);
  const cLon = nVal(cH?.longitude);
  const bothCoords =
    eLat !== null &&
    eLon !== null &&
    cLat !== null &&
    cLon !== null &&
    Math.abs(eLat) <= 90 &&
    Math.abs(eLon) <= 180 &&
    Math.abs(cLat) <= 90 &&
    Math.abs(cLon) <= 180;

  if (bothCoords) {
    const eDepth = nVal(eH?.depth);
    const cDepth = nVal(cH?.depth);
    if (!eew.isAssumption && eDepth !== null && cDepth !== null && eDepth >= 0 && cDepth >= 0) {
      if (Math.abs(eDepth - cDepth) > 80) return false;
    }
    const km = distKm({ lat: eLat!, lng: eLon! }, { lat: cLat!, lng: cLon! });
    const eName = normText(eH?.name || "");
    const cName = normText(cH?.name || "");
    const bothNamed = Boolean(!isGenericHypoName(eName) && !isGenericHypoName(cName));
    const nameAligned = bothNamed && sameRegionName(eName, cName);
    if (nameAligned && km <= 180) return true;
    if (km <= 150) return true;
    return km <= 220 && hasGeoCorroboration(eew, confirmed);
  }

  return hasGeoCorroboration(eew, confirmed);
}

export function deriveReportKind(ev: QuakeEvent): EventReportKind {
  const issueType = String(ev.issue?.type || "");
  if (issueType === "EEW" || ev.code === 556) {
    if (ev.cancelled || extractInfoType(ev) === "cancel") return "eew_cancel";
    return ev.isWarn ? "eew_warning" : "eew_forecast";
  }
  if (issueType === "ScalePrompt") return "scale_prompt";
  if (issueType === "Destination") return "destination";
  if (issueType === "ScaleAndDestination") return "scale_and_destination";
  if (issueType === "Foreign") return "foreign";
  return "detail_scale";
}

export function isStrongCanonicalKey(key: unknown): boolean {
  const k = String(key || "").trim();
  if (!k) return false;
  if (k.startsWith("EV_")) return k.length > 3;
  const m = k.match(/^NOID_(\d+)_(.+)$/);
  if (!m) return false;
  const bucket = Number(m[1]);
  const coordPart = m[2].trim();
  if (!Number.isFinite(bucket) || bucket <= 0) return false;
  if (!coordPart || coordPart === "unknown" || isGenericHypoName(coordPart)) return false;
  return true;
}

export function canonicalEventKey(ev: QuakeEvent): string {
  // A weak stored key (e.g. NOID_0_unknown) must never be trusted or
  // used as a merge basis; recompute from the event itself.
  if (ev.canonicalKey && isStrongCanonicalKey(ev.canonicalKey)) return ev.canonicalKey;
  const evId = extractExplicitEventId(ev);
  if (evId) return `EV_${evId}`;
  const originMs = extractOriginMs(ev);
  if (!Number.isFinite(originMs)) return "";
  const bucketSec = Math.round(originMs / 15000);
  const geo = extractEventGeoSignals(ev);
  const prefPart = [...geo.prefs].sort().slice(0, 2).join("+");
  const areaPart = [...geo.areas].sort().slice(0, 2).join("+");
  const hypoPart = geo.hypoKnown ? geo.hypoName : "";
  const coordPart =
    geo.lat !== null && geo.lon !== null
      ? `${geo.lat.toFixed(1)},${geo.lon.toFixed(1)}`
      : prefPart || areaPart || hypoPart;
  // Time alone or geography alone is not an identity.
  if (!coordPart) return "";
  return `NOID_${bucketSec}_${coordPart}`;
}

export function buildPacketKey(ev: QuakeEvent, meta?: { source?: QuakeSource; serialNum?: number; announcedAtMs?: number }): string {
  const src = meta?.source || ev.source || "P2P";
  const evId = extractExplicitEventId(ev) || canonicalEventKey(ev);
  const kind = deriveReportKind(ev);
  const infoType = extractInfoType(ev);
  const serial = meta?.serialNum ?? extractSerialNum(ev);
  const announced = meta?.announcedAtMs ?? extractAnnouncedMs(ev);
  const annStr = Number.isFinite(announced) ? String(announced) : String(ev.issue?.time || ev.time || "");
  const maxScale = ev.issue?.type === "EEW" ? eewScaleMax(ev) : (nVal(ev.earthquake?.maxScale) ?? -1);
  const ptsLen = Array.isArray(ev.points) ? ev.points.length : 0;
  const areasLen = Array.isArray(ev.areas) ? ev.areas.length : 0;
  const hypoName = normText(ev.earthquake?.hypocenter?.name || "");
  const mag = nVal(ev.earthquake?.hypocenter?.magnitude) ?? "";
  return `${src}|${evId}|${kind}|${infoType}|s${serial}|t${annStr}|ms${maxScale}|p${ptsLen}|a${areasLen}|${hypoName}|m${mag}`;
}

export function isTestOrTrainingTelegram(raw: Record<string, any> | null | undefined): boolean {
  if (!raw || typeof raw !== "object") return false;
  if (raw.test === true || raw.isTraining === true || raw.isTest === true) return true;
  const issueType = String(raw.issue?.type || "");
  const infoType = String(raw.issue?.infoType || raw.InfoType || "");
  const title = String(raw.Title || raw.issue?.title || "");
  const controlStatus = String(raw.Control?.Status || raw.control?.status || raw.status || "");
  const condition = String(raw.earthquake?.condition || "");
  return (
    /訓練|試験/.test(issueType) ||
    /訓練|試験|テスト/.test(infoType) ||
    /訓練|試験|テスト/.test(title) ||
    /訓練|試験|テスト/.test(controlStatus) ||
    /訓練|試験/.test(condition)
  );
}

export function normalizeP2pEvent(raw: Record<string, any>, receivedAtMs = Date.now()): QuakeEvent {
  const code = Number(raw.code);
  const isEew = code === 556 || raw.issue?.type === "EEW";
  const rawIssue = raw.issue && typeof raw.issue === "object" ? raw.issue : {};
  const rawEq = raw.earthquake && typeof raw.earthquake === "object" ? raw.earthquake : {};
  const rawHypo = rawEq.hypocenter && typeof rawEq.hypocenter === "object" ? rawEq.hypocenter : {};

  const eventId = cleanExplicitEventId(rawIssue.eventId) || cleanExplicitEventId(raw.eventId);
  const serialRaw = rawIssue.serial ?? rawIssue.report ?? raw.serial;
  const serial = serialRaw !== undefined && serialRaw !== null && String(serialRaw).trim() !== "" ? String(serialRaw).trim() : undefined;

  const infoStr = String(rawIssue.infoType || "");
  const corr = rawIssue.correct;
  const isCorrection =
    corr === true ||
    (typeof corr === "string" && corr !== "" && corr !== "None" && corr !== "false") ||
    infoStr.includes("訂正");
  const isCancel = Boolean(raw.cancelled || rawIssue.type === "Cancel" || infoStr.includes("取消"));
  const infoType: EventInfoType = isCancel ? "cancel" : isCorrection ? "correction" : "normal";

  const originTime = String(rawEq.originTime || rawEq.time || "");
  const announcedTime = String(rawIssue.time || raw.time || originTime || formatJstTimestamp(receivedAtMs));

  const lat = nVal(rawHypo.latitude);
  const lon = nVal(rawHypo.longitude);
  const depth = nVal(rawHypo.depth);
  const rawMag = nVal(rawHypo.magnitude);
  const mag = rawMag !== null && rawMag >= 0 ? rawMag : null;
  const maxScale = isEew ? concreteScaleNum(rawEq.maxScale) : (scaleNum(rawEq.maxScale) ?? nVal(rawEq.maxScale));

  const issueTypeRaw = String(rawIssue.type || "");
  const areas = Array.isArray(raw.areas)
    ? raw.areas.map((a: any) => {
        const name = String(a?.name || a?.area || a?.region || "");
        const areaCode = validateJmaAreaCodeName(a?.areaCode || a?.code, name, a?.pref) || undefined;
        return { ...a, code: areaCode, areaCode, name: name || a?.name };
      })
    : undefined;
  const points = Array.isArray(raw.points)
    ? raw.points.map((pt: any) => {
        const isArea = issueTypeRaw === "ScalePrompt" ? true : issueTypeRaw === "DetailScale" ? false : Boolean(pt?.isArea);
        const name = String(pt?.area || pt?.addr || pt?.name || pt?.region || "");
        const areaCode = validateJmaAreaCodeName(pt?.areaCode || (isArea ? pt?.code : undefined), isArea ? name : pt?.area, pt?.pref)
          || (!isArea ? resolveJmaAreaCodeForMunicipality(pt?.cityCode) || resolveJmaAreaCodeForMunicipality(pt?.city) || undefined : undefined);
        return {
          ...pt,
          isArea,
          areaCode,
          pointKind: isArea ? "area" : pt?.cityCode ? "city" : "station",
          ...(isArea ? { stationCode: undefined, cityCode: undefined } : {}),
        };
      })
    : undefined;
  const computedMax = isEew
    ? Math.max(
        maxScale ?? -1,
        ...((areas || []).map(
          (a: any) =>
            concreteScaleNum(
              a.scaleTo === 99 || a.scaleTo === "over" || a.scaleTo === "程度以上"
                ? a.scaleFrom
                : a.scaleTo ?? a.scaleFrom ?? a.maxScale ?? a.scale
            ) ?? -1
        ))
      )
    : maxScale;

  const isAssumption = isEew
    ? Boolean(
        raw.isAssumption ||
          String(rawEq.condition || "").includes("仮定") ||
          (mag !== null && mag <= 1.0 && computedMax !== null && computedMax >= 30)
      )
    : false;

  const rawTitleOrType = String(raw.Title || rawIssue.title || rawIssue.name || rawIssue.type || "");
  const accInfo = isEew
    ? detectEewAccuracyInfo({
        ...raw,
        isAssumption,
      })
    : null;
  const detectedStations = accInfo ? accInfo.detectedStations : null;
  const hasAreaWarnKind = Array.isArray(areas) && areas.some((a: any) => a?.kindCode === "10" || a?.kindCode === "11");
  const eewClass = isEew
    ? classifyEewAnnouncementCore({
        isCancelled: isCancel,
        detectedStations,
        hasWarnFlag: Boolean(raw.isWarn === true || rawTitleOrType.includes("警報") || hasAreaWarnKind),
        explicitIsWarn: raw.isWarn !== undefined ? Boolean(raw.isWarn) : null,
        explicitForecastTitle: rawTitleOrType.includes("予報"),
        maxScale: computedMax !== null && computedMax >= 0 ? computedMax : null,
        magnitude: mag,
        depth,
      })
    : null;
  const inferredWarn = isEew ? eewClass!.isWarn : undefined;
  const isTest = isTestOrTrainingTelegram(raw);

  const normalized: QuakeEvent = {
    ...(raw as QuakeEvent),
    id: String(raw.id || `P2P_${eventId || originTime || announcedTime}_${rawIssue.type || code || "551"}`),
    code: Number.isFinite(code) ? code : isEew ? 556 : 551,
    source: "P2P",
    receivedVia: String(raw.receivedVia || "P2P"),
    firstReceivedAt: Number(raw.firstReceivedAt) || receivedAtMs,
    eventId: eventId || undefined,
    serial,
    infoType,
    time: String(raw.time || announcedTime),
    test: isTest || undefined,
    cancelled: isCancel,
    isWarn: inferredWarn,
    isFinal: isEew ? Boolean(raw.isFinal || rawIssue.isFinal) : undefined,
    isAssumption,
    ...(isEew
      ? {
          isOnePoint: !isCancel && Boolean(accInfo?.isOnePoint),
          accuracyEpicenterRank: accInfo?.epicenterRank ?? null,
          detectedStations: eewClass!.detectedStations,
          eewAnnouncementType: eewClass!.kind,
        }
      : {}),
    issue: {
      ...rawIssue,
      type: isEew ? "EEW" : String(rawIssue.type || "DetailScale"),
      time: announcedTime,
      serial,
      eventId: eventId || undefined,
      isFinal: isEew ? Boolean(raw.isFinal || rawIssue.isFinal) : rawIssue.isFinal,
      correct: rawIssue.correct,
      infoType: rawIssue.infoType || (isCancel ? "取消" : isCorrection ? "訂正" : "通常"),
      source: rawIssue.source || "P2P",
    },
    earthquake: (() => {
      const explicitCancel = hasExplicitTsunamiCancellation(
        rawEq.tsunamiNotice,
        rawEq.tsunamiCancelled
      );
      const tsunamiPair = resolveNormalizedTsunamiPair(rawEq.domesticTsunami, rawEq.tsunamiNotice);
      return {
        ...rawEq,
        time: String(rawEq.time || originTime || ""),
        originTime: String(rawEq.originTime || rawEq.time || ""),
        maxScale: computedMax ?? rawEq.maxScale ?? -1,
        ...(tsunamiPair.domesticTsunami !== undefined
          ? { domesticTsunami: tsunamiPair.domesticTsunami }
          : {}),
        ...(tsunamiPair.tsunamiNotice !== undefined
          ? { tsunamiNotice: tsunamiPair.tsunamiNotice }
          : rawEq.tsunamiNotice !== undefined
            ? { tsunamiNotice: undefined }
            : {}),
        ...(explicitCancel && tsunamiPair.rank === 2 ? { tsunamiCancelled: true } : {}),
        hypocenter: {
        ...rawHypo,
        name: rawHypo.name,
        latitude: lat !== null && Math.abs(lat) <= 90 ? lat : null,
        longitude: lon !== null && Math.abs(lon) <= 180 ? lon : null,
        depth: depth !== null && depth >= 0 ? depth : null,
        magnitude: mag,
      },
      };
    })(),
    points,
    areas,
  };

  return normalized;
}

export function normalizeJmaEvent(raw: Record<string, any>, receivedAtMs = Date.now()): QuakeEvent {
  const rawIssue = raw.issue && typeof raw.issue === "object" ? raw.issue : {};
  const rawEq = raw.earthquake && typeof raw.earthquake === "object" ? raw.earthquake : {};
  const eventId = cleanExplicitEventId(rawIssue.eventId) || cleanExplicitEventId(raw.eventId);
  const serial =
    rawIssue.serial !== undefined
      ? String(rawIssue.serial)
      : raw.serial !== undefined
        ? String(raw.serial)
        : undefined;
  const infoStr = String(rawIssue.infoType || "");
  const isCancel = Boolean(raw.cancelled || infoStr.includes("取消"));
  const isCorrection = Boolean(
    raw.infoType === "correction" ||
      rawIssue.correct === true ||
      infoStr.includes("訂正")
  );
  const infoType: EventInfoType = isCancel ? "cancel" : isCorrection ? "correction" : "normal";

  const isTest = isTestOrTrainingTelegram(raw);

  return {
    ...(raw as QuakeEvent),
    id: String(raw.id || `JMA_${eventId || raw.time || receivedAtMs}_${rawIssue.type || "DetailScale"}`),
    code: 551,
    source: "JMA",
    receivedVia: String(raw.receivedVia || "気象庁公式"),
    firstReceivedAt: Number(raw.firstReceivedAt) || receivedAtMs,
    eventId: eventId || undefined,
    serial,
    infoType,
    test: isTest || undefined,
    cancelled: isCancel,
    issue: {
      ...rawIssue,
      type: String(rawIssue.type || "DetailScale"),
      time: String(rawIssue.time || raw.time || ""),
      eventId: eventId || undefined,
      serial,
      correct: isCorrection || rawIssue.correct,
      infoType: rawIssue.infoType || (isCancel ? "取消" : isCorrection ? "訂正" : "通常"),
      source: rawIssue.source || "気象庁公式",
    },
    earthquake: (() => {
      const explicitCancel = hasExplicitTsunamiCancellation(
        rawEq.tsunamiNotice,
        rawEq.tsunamiCancelled
      );
      const tsunamiPair = resolveNormalizedTsunamiPair(rawEq.domesticTsunami, rawEq.tsunamiNotice);
      return {
        ...rawEq,
        originTime: String(rawEq.originTime || rawEq.time || ""),
        time: String(rawEq.time || rawEq.originTime || ""),
        ...(tsunamiPair.domesticTsunami !== undefined
          ? { domesticTsunami: tsunamiPair.domesticTsunami }
          : {}),
        ...(tsunamiPair.tsunamiNotice !== undefined
          ? { tsunamiNotice: tsunamiPair.tsunamiNotice }
          : rawEq.tsunamiNotice !== undefined
            ? { tsunamiNotice: undefined }
            : {}),
        ...(explicitCancel && tsunamiPair.rank === 2 ? { tsunamiCancelled: true } : {}),
      };
    })(),
  };
}

export function normalizeIncomingEvent(
  raw: QuakeEvent | Record<string, any>,
  sourceHint?: QuakeSource,
  receivedAtMs = Date.now()
): { event: QuakeEvent; metadata: NormalizedQuakeMetadata } {
  const src: QuakeSource = sourceHint || (raw.source as QuakeSource) || (raw.code === 556 ? "P2P" : "P2P");
  let ev: QuakeEvent;
  if (src === "JMA") {
    ev = normalizeJmaEvent(raw as Record<string, any>, receivedAtMs);
  } else if (src === "P2P") {
    ev = normalizeP2pEvent(raw as Record<string, any>, receivedAtMs);
  } else {
    const rawObj = raw as QuakeEvent;
    const isEew = rawObj.issue?.type === "EEW" || rawObj.code === 556;
    const acc = isEew ? detectEewAccuracyInfo(rawObj as Record<string, any>) : null;
    ev = {
      ...rawObj,
      source: src,
      firstReceivedAt: rawObj.firstReceivedAt || receivedAtMs,
      infoType: extractInfoType(rawObj),
      ...(rawObj.earthquake
        ? (() => {
            const explicitCancel = hasExplicitTsunamiCancellation(
              rawObj.earthquake.tsunamiNotice,
              rawObj.earthquake.tsunamiCancelled
            );
            const tsunamiPair = resolveNormalizedTsunamiPair(
              rawObj.earthquake.domesticTsunami,
              rawObj.earthquake.tsunamiNotice
            );
            return {
              earthquake: {
                ...rawObj.earthquake,
                ...(tsunamiPair.domesticTsunami !== undefined
                  ? { domesticTsunami: tsunamiPair.domesticTsunami }
                  : {}),
                ...(tsunamiPair.tsunamiNotice !== undefined
                  ? { tsunamiNotice: tsunamiPair.tsunamiNotice }
                  : rawObj.earthquake.tsunamiNotice !== undefined
                    ? { tsunamiNotice: undefined }
                    : {}),
                ...(explicitCancel && tsunamiPair.rank === 2 ? { tsunamiCancelled: true } : {}),
              },
            };
          })()
        : {}),
      ...(isEew && acc
        ? {
            isOnePoint: !rawObj.cancelled && (rawObj.isOnePoint !== undefined ? rawObj.isOnePoint : acc.isOnePoint),
            accuracyEpicenterRank: rawObj.accuracyEpicenterRank ?? acc.epicenterRank,
            detectedStations: rawObj.detectedStations ?? acc.detectedStations,
          }
        : {}),
    };
  }

  const rawEventId = extractExplicitEventId(ev);
  const originAtMs = extractOriginMs(ev);
  const announcedAtMs = extractAnnouncedMs(ev);
  const serialNum = extractSerialNum(ev);
  const reportKind = deriveReportKind(ev);
  const infoType = extractInfoType(ev);
  const isPredicted = reportKind.startsWith("eew_");
  const isAssumption = Boolean(ev.isAssumption);
  const canonicalKey = canonicalEventKey(ev);
  ev.canonicalKey = canonicalKey;

  const packetKey = buildPacketKey(ev, { source: src, serialNum, announcedAtMs });
  return {
    event: ev,
    metadata: {
      canonicalKey,
      rawEventId,
      source: src,
      infoType,
      reportKind,
      serialNum,
      originAtMs,
      announcedAtMs,
      receivedAtMs,
      isPredicted,
      isAssumption,
      packetKey,
    },
  };
}

const VALID_LIFECYCLE_TRANSITIONS: Record<EventLifecycleState, ReadonlySet<EventLifecycleState>> = {
  eew_received: new Set([
    "eew_received",
    "eew_updating",
    "eew_cancelled",
    "awaiting_post_quake",
    "intensity_received",
    "confirmed_received",
    "completed",
  ]),
  eew_updating: new Set([
    "eew_updating",
    "eew_cancelled",
    "awaiting_post_quake",
    "intensity_received",
    "confirmed_received",
    "completed",
  ]),
  eew_cancelled: new Set([
    "eew_cancelled",
    // A confirmed report issued independently by JMA can still be recorded if an earthquake actually happened,
    // but an EEW packet CANNOT un-cancel back to eew_received/eew_updating.
    "intensity_received",
    "confirmed_received",
    "completed",
  ]),
  awaiting_post_quake: new Set([
    "eew_updating",
    "eew_cancelled",
    "awaiting_post_quake",
    "intensity_received",
    "confirmed_received",
    "completed",
  ]),
  intensity_received: new Set([
    "intensity_received",
    "confirmed_received",
    "completed",
  ]),
  confirmed_received: new Set([
    "confirmed_received",
    "completed",
  ]),
  completed: new Set([
    "confirmed_received",
    "completed",
  ]),
};

export function isValidLifecycleTransition(from: EventLifecycleState, to: EventLifecycleState): boolean {
  return VALID_LIFECYCLE_TRANSITIONS[from]?.has(to) ?? false;
}

export function detectFieldConflicts(opts: {
  existingHypo?: QuakeHypocenter | null;
  existingMaxScale?: number | null;
  existingTsunami?: string;
  existingSource: string;
  incomingHypo?: QuakeHypocenter | null;
  incomingMaxScale?: number | null;
  incomingTsunami?: string;
  incomingSource: string;
  resolutionForIncoming: "kept_existing" | "accepted_incoming" | "merged";
  recordedAt: number;
}): FieldConflict[] {
  const conflicts: FieldConflict[] = [];
  const {
    existingHypo,
    existingMaxScale,
    existingTsunami,
    existingSource,
    incomingHypo,
    incomingMaxScale,
    incomingTsunami,
    incomingSource,
    resolutionForIncoming,
    recordedAt,
  } = opts;

  if (existingSource === incomingSource) return conflicts;

  const exName = normText(existingHypo?.name || "");
  const inName = normText(incomingHypo?.name || "");
  if (
    exName &&
    inName &&
    !isGenericHypoName(exName) &&
    !isGenericHypoName(inName) &&
    !sameRegionName(exName, inName)
  ) {
    conflicts.push({
      field: "hypocenter",
      existingSource,
      existingValue: existingHypo?.name || "",
      incomingSource,
      incomingValue: incomingHypo?.name || "",
      resolution: resolutionForIncoming,
      recordedAt,
    });
  }

  const exDep = nVal(existingHypo?.depth);
  const inDep = nVal(incomingHypo?.depth);
  if (exDep !== null && inDep !== null && exDep >= 0 && inDep >= 0 && Math.abs(exDep - inDep) >= 15) {
    conflicts.push({
      field: "depth",
      existingSource,
      existingValue: exDep,
      incomingSource,
      incomingValue: inDep,
      resolution: resolutionForIncoming,
      recordedAt,
    });
  }

  const exMag = nVal(existingHypo?.magnitude);
  const inMag = nVal(incomingHypo?.magnitude);
  if (
    exMag !== null &&
    inMag !== null &&
    exMag > 1.0 &&
    inMag > 1.0 &&
    Math.abs(exMag - inMag) >= 0.3
  ) {
    conflicts.push({
      field: "magnitude",
      existingSource,
      existingValue: Number(exMag.toFixed(1)),
      incomingSource,
      incomingValue: Number(inMag.toFixed(1)),
      resolution: resolutionForIncoming,
      recordedAt,
    });
  }

  const exScale = nVal(existingMaxScale);
  const inScale = nVal(incomingMaxScale);
  if (exScale !== null && inScale !== null && exScale >= 10 && inScale >= 10 && exScale !== inScale) {
    conflicts.push({
      field: "maxScale",
      existingSource,
      existingValue: exScale,
      incomingSource,
      incomingValue: inScale,
      resolution: resolutionForIncoming,
      recordedAt,
    });
  }

  if (
    existingTsunami &&
    incomingTsunami &&
    existingTsunami !== "Unknown" &&
    incomingTsunami !== "Unknown" &&
    existingTsunami !== incomingTsunami
  ) {
    conflicts.push({
      field: "tsunami",
      existingSource,
      existingValue: existingTsunami,
      incomingSource,
      incomingValue: incomingTsunami,
      resolution: resolutionForIncoming,
      recordedAt,
    });
  }

  return conflicts;
}

export function mergeConflicts(existing: FieldConflict[] | undefined, added: FieldConflict[]): FieldConflict[] {
  if (!added.length) return existing ? [...existing] : [];
  const next = existing ? [...existing] : [];
  for (const c of added) {
    const dup = next.some(
      (x) =>
        x.field === c.field &&
        x.existingSource === c.existingSource &&
        x.incomingSource === c.incomingSource &&
        x.incomingValue === c.incomingValue
    );
    if (!dup) next.push(c);
  }
  return next.slice(-20);
}

export interface QuakeEventStore {
  records: Map<string, QuakeEventRecord>;
  eventsByKey: Map<string, QuakeEvent>;
  order: string[];
}

export function createEventStore(): QuakeEventStore {
  return {
    records: new Map(),
    eventsByKey: new Map(),
    order: [],
  };
}

function findMatchingStoreKey(store: QuakeEventStore, ev: QuakeEvent): string | null {
  const direct = canonicalEventKey(ev);
  if (direct && isStrongCanonicalKey(direct) && store.records.has(direct)) return direct;

  const evId = extractExplicitEventId(ev);
  if (evId) {
    for (const [key, rec] of store.records.entries()) {
      if (rec.eventId === evId) return key;
    }
  }

  for (const key of store.order) {
    const existingEv = store.eventsByKey.get(key);
    if (existingEv && resolveSameEarthquake(existingEv, ev)) {
      return key;
    }
  }
  return null;
}

export interface StoreIngestResult {
  record: QuakeEventRecord;
  normalized: QuakeEvent;
  metadata: NormalizedQuakeMetadata;
  status: "accepted" | "merged" | "duplicate" | "ignored_stale" | "cancelled";
  previousState: EventLifecycleState | null;
  conflictsAdded: FieldConflict[];
}

function confirmedRank(issueType?: string): number {
  if (issueType === "DetailScale") return 4;
  if (issueType === "ScaleAndDestination") return 3;
  if (issueType === "Destination" || issueType === "Foreign") return 2;
  if (issueType === "ScalePrompt") return 1;
  return 0;
}

let weakStoreKeySeq = 0;

export function ingestIntoEventStore(
  store: QuakeEventStore,
  raw: QuakeEvent | Record<string, any>,
  sourceHint?: QuakeSource,
  receivedAtMs = Date.now()
): StoreIngestResult {
  const { event, metadata } = normalizeIncomingEvent(raw, sourceHint, receivedAtMs);
  const matchedKey = findMatchingStoreKey(store, event);
  // Weak/no identity: give this record a unique non-mergeable key so
  // unrelated identity-less events never share one store record.
  const key =
    matchedKey ||
    (isStrongCanonicalKey(metadata.canonicalKey)
      ? metadata.canonicalKey
      : `WEAK_${receivedAtMs}_${++weakStoreKeySeq}`);
  event.canonicalKey = key;
  metadata.canonicalKey = key;

  const existing = store.records.get(key);
  if (!existing) {
    const isCancel = metadata.reportKind === "eew_cancel";
    const initialState: EventLifecycleState = metadata.isPredicted
      ? isCancel
        ? "eew_cancelled"
        : event.isFinal
          ? "awaiting_post_quake"
          : "eew_received"
      : metadata.reportKind === "detail_scale" || metadata.reportKind === "scale_and_destination"
        ? "confirmed_received"
        : "intensity_received";

    const h = event.earthquake?.hypocenter || null;
    const rec: QuakeEventRecord = {
      canonicalKey: key,
      eventId: metadata.rawEventId,
      lifecycleState: initialState,
      originTime: String(event.earthquake?.originTime || event.earthquake?.time || event.time || ""),
      originAtMs: metadata.originAtMs,
      hypocenterName: h?.name || (isCancel ? "EEW取消" : "震源調査中"),
      hypocenterSourceKind: metadata.isPredicted
        ? metadata.isAssumption
          ? "assumption"
          : "estimated"
        : h?.name && !isGenericHypoName(h.name)
          ? "confirmed"
          : "unknown",
      predicted: metadata.isPredicted
        ? {
            latestSerialNum: metadata.serialNum,
            latestAnnouncedAtMs: metadata.announcedAtMs,
            isWarn: Boolean(event.isWarn),
            isFinal: Boolean(event.isFinal),
            cancelled: isCancel,
            isAssumption: metadata.isAssumption,
            maxScale: eewScaleMax(event),
            hypocenter: h,
            areas: event.areas,
            updatedAtMs: receivedAtMs,
          }
        : null,
      confirmed: !metadata.isPredicted
        ? {
            highestType: String(event.issue?.type || "DetailScale"),
            latestAnnouncedAtMs: metadata.announcedAtMs,
            latestSerialNum: metadata.serialNum,
            maxScale: nVal(event.earthquake?.maxScale),
            hypocenter: h,
            domesticTsunami: event.earthquake?.domesticTsunami,
            tsunamiNotice: event.earthquake?.tsunamiNotice,
            pointsCount: Array.isArray(event.points) ? event.points.length : 0,
            updatedAtMs: receivedAtMs,
          }
        : null,
      sourcesSeen: [metadata.source],
      conflicts: [],
      seenPacketKeys: [metadata.packetKey],
      latestUpdateAtMs: receivedAtMs,
      completedAtMs: undefined,
    };

    event.lifecycleState = initialState;
    store.records.set(key, rec);
    store.eventsByKey.set(key, event);
    store.order.unshift(key);
    if (store.order.length > 200) {
      const dropped = store.order.pop();
      if (dropped) {
        store.records.delete(dropped);
        store.eventsByKey.delete(dropped);
      }
    }

    return {
      record: rec,
      normalized: event,
      metadata,
      status: isCancel ? "cancelled" : "accepted",
      previousState: null,
      conflictsAdded: [],
    };
  }

  // Exact packet duplicate guard
  if (existing.seenPacketKeys.includes(metadata.packetKey)) {
    event.lifecycleState = existing.lifecycleState;
    return {
      record: existing,
      normalized: event,
      metadata,
      status: "duplicate",
      previousState: existing.lifecycleState,
      conflictsAdded: [],
    };
  }
  existing.seenPacketKeys = [...existing.seenPacketKeys.slice(-80), metadata.packetKey];
  if (!existing.eventId && metadata.rawEventId) existing.eventId = metadata.rawEventId;
  if (!existing.sourcesSeen.includes(metadata.source)) {
    existing.sourcesSeen.push(metadata.source);
  }

  const prevState = existing.lifecycleState;

  if (metadata.isPredicted) {
    // Do NOT allow EEW packets to regress already confirmed/cancelled states
    if (
      prevState === "eew_cancelled" ||
      prevState === "intensity_received" ||
      prevState === "confirmed_received" ||
      prevState === "completed"
    ) {
      if (metadata.reportKind === "eew_cancel" && existing.predicted && !existing.predicted.cancelled) {
        existing.predicted.cancelled = true;
      }
      event.lifecycleState = prevState;
      return {
        record: existing,
        normalized: event,
        metadata,
        status: "ignored_stale",
        previousState: prevState,
        conflictsAdded: [],
      };
    }

    if (metadata.reportKind === "eew_cancel") {
      existing.lifecycleState = "eew_cancelled";
      if (existing.predicted) {
        existing.predicted.cancelled = true;
        existing.predicted.updatedAtMs = receivedAtMs;
      }
      existing.latestUpdateAtMs = receivedAtMs;
      event.lifecycleState = "eew_cancelled";
      return {
        record: existing,
        normalized: event,
        metadata,
        status: "cancelled",
        previousState: prevState,
        conflictsAdded: [],
      };
    }

    const pred = existing.predicted;
    if (pred) {
      // Stale serial check
      if (pred.latestSerialNum > 0 && metadata.serialNum > 0 && metadata.serialNum < pred.latestSerialNum) {
        event.lifecycleState = prevState;
        return {
          record: existing,
          normalized: event,
          metadata,
          status: "ignored_stale",
          previousState: prevState,
          conflictsAdded: [],
        };
      }
      // Same serial stale timestamp check
      if (
        metadata.serialNum === pred.latestSerialNum &&
        Number.isFinite(metadata.announcedAtMs) &&
        Number.isFinite(pred.latestAnnouncedAtMs) &&
        metadata.announcedAtMs < pred.latestAnnouncedAtMs &&
        metadata.infoType !== "correction"
      ) {
        event.lifecycleState = prevState;
        return {
          record: existing,
          normalized: event,
          metadata,
          status: "ignored_stale",
          previousState: prevState,
          conflictsAdded: [],
        };
      }

      const incomingWins =
        metadata.serialNum > pred.latestSerialNum ||
        metadata.infoType === "correction" ||
        (metadata.serialNum === pred.latestSerialNum &&
          Number.isFinite(metadata.announcedAtMs) &&
          Number.isFinite(pred.latestAnnouncedAtMs) &&
          metadata.announcedAtMs > pred.latestAnnouncedAtMs);

      const conflictsAdded = detectFieldConflicts({
        existingHypo: pred.hypocenter,
        existingMaxScale: pred.maxScale,
        existingSource: existing.sourcesSeen[0] || metadata.source,
        incomingHypo: event.earthquake?.hypocenter,
        incomingMaxScale: eewScaleMax(event),
        incomingSource: metadata.source,
        resolutionForIncoming: incomingWins ? "accepted_incoming" : "merged",
        recordedAt: receivedAtMs,
      });
      existing.conflicts = mergeConflicts(existing.conflicts, conflictsAdded);

      const nextState: EventLifecycleState = event.isFinal
        ? "awaiting_post_quake"
        : metadata.serialNum > pred.latestSerialNum || prevState === "eew_updating"
          ? "eew_updating"
          : "eew_received";

      if (isValidLifecycleTransition(prevState, nextState)) {
        existing.lifecycleState = nextState;
      }

      pred.latestSerialNum = Math.max(pred.latestSerialNum, metadata.serialNum);
      if (Number.isFinite(metadata.announcedAtMs)) {
        pred.latestAnnouncedAtMs = Math.max(pred.latestAnnouncedAtMs || 0, metadata.announcedAtMs);
      }
      pred.isWarn = pred.isWarn || Boolean(event.isWarn);
      pred.isFinal = pred.isFinal || Boolean(event.isFinal);
      pred.maxScale = Math.max(pred.maxScale ?? -1, eewScaleMax(event));
      if (incomingWins || !pred.hypocenter?.name || isGenericHypoName(pred.hypocenter.name)) {
        pred.hypocenter = {
          ...pred.hypocenter,
          ...event.earthquake?.hypocenter,
          latitude: event.earthquake?.hypocenter?.latitude ?? pred.hypocenter?.latitude,
          longitude: event.earthquake?.hypocenter?.longitude ?? pred.hypocenter?.longitude,
        };
      }
      if (event.areas?.length) pred.areas = event.areas;
      pred.updatedAtMs = receivedAtMs;
      existing.latestUpdateAtMs = receivedAtMs;
      if (!existing.confirmed && pred.hypocenter?.name && !isGenericHypoName(pred.hypocenter.name)) {
        existing.hypocenterName = pred.hypocenter.name;
      }
      event.lifecycleState = existing.lifecycleState;
      event.conflicts = existing.conflicts;

      return {
        record: existing,
        normalized: event,
        metadata,
        status: metadata.serialNum === pred.latestSerialNum && !incomingWins ? "merged" : "accepted",
        previousState: prevState,
        conflictsAdded,
      };
    }

    // No predicted snapshot yet (shouldn't happen when non-confirmed, but guard safely)
    const nextState: EventLifecycleState = event.isFinal ? "awaiting_post_quake" : "eew_received";
    existing.lifecycleState = nextState;
    existing.latestUpdateAtMs = receivedAtMs;
    event.lifecycleState = nextState;
    return {
      record: existing,
      normalized: event,
      metadata,
      status: "accepted",
      previousState: prevState,
      conflictsAdded: [],
    };
  }

  // Confirmed packet (ScalePrompt / Destination / DetailScale / Foreign)
  const incType = String(event.issue?.type || "DetailScale");
  const incRank = confirmedRank(incType);
  const conf = existing.confirmed;

  if (conf) {
    const curRank = confirmedRank(conf.highestType);
    const sameType = conf.highestType === incType;

    // Stale lower-serial or older timestamp for same type -> ignore unless correction
    if (
      sameType &&
      metadata.infoType !== "correction" &&
      ((conf.latestSerialNum > 0 && metadata.serialNum > 0 && metadata.serialNum < conf.latestSerialNum) ||
        (Number.isFinite(metadata.announcedAtMs) &&
          Number.isFinite(conf.latestAnnouncedAtMs) &&
          metadata.announcedAtMs < conf.latestAnnouncedAtMs &&
          metadata.source === "P2P" &&
          incType === conf.highestType))
    ) {
      event.lifecycleState = prevState;
      return {
        record: existing,
        normalized: event,
        metadata,
        status: "ignored_stale",
        previousState: prevState,
        conflictsAdded: [],
      };
    }

    const resolution: "kept_existing" | "accepted_incoming" | "merged" =
      metadata.source === "JMA" || incRank > curRank || metadata.infoType === "correction"
        ? "accepted_incoming"
        : "merged";

    const conflictsAdded = detectFieldConflicts({
      existingHypo: conf.hypocenter,
      existingMaxScale: conf.maxScale,
      existingTsunami: conf.domesticTsunami,
      existingSource: existing.sourcesSeen.find((s) => s !== "WOLFX") || existing.sourcesSeen[0] || "P2P",
      incomingHypo: event.earthquake?.hypocenter,
      incomingMaxScale: nVal(event.earthquake?.maxScale),
      incomingTsunami: event.earthquake?.domesticTsunami,
      incomingSource: metadata.source,
      resolutionForIncoming: resolution,
      recordedAt: receivedAtMs,
    });
    existing.conflicts = mergeConflicts(existing.conflicts, conflictsAdded);

    const targetState: EventLifecycleState =
      incType === "DetailScale" || incType === "ScaleAndDestination"
        ? "confirmed_received"
        : prevState === "confirmed_received" || prevState === "completed"
          ? prevState
          : "intensity_received";
    if (isValidLifecycleTransition(prevState, targetState)) {
      existing.lifecycleState = targetState;
    }

    const prevAnnouncedAtMs = conf.latestAnnouncedAtMs;
    const prevSerialNum = conf.latestSerialNum;
    const hasBothTimes =
      Number.isFinite(metadata.announcedAtMs) && Number.isFinite(prevAnnouncedAtMs);
    const isOlderByTime = hasBothTimes && metadata.announcedAtMs < prevAnnouncedAtMs;
    const isOlderBySerial =
      prevSerialNum > 0 && metadata.serialNum > 0 && metadata.serialNum < prevSerialNum;
    const isNewerUpdate =
      (Number.isFinite(metadata.announcedAtMs) &&
        (!Number.isFinite(prevAnnouncedAtMs) || metadata.announcedAtMs > prevAnnouncedAtMs)) ||
      (prevSerialNum > 0 && metadata.serialNum > prevSerialNum && !isOlderByTime);

    if (incRank >= curRank) {
      conf.highestType = incType;
    }
    if (Number.isFinite(metadata.announcedAtMs)) {
      conf.latestAnnouncedAtMs = Math.max(conf.latestAnnouncedAtMs || 0, metadata.announcedAtMs);
    }
    conf.latestSerialNum = Math.max(conf.latestSerialNum, metadata.serialNum);
    const incScale = nVal(event.earthquake?.maxScale);
    if (incScale !== null && incScale >= 0) {
      conf.maxScale = Math.max(conf.maxScale ?? -1, incScale);
    }
    const incH = event.earthquake?.hypocenter;
    if (incH && (!conf.hypocenter || metadata.source === "JMA" || isGenericHypoName(conf.hypocenter.name || "") || !isGenericHypoName(incH.name || ""))) {
      conf.hypocenter = {
        ...conf.hypocenter,
        name: !isGenericHypoName(incH.name || "") ? incH.name : conf.hypocenter?.name,
        latitude: incH.latitude ?? conf.hypocenter?.latitude,
        longitude: incH.longitude ?? conf.hypocenter?.longitude,
        depth: incH.depth ?? conf.hypocenter?.depth,
        magnitude:
          nVal(incH.magnitude) !== null && nVal(incH.magnitude)! > 1.0
            ? incH.magnitude
            : conf.hypocenter?.magnitude,
      };
    }
    const mergedTsunami = mergeTsunamiInfo(conf, event.earthquake, {
      preferIncoming: resolution === "accepted_incoming" && !isOlderByTime && !isOlderBySerial,
      isCorrection: metadata.infoType === "correction",
      allowDowngrade: isNewerUpdate,
      existingTimeMs: prevAnnouncedAtMs,
      incomingTimeMs: metadata.announcedAtMs,
      incomingIsOlder: isOlderByTime || isOlderBySerial,
    });
    conf.domesticTsunami = mergedTsunami.domesticTsunami;
    conf.tsunamiNotice = mergedTsunami.tsunamiNotice;
    conf.tsunamiCancelled = mergedTsunami.tsunamiCancelled;
    conf.pointsCount = Math.max(conf.pointsCount, Array.isArray(event.points) ? event.points.length : 0);
    conf.updatedAtMs = receivedAtMs;

    if (conf.hypocenter?.name && !isGenericHypoName(conf.hypocenter.name)) {
      existing.hypocenterName = conf.hypocenter.name;
      existing.hypocenterSourceKind = "confirmed";
    }
    existing.latestUpdateAtMs = receivedAtMs;
    event.lifecycleState = existing.lifecycleState;
    event.conflicts = existing.conflicts;

    return {
      record: existing,
      normalized: event,
      metadata,
      status: incRank > curRank ? "accepted" : "merged",
      previousState: prevState,
      conflictsAdded,
    };
  }

  // First confirmed report arriving after EEW (predicted -> confirmed transition!)
  const targetState: EventLifecycleState =
    incType === "DetailScale" || incType === "ScaleAndDestination"
      ? "confirmed_received"
      : "intensity_received";
  if (isValidLifecycleTransition(prevState, targetState)) {
    existing.lifecycleState = targetState;
  }

  const h = event.earthquake?.hypocenter || null;
  existing.confirmed = {
    highestType: incType,
    latestAnnouncedAtMs: metadata.announcedAtMs,
    latestSerialNum: metadata.serialNum,
    maxScale: nVal(event.earthquake?.maxScale),
    hypocenter: h,
    domesticTsunami: event.earthquake?.domesticTsunami,
    tsunamiNotice: event.earthquake?.tsunamiNotice,
    ...(event.earthquake?.tsunamiCancelled ? { tsunamiCancelled: true } : {}),
    pointsCount: Array.isArray(event.points) ? event.points.length : 0,
    updatedAtMs: receivedAtMs,
  };
  if (h?.name && !isGenericHypoName(h.name)) {
    existing.hypocenterName = h.name;
    existing.hypocenterSourceKind = "confirmed";
  }
  existing.latestUpdateAtMs = receivedAtMs;
  store.eventsByKey.set(key, event);
  event.lifecycleState = existing.lifecycleState;
  event.conflicts = existing.conflicts;

  return {
    record: existing,
    normalized: event,
    metadata,
    status: "accepted",
    previousState: prevState,
    conflictsAdded: [],
  };
}
