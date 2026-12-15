import crypto from "crypto";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { gunzipSync } from "zlib";
import {
  parseDmdataJsonBody,
  parseDmdataXmlBody,
  type DmdataEnvelope,
} from "./src/utils/dmdataParser.ts";
import {
  GIT_AUTO_UPDATE_INTERVAL_MS,
  createGitAutoUpdater,
  type AppUpdateReadyPayload,
} from "./src/utils/gitAutoUpdater.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
// Bind to loopback by default so the auto-started server is not exposed to
// the LAN. Set HOST=0.0.0.0 explicitly only if LAN access is really needed.
const HOST = process.env.HOST?.trim() || "127.0.0.1";
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// Per-boot session token for state-changing APIs. It is handed to the
// same-origin client as an HttpOnly SameSite=Strict cookie on page/API GETs,
// so the normal UI needs no extra steps and cross-site blind POSTs (which
// cannot read the token and do not carry the cookie) are rejected.
const SESSION_TOKEN = crypto.randomBytes(32).toString("hex");
const SESSION_COOKIE = "quake_session";

function parseCookies(req: express.Request): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function hasValidSession(req: express.Request): boolean {
  const presented =
    parseCookies(req)[SESSION_COOKIE] ||
    (typeof req.headers["x-quake-token"] === "string" ? req.headers["x-quake-token"] : "");
  if (!presented || presented.length !== SESSION_TOKEN.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(SESSION_TOKEN));
  } catch {
    return false;
  }
}

// Host allowlist (DNS-rebinding defense). The server is meant to be
// reached only as localhost/127.0.0.1 on its own port; an attacker domain
// re-resolved to 127.0.0.1 arrives with a foreign Host header and is
// rejected before any route or cookie issuance. Extra hosts can be
// allowed explicitly via ALLOWED_HOSTS (comma-separated host[:port]).
const ALLOWED_HOSTS = new Set<string>([
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
  `[::1]:${PORT}`,
  "localhost",
  "127.0.0.1",
  "[::1]",
  ...(HOST !== "0.0.0.0" && HOST !== "127.0.0.1" ? [`${HOST}:${PORT}`, HOST] : []),
  ...(process.env.ALLOWED_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
]);

function isAllowedHost(req: express.Request): boolean {
  const host = (req.headers.host || "").trim().toLowerCase();
  return host.length > 0 && ALLOWED_HOSTS.has(host);
}

function isSameOriginRequest(req: express.Request): boolean {
  const host = req.headers.host;
  if (!host) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  const secFetchSite = req.headers["sec-fetch-site"];
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  return true;
}

// Simple in-memory rate limiter for state-changing endpoints.
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(key: string, maxPerMinute: number): boolean {
  const now = Date.now();
  const bucket = rateLimitBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    rateLimitBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    if (rateLimitBuckets.size > 1000) {
      for (const [k, v] of rateLimitBuckets) {
        if (now >= v.resetAt) rateLimitBuckets.delete(k);
      }
    }
    return true;
  }
  bucket.count += 1;
  return bucket.count <= maxPerMinute;
}

function requireSession(maxPerMinute: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.headers["x-quake-client"] !== "1" || !isSameOriginRequest(req) || !hasValidSession(req)) {
      res.status(403).json({ ok: false, error: "Forbidden" });
      return;
    }
    const ip = req.socket.remoteAddress || "unknown";
    if (!rateLimit(`${req.path}:${ip}`, maxPerMinute)) {
      res.status(429).json({ ok: false, error: "Too many requests" });
      return;
    }
    next();
  };
}

const MAX_UPSTREAM_JSON_BYTES = 16 * 1024 * 1024;
const MAX_STATION_JSON_BYTES = 32 * 1024 * 1024;
const MAX_DMDATA_BODY_BYTES = 8 * 1024 * 1024;
const MAX_DMDATA_DECODED_BYTES = 16 * 1024 * 1024;
const MAX_SSE_CLIENTS = 16;
const MAX_SSE_CLIENTS_PER_ID = 4;
const MAX_DMDATA_POOLS = 4;
const MAX_DMDATA_CLIENTS_PER_POOL = 8;
const MAX_DMDATA_CLIENTS_TOTAL = 16;

async function readJsonLimited<T>(res: Response, maxBytes: number): Promise<T> {
  const declared = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Upstream response too large (${declared} bytes)`);
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("Upstream response too large");
    return JSON.parse(text) as T;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new Error("Upstream response too large");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

const JMA_LIST_URL = "https://www.jma.go.jp/bosai/quake/data/list.json";
const JMA_DETAIL_BASE = "https://www.jma.go.jp/bosai/quake/data/";
const P2P_HISTORY_URL = "https://api.p2pquake.net/v2/history?codes=551&limit=50";
const P2P_EEW_URL = "https://api.p2pquake.net/v2/history?codes=556&limit=50";
const P2P_TSUNAMI_URL = "https://api.p2pquake.net/v2/history?codes=552&limit=5";
const WOLFX_EEW_URL = "https://api.wolfx.jp/jma_eew.json";

const STATION_URLS = [
  "https://cdn.jsdelivr.net/gh/iku55/jma_int_stations@main/stations.json",
  "https://raw.githubusercontent.com/iku55/jma_int_stations/main/stations.json",
];

interface StationEntry {
  code: string;
  name: string;
  pref: string;
  city: string;
  areaCode: string;
  areaName: string;
  lat: number;
  lon: number;
  arv?: number;
}

interface CentroidEntry {
  code: string;
  name: string;
  pref?: string;
  lat: number;
  lon: number;
}

interface StationCache {
  fetchedAt: number;
  stations: StationEntry[];
  areaCentroids: CentroidEntry[];
  cityCentroids: CentroidEntry[];
}

let stationCache: StationCache | null = null;
let stationLoadingPromise: Promise<StationCache> | null = null;

let jmaListCache: {
  fetchedAt: number;
  list: JmaListItem[];
  etag?: string | null;
  lastModified?: string | null;
} | null = null;
const jmaDetailCache = new Map<string, NormalizedJmaQuake>();
const jmaDetailInFlight = new Map<string, Promise<NormalizedJmaQuake | null>>();
let jmaListFetchInFlight: Promise<{ unchanged: boolean; list: JmaListItem[] }> | null = null;
let upstreamClockOffsetMs = 0;

function getSyncedServerTimeMs(): number {
  return Date.now() + upstreamClockOffsetMs;
}

function updateUpstreamClockFromResponse(res: Response, t0: number, t1: number): void {
  const dateHdr = res.headers.get("date");
  if (!dateHdr) return;
  const rtt = t1 - t0;
  if (rtt < 0 || rtt > 3000) return;
  const parsed = Date.parse(dateHdr);
  if (!Number.isFinite(parsed)) return;
  const rawOffset = Math.round(parsed - (t0 + t1) / 2);
  if (Math.abs(rawOffset) > 24 * 60 * 60 * 1000) return;
  // HTTP Date headers have 1s precision; apply a 2s deadband to avoid 1s quantization oscillation.
  upstreamClockOffsetMs = Math.abs(rawOffset) >= 2000 ? rawOffset : 0;
}

interface JmaListItem {
  ctt?: string;
  eid?: string;
  rdt?: string;
  ttl?: string;
  ift?: string;
  ser?: string;
  at?: string;
  anm?: string;
  acd?: string;
  cod?: string;
  mag?: string;
  maxi?: string;
  json?: string;
}

interface NormalizedQuakePoint {
  pref: string;
  city?: string;
  area?: string;
  addr: string;
  stationCode?: string;
  areaCode?: string;
  scale: number;
  latitude: number | null;
  longitude: number | null;
  isArea: boolean;
}

interface NormalizedJmaQuake {
  id: string;
  code: 551;
  source: "JMA";
  jmaJsonFile: string;
  eventId: string;
  serial: string;
  infoType: "normal" | "correction" | "cancel";
  cancelled?: boolean;
  test?: boolean;
  time: string;
  issue: {
    type: "ScalePrompt" | "DetailScale" | "Destination" | "Foreign";
    time: string;
    source: string;
    eventId?: string;
    serial?: string;
    correct?: boolean;
    infoType?: string;
  };
  earthquake: {
    time: string;
    originTime: string;
    maxScale: number;
    domesticTsunami: "None" | "Checking" | "NonEffective" | "Watch" | "Warning" | "Unknown";
    tsunamiNotice?: string;
    hypocenter: {
      name: string;
      code?: string;
      latitude: number | null;
      longitude: number | null;
      depth: number | null;
      magnitude: number | null;
    };
  };
  points: NormalizedQuakePoint[];
}

function jmaScaleValue(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const normalized = String(v)
    .normalize("NFKC")
    .trim()
    .replace(/[−ー－]/g, "-")
    .replace(/震度/g, "");
  if (/^5弱(?:\(未入電\)|以上未入電|未入電)$/.test(normalized)) return 46;
  const raw = normalized.replace(/[以上程度]/g, "");
  const map: Record<string, number> = {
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
  if (Object.prototype.hasOwnProperty.call(map, raw)) return map[raw];
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return num >= 10 ? num : num >= 1 && num <= 4 ? num * 10 : null;
}

function parseJmaCoord(cod?: string): { lat: number | null; lon: number | null; depth: number | null } {
  if (!cod) return { lat: null, lon: null, depth: null };
  // Format: +32.3+130.4-10000/ or +35.69+139.69-0/
  const m = String(cod).match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:([+-]\d+(?:\.\d+)?))?/);
  if (!m) return { lat: null, lon: null, depth: null };
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  let depth: number | null = null;
  if (m[3] !== undefined) {
    const meters = Number(m[3]);
    if (Number.isFinite(meters)) {
      depth = Math.max(0, Math.round(Math.abs(meters) / 1000));
    }
  }
  return {
    lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
    lon: Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null,
    depth,
  };
}

function parseJmaTsunami(commentText: string, commentCode?: string): {
  domesticTsunami: "None" | "Checking" | "NonEffective" | "Watch" | "Warning" | "Unknown";
  tsunamiNotice: string;
  tsunamiCancelled?: boolean;
} {
  const txt = String(commentText || "").trim();
  const code = String(commentCode || "").trim();
  const codeList = code.split(/\s+/).filter(Boolean);
  const clauses = txt
    .split(/[。\n、，]+|(?<=解除し)/)
    .map((c) => c.trim())
    .filter(Boolean);

  let hasFullCancelClause = false;
  let hasNegatedOrPartialCancel = false;
  const activeClauses: string[] = [];

  for (const c of clauses) {
    const hasTsunamiAlertWord = /(?:大津波警報|津波(?:の)?(?:警報|注意報|予報))/.test(c);
    const isNegatedCancel =
      /解除され(?:てい|ておら|てな)|解除(?:いたしま|しま)?せん|解除せず|未解除|解除(?:予定|見込)|継続/.test(
        c
      );
    const isPartialCancel = /一部/.test(c);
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

  const activeTxt = activeClauses.join(" ");
  const hasActiveHazard =
    activeTxt.includes("大津波警報") ||
    activeTxt.includes("津波警報") ||
    activeTxt.includes("津波注意報") ||
    (activeTxt.includes("津波") && activeTxt.includes("注意") && !activeTxt.includes("今後の情報に注意")) ||
    activeTxt.includes("若干の海面変動");
  const hasExplicitCancel =
    hasFullCancelClause && !hasActiveHazard && !hasNegatedOrPartialCancel;

  if (activeTxt.includes("大津波警報")) {
    return { domesticTsunami: "Warning", tsunamiNotice: "大津波警報を発表中" };
  }
  if (
    activeTxt.includes("津波警報") ||
    (!hasExplicitCancel && (codeList.includes("0211") || codeList.includes("0212")))
  ) {
    return { domesticTsunami: "Warning", tsunamiNotice: "津波警報を発表中" };
  }
  if (activeTxt.includes("津波注意報") || (!hasExplicitCancel && codeList.includes("0213"))) {
    return { domesticTsunami: "Watch", tsunamiNotice: "津波注意報を発表中" };
  }
  if (activeTxt.includes("若干の海面変動") || (!hasExplicitCancel && codeList.includes("0214"))) {
    return { domesticTsunami: "NonEffective", tsunamiNotice: "若干の海面変動あり（被害の心配なし）" };
  }
  if (hasNegatedOrPartialCancel) {
    return { domesticTsunami: "Unknown", tsunamiNotice: txt ? txt.split("\n")[0].slice(0, 40) : "" };
  }
  if (
    hasExplicitCancel ||
    codeList.includes("0215") ||
    txt.includes("津波の心配はありません") ||
    txt.includes("津波の心配なし")
  ) {
    return {
      domesticTsunami: "None",
      tsunamiNotice: "津波の心配なし",
      ...(hasExplicitCancel ? { tsunamiCancelled: true } : {}),
    };
  }
  if (txt.includes("調査中") || txt.includes("津波の有無")) {
    return { domesticTsunami: "Checking", tsunamiNotice: "津波の有無を調査中" };
  }
  return { domesticTsunami: "Unknown", tsunamiNotice: txt ? txt.split("\n")[0].slice(0, 40) : "" };
}

async function fetchJsonWithTimeout<T>(
  url: string,
  timeoutMs = 8000,
  maxBytes = MAX_UPSTREAM_JSON_BYTES
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const t0 = Date.now();
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "KishoWatch/2.0 (+https://github.com/kisho-watch)",
        Accept: "application/json",
      },
    });
    const t1 = Date.now();
    updateUpstreamClockFromResponse(res, t0, t1);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await readJsonLimited<T>(res, maxBytes);
  } finally {
    clearTimeout(timer);
  }
}

async function ensureStationsLoaded(): Promise<StationCache> {
  if (stationCache && Date.now() - stationCache.fetchedAt < 6 * 60 * 60 * 1000) {
    return stationCache;
  }
  if (stationLoadingPromise) return stationLoadingPromise;

  stationLoadingPromise = (async () => {
    for (const url of STATION_URLS) {
      try {
        const raw = await fetchJsonWithTimeout<unknown>(url, 12000, MAX_STATION_JSON_BYTES);
        const rows = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : [];
        const stations: StationEntry[] = [];
        const areaAcc = new Map<string, { code: string; name: string; sumLat: number; sumLon: number; count: number }>();
        const cityAcc = new Map<string, { code: string; name: string; pref: string; sumLat: number; sumLon: number; count: number }>();

        for (const item of rows as Record<string, any>[]) {
          if (!item || typeof item !== "object") continue;
          const name = String(item.name || item.Name || item.station || "").trim();
          const lat = Number(item.lat ?? item.latitude ?? item.Lat ?? item.latlon?.lat);
          const lon = Number(item.lon ?? item.lng ?? item.longitude ?? item.Lon ?? item.latlon?.lon ?? item.latlon?.lng);
          if (
            !name ||
            !Number.isFinite(lat) ||
            !Number.isFinite(lon) ||
            Math.abs(lat) > 90 ||
            Math.abs(lon) > 180
          ) {
            continue;
          }

          const pref = String(item.pref?.name || item.pref || "").trim();
          const city = String(item.city?.name || item.city || "").trim();
          const cityCode = String(item.city?.code || "").trim();
          const areaCode = String(item.area?.code || "").trim();
          const areaName = String(item.area?.name || "").trim();
          const code = String(item.code || "").trim();
          const arvRaw = Number(item.arv ?? item.ARV ?? item.arv400 ?? item.siteAmp);
          const arv = Number.isFinite(arvRaw) && arvRaw > 0 ? arvRaw : undefined;

          stations.push({ code, name, pref, city, areaCode, areaName, lat, lon, ...(arv !== undefined ? { arv } : {}) });

          if (areaCode || areaName) {
            const aKey = areaCode || areaName;
            const cur = areaAcc.get(aKey) || { code: areaCode, name: areaName, sumLat: 0, sumLon: 0, count: 0 };
            cur.sumLat += lat;
            cur.sumLon += lon;
            cur.count += 1;
            areaAcc.set(aKey, cur);
          }

          if (cityCode || city) {
            const cKey = cityCode || `${pref}:${city}`;
            const cur = cityAcc.get(cKey) || { code: cityCode, name: city, pref, sumLat: 0, sumLon: 0, count: 0 };
            cur.sumLat += lat;
            cur.sumLon += lon;
            cur.count += 1;
            cityAcc.set(cKey, cur);
          }
        }

        if (stations.length > 100) {
          const areaCentroids: CentroidEntry[] = [...areaAcc.values()].map((a) => ({
            code: a.code,
            name: a.name,
            lat: Number((a.sumLat / a.count).toFixed(4)),
            lon: Number((a.sumLon / a.count).toFixed(4)),
          }));
          const cityCentroids: CentroidEntry[] = [...cityAcc.values()].map((c) => ({
            code: c.code,
            name: c.name,
            pref: c.pref,
            lat: Number((c.sumLat / c.count).toFixed(4)),
            lon: Number((c.sumLon / c.count).toFixed(4)),
          }));
          stationCache = { fetchedAt: Date.now(), stations, areaCentroids, cityCentroids };
          return stationCache;
        }
      } catch {
        // try next source
      }
    }
    return stationCache || { fetchedAt: Date.now(), stations: [], areaCentroids: [], cityCentroids: [] };
  })();

  try {
    return await stationLoadingPromise;
  } finally {
    stationLoadingPromise = null;
  }
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function parseJmaDetailToQuakeEvent(
  listItem: JmaListItem,
  detail: Record<string, any>,
  stationsData: StationCache | null
): NormalizedJmaQuake {
  const safeDetail = detail && typeof detail === "object" ? detail : {};
  const head = safeDetail.Head || {};
  const body = safeDetail.Body || {};
  const title = String(head.Title || head.InfoKind || listItem.ttl || "");
  const issueType: NormalizedJmaQuake["issue"]["type"] = title.includes("震度速報")
    ? "ScalePrompt"
    : title.includes("遠地")
      ? "Foreign"
      : title.includes("震源に関する")
        ? "Destination"
        : "DetailScale";

  const eq = body.Earthquake || {};
  const hypoArea = eq.Hypocenter?.Area || {};
  const coord = parseJmaCoord(hypoArea.Coordinate || listItem.cod);
  const magRaw = eq.Magnitude ?? listItem.mag;
  const magNum = magRaw !== undefined && magRaw !== null && magRaw !== "" ? Number(magRaw) : null;

  const originTime = String(eq.OriginTime || listItem.at || head.TargetDateTime || listItem.rdt || "");
  const reportTime = String(head.ReportDateTime || listItem.rdt || originTime);
  const rawEventId = String(head.EventID || listItem.eid || "").trim();
  const serial = String(head.Serial || listItem.ser || "1");
  const rawInfoType = String(head.InfoType || listItem.ift || "通常").trim();
  const controlStatus = String(safeDetail.Control?.Status || "").trim();
  const isTraining =
    /訓練|試験|テスト/.test(rawInfoType) ||
    /訓練|試験|テスト/.test(title) ||
    /訓練|試験|テスト/.test(controlStatus);
  const isCancel = rawInfoType.includes("取消");
  const isCorrection = rawInfoType.includes("訂正");
  const normalizedInfoType: NormalizedJmaQuake["infoType"] = isCancel
    ? "cancel"
    : isCorrection
      ? "correction"
      : "normal";

  const areaCentroidByCode = new Map<string, CentroidEntry>();
  const areaCentroidByName = new Map<string, CentroidEntry>();
  const cityCentroidByCode = new Map<string, CentroidEntry>();
  if (stationsData) {
    for (const a of stationsData.areaCentroids) {
      if (a.code) areaCentroidByCode.set(a.code, a);
      if (a.name) areaCentroidByName.set(a.name, a);
    }
    for (const c of stationsData.cityCentroids) {
      if (c.code) cityCentroidByCode.set(c.code, c);
    }
  }

  const obs = body.Intensity?.Observation || {};
  let maxScale = jmaScaleValue(obs.MaxInt ?? listItem.maxi) ?? -1;
  let fallbackChildMax = -1;
  const points: NormalizedQuakePoint[] = [];

  for (const pref of asArray<Record<string, any>>(obs.Pref)) {
    const prefName = String(pref?.Name || "");
    const pMax = jmaScaleValue(pref?.MaxInt);
    if (pMax !== null && pMax > maxScale) maxScale = pMax;

    for (const area of asArray<Record<string, any>>(pref?.Area)) {
      const areaName = String(area?.Name || "");
      const areaCode = String(area?.Code || "");
      const areaScale = jmaScaleValue(area?.MaxInt);
      if (areaScale !== null && areaScale > fallbackChildMax) fallbackChildMax = areaScale;
      const cities = asArray<Record<string, any>>(area?.City);

      if (issueType === "ScalePrompt" || cities.length === 0) {
        if (areaName && areaScale !== null) {
          const c = areaCentroidByCode.get(areaCode) || areaCentroidByName.get(areaName);
          points.push({
            pref: prefName,
            area: areaName,
            areaCode,
            addr: areaName,
            scale: areaScale,
            latitude: c ? c.lat : null,
            longitude: c ? c.lon : null,
            isArea: true,
          });
        }
        continue;
      }

      for (const city of cities) {
        const cityName = String(city?.Name || "");
        const cityCode = String(city?.Code || "");
        const cityScale = jmaScaleValue(city?.MaxInt);
        if (cityScale !== null && cityScale > fallbackChildMax) fallbackChildMax = cityScale;
        const stList = asArray<Record<string, any>>(city?.IntensityStation);

        if (stList.length === 0) {
          if (cityName && cityScale !== null) {
            const c = cityCentroidByCode.get(cityCode);
            points.push({
              pref: prefName,
              city: cityName,
              area: areaName,
              areaCode: areaCode || undefined,
              addr: cityName,
              stationCode: cityCode,
              scale: cityScale,
              latitude: c ? c.lat : null,
              longitude: c ? c.lon : null,
              isArea: false,
            });
          }
          continue;
        }

        for (const st of stList) {
          const stName = String(st?.Name || cityName || "");
          const stCode = String(st?.Code || "");
          const stScale = jmaScaleValue(st?.Int) ?? cityScale;
          if (!stName || stScale === null) continue;
          if (stScale > fallbackChildMax) fallbackChildMax = stScale;
          const lat = Number(st?.latlon?.lat);
          const lon = Number(st?.latlon?.lon);
          points.push({
            pref: prefName,
            city: cityName,
            area: areaName,
            areaCode: areaCode || undefined,
            addr: stName,
            stationCode: stCode,
            scale: stScale,
            latitude: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
            longitude: Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null,
            isArea: false,
          });
        }
      }
    }
  }
  if (maxScale < 0 && fallbackChildMax >= 0) {
    maxScale = fallbackChildMax;
  }

  const rawForecastComments = Array.isArray(body.Comments?.ForecastComment)
    ? body.Comments.ForecastComment
    : body.Comments?.ForecastComment
      ? [body.Comments.ForecastComment]
      : [];
  const forecastText = rawForecastComments
    .map((c: any) => String(c?.Text || ""))
    .filter(Boolean)
    .join("\n");
  const forecastCode = rawForecastComments
    .map((c: any) => String(c?.Code || ""))
    .filter(Boolean)
    .join(" ");
  const tsunami = parseJmaTsunami(forecastText, forecastCode);

  return {
    id: `JMA_${listItem.json || `${rawEventId || reportTime}_${issueType}_${serial}`}`,
    code: 551,
    source: "JMA",
    jmaJsonFile: String(listItem.json || ""),
    eventId: rawEventId,
    serial,
    infoType: normalizedInfoType,
    cancelled: isCancel || undefined,
    test: isTraining || undefined,
    time: reportTime,
    issue: {
      type: issueType,
      time: reportTime,
      source: "気象庁公式",
      eventId: rawEventId || undefined,
      serial,
      correct: isCorrection,
      infoType: rawInfoType,
    },
    earthquake: {
      time: originTime,
      originTime,
      maxScale,
      domesticTsunami: tsunami.domesticTsunami,
      tsunamiNotice: tsunami.tsunamiNotice || undefined,
      ...(tsunami.tsunamiCancelled ? { tsunamiCancelled: true } : {}),
      hypocenter: {
        name: String(hypoArea.Name || listItem.anm || (issueType === "ScalePrompt" ? "震度速報（震源調査中）" : "震源情報")),
        code: String(hypoArea.Code || listItem.acd || ""),
        latitude: coord.lat,
        longitude: coord.lon,
        depth: coord.depth,
        magnitude: magNum !== null && Number.isFinite(magNum) && magNum >= 0 ? magNum : null,
      },
    },
    points,
  };
}

async function fetchJmaDetailCached(listItem: JmaListItem, stationsData: StationCache | null): Promise<NormalizedJmaQuake | null> {
  const file = String(listItem.json || "").trim();
  if (!file || !/^[A-Za-z0-9_.-]+\.json$/.test(file)) return null;
  if (jmaDetailCache.has(file)) return jmaDetailCache.get(file)!;
  const inflight = jmaDetailInFlight.get(file);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const detail = await fetchJsonWithTimeout<Record<string, any>>(JMA_DETAIL_BASE + file, 7000);
      if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
      const parsed = parseJmaDetailToQuakeEvent(listItem, detail, stationsData);
      if (stationsData && stationsData.stations.length > 0) {
        jmaDetailCache.set(file, parsed);
        if (jmaDetailCache.size > 120) {
          const oldest = jmaDetailCache.keys().next().value;
          if (oldest) jmaDetailCache.delete(oldest);
        }
      }
      return parsed;
    } catch {
      return null;
    } finally {
      jmaDetailInFlight.delete(file);
    }
  })();

  jmaDetailInFlight.set(file, task);
  return task;
}

function selectRelevantJmaItems(list: JmaListItem[], limit: number): JmaListItem[] {
  return list
    .filter((item) => {
      if (!item || typeof item !== "object") return false;
      const ttl = String(item.ttl || "");
      const ift = String(item.ift || "");
      if (/訓練|試験|テスト/.test(ttl) || /訓練|試験|テスト/.test(ift)) {
        return false;
      }
      return Boolean(
        item.json &&
          (ttl.includes("震度速報") ||
            ttl.includes("震源・震度情報") ||
            ttl.includes("震源・震度に関する情報") ||
            ttl.includes("震源に関する情報") ||
            ttl.includes("遠地地震"))
      );
    })
    .slice(0, limit);
}

function buildJmaRelevantFingerprint(items: JmaListItem[]): string {
  return items.map((x) => `${x.json || ""}:${x.ser || ""}:${x.rdt || ""}`).join("|");
}

async function fetchJmaListConditional(
  force: boolean
): Promise<{ unchanged: boolean; list: JmaListItem[] }> {
  const now = Date.now();
  const cacheAge = jmaListCache ? now - jmaListCache.fetchedAt : Infinity;

  if (!jmaListCache || (!force && cacheAge > 1800) || (force && cacheAge > 250)) {
    if (jmaListFetchInFlight) return jmaListFetchInFlight;
    jmaListFetchInFlight = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7000);
      try {
        const headers: Record<string, string> = {
          "User-Agent": "KishoWatch/2.0 (+https://github.com/kisho-watch)",
          Accept: "application/json",
        };
        if (jmaListCache?.etag) {
          headers["If-None-Match"] = jmaListCache.etag;
        }
        if (jmaListCache?.lastModified) {
          headers["If-Modified-Since"] = jmaListCache.lastModified;
        }
        const t0 = Date.now();
        const res = await fetch(JMA_LIST_URL, { signal: ctrl.signal, headers });
        const t1 = Date.now();
        updateUpstreamClockFromResponse(res, t0, t1);

        if (res.status === 304 && jmaListCache) {
          jmaListCache.fetchedAt = Date.now();
          return { unchanged: true, list: jmaListCache.list };
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} for ${JMA_LIST_URL}`);
        }
        const list = await readJsonLimited<JmaListItem[]>(res, MAX_UPSTREAM_JSON_BYTES);
        if (Array.isArray(list) && list.length > 0) {
          const nextEtag = res.headers.get("etag") ?? jmaListCache?.etag ?? null;
          const nextLastModified = res.headers.get("last-modified") ?? jmaListCache?.lastModified ?? null;
          jmaListCache = {
            fetchedAt: Date.now(),
            list,
            etag: nextEtag,
            lastModified: nextLastModified,
          };
          return { unchanged: false, list };
        }
      } catch {
        // Keep the last good cache instead of throwing.
      } finally {
        clearTimeout(timer);
        jmaListFetchInFlight = null;
      }
      return { unchanged: true, list: jmaListCache?.list || [] };
    })();
    return jmaListFetchInFlight;
  }

  return { unchanged: true, list: jmaListCache?.list || [] };
}

async function getJmaQuakeFeed(force = false, limit = 15): Promise<NormalizedJmaQuake[]> {
  const { list } = await fetchJmaListConditional(force);
  const relevant = selectRelevantJmaItems(list, limit);
  if (relevant.length === 0) return [];

  const stationsData = await ensureStationsLoaded();
  const results = await Promise.all(
    relevant.map((item) => fetchJmaDetailCached(item, stationsData).catch(() => null))
  );
  return results.filter((x): x is NormalizedJmaQuake => x !== null);
}

// SSE client management for real-time JMA official push & per-session DMDATA relay
const sseClients = new Set<express.Response>();
const sseKnownFiles = new Set<string>();
const sseClientCleanups = new Map<express.Response, () => void>();
const sseClientIdByRes = new Map<express.Response, string>();
const sseResByClientId = new Map<string, Set<express.Response>>();
let ssePollTimer: NodeJS.Timeout | null = null;
let ssePollBusy = false;
let lastSsePollFingerprint = "";

type DmdataStatusValue = "idle" | "connecting" | "open" | "closed";

interface DmdataPoolEntry {
  keyHash: string;
  apiKey: string;
  clients: Set<string>;
  ws: WebSocket | null;
  status: DmdataStatusValue;
  errorHint: string | null;
  retryMs: number;
  retryTimer: NodeJS.Timeout | null;
  connectingLock: boolean;
  disposed: boolean;
  recentIds: Set<string>;
  lastMsgAt: number;
}

const dmdataPools = new Map<string, DmdataPoolEntry>();
const dmdataPoolKeyByClient = new Map<string, string>();
const dmdataGraceTimers = new Map<string, NodeJS.Timeout>();
let dmdataWatchdogTimer: NodeJS.Timeout | null = null;

function ensureDmdataWatchdog(): void {
  if (dmdataWatchdogTimer) return;
  dmdataWatchdogTimer = setInterval(() => {
    if (dmdataPools.size === 0) {
      if (dmdataWatchdogTimer) {
        clearInterval(dmdataWatchdogTimer);
        dmdataWatchdogTimer = null;
      }
      return;
    }
    const now = Date.now();
    for (const pool of dmdataPools.values()) {
      if (
        !pool.disposed &&
        pool.clients.size > 0 &&
        pool.ws &&
        pool.ws.readyState === WebSocket.OPEN &&
        pool.lastMsgAt > 0 &&
        now - pool.lastMsgAt > 130_000
      ) {
        try {
          pool.ws.close();
        } catch {
          // ignore
        }
      }
    }
  }, 30_000);
  dmdataWatchdogTimer.unref();
}

function isValidClientId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(raw);
}

function isAllowedDmdataWsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "wss:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "api.dmdata.jp" || host.endsWith(".dmdata.jp");
  } catch {
    return false;
  }
}

function sendDmdataStatusToClientId(
  clientId: string,
  payload: { configured: boolean; status: DmdataStatusValue; errorHint?: string | null }
): void {
  const responses = sseResByClientId.get(clientId);
  if (!responses || responses.size === 0) return;
  const line = `event: dmdata_status\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of Array.from(responses)) {
    safeSseWrite(res, line);
  }
}

function broadcastPoolStatus(pool: DmdataPoolEntry): void {
  const payload = {
    configured: true,
    status: pool.status,
    ...(pool.errorHint ? { errorHint: pool.errorHint } : {}),
  };
  for (const cid of Array.from(pool.clients)) {
    sendDmdataStatusToClientId(cid, payload);
  }
}

let lastEewEventAt = 0;

function broadcastPoolEvent(
  pool: DmdataPoolEntry,
  eventName: "dmdata_eew" | "dmdata_quake",
  data: unknown
): void {
  if (eventName === "dmdata_eew") {
    lastEewEventAt = Date.now();
  }
  const line = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const cid of Array.from(pool.clients)) {
    const responses = sseResByClientId.get(cid);
    if (!responses) continue;
    for (const res of Array.from(responses)) {
      safeSseWrite(res, line);
    }
  }
}

function disposeDmdataPool(pool: DmdataPoolEntry): void {
  pool.disposed = true;
  if (pool.retryTimer) {
    clearTimeout(pool.retryTimer);
    pool.retryTimer = null;
  }
  const ws = pool.ws;
  pool.ws = null;
  if (ws) {
    try {
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    } catch {
      // ignore
    }
  }
  pool.apiKey = "";
  dmdataPools.delete(pool.keyHash);
  if (dmdataPools.size === 0 && dmdataWatchdogTimer) {
    clearInterval(dmdataWatchdogTimer);
    dmdataWatchdogTimer = null;
  }
}

function detachClientFromDmdataPool(clientId: string): void {
  const existingTimer = dmdataGraceTimers.get(clientId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    dmdataGraceTimers.delete(clientId);
  }
  const keyHash = dmdataPoolKeyByClient.get(clientId);
  if (!keyHash) return;
  dmdataPoolKeyByClient.delete(clientId);
  const pool = dmdataPools.get(keyHash);
  if (!pool) return;
  pool.clients.delete(clientId);
  if (pool.clients.size === 0) {
    disposeDmdataPool(pool);
  }
}

async function openDmdataSocketTicket(apiKey: string): Promise<{
  ok: true;
  wsUrl: string;
} | {
  ok: false;
  authError: boolean;
  message: string;
}> {
  const authHeader = `Basic ${Buffer.from(`${apiKey}:`, "utf8").toString("base64")}`;
  const bodies = [
    { classifications: ["eew.forecast", "telegram.earthquake"], formatMode: "json", test: "no" },
    { classifications: ["eew.forecast", "telegram.earthquake"], test: "no" },
  ];

  for (let i = 0; i < bodies.length; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    try {
      const res = await fetch("https://api.dmdata.jp/v2/socket", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "KishoWatch/2.0",
        },
        body: JSON.stringify(bodies[i]),
      });
      if ((res.status === 400 || res.status === 403) && i === 0) {
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, authError: true, message: `認証エラー (HTTP ${res.status})` };
      }
      if (!res.ok) {
        return { ok: false, authError: false, message: `接続失敗 (HTTP ${res.status})` };
      }
      const data = await readJsonLimited<{
        status?: string;
        websocket?: { url?: string };
        error?: { message?: string };
      }>(res, 256 * 1024);
      const wsUrl = String(data?.websocket?.url || "");
      if (data?.status !== "ok" || !isAllowedDmdataWsUrl(wsUrl)) {
        return { ok: false, authError: false, message: "WebSocketエンドポイント検証失敗" };
      }
      return { ok: true, wsUrl };
    } catch {
      if (i === bodies.length - 1) {
        return { ok: false, authError: false, message: "DMDATA接続タイムアウト" };
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, authError: false, message: "DMDATA接続失敗" };
}

function decodeDmdataMessagePayload(envelope: DmdataEnvelope): string | null {
  const rawBody = envelope.body;
  if (typeof rawBody !== "string" || !rawBody) return null;
  if (rawBody.length > MAX_DMDATA_BODY_BYTES) return null;
  let buf: Buffer;
  if (envelope.encoding === "base64") {
    buf = Buffer.from(rawBody, "base64");
  } else {
    buf = Buffer.from(rawBody, "utf8");
  }
  if (buf.byteLength > MAX_DMDATA_BODY_BYTES) return null;
  if (envelope.compression === "gzip") {
    try {
      buf = gunzipSync(buf, { maxOutputLength: MAX_DMDATA_DECODED_BYTES });
    } catch {
      return null;
    }
  } else if (envelope.compression && envelope.compression !== "none") {
    return null;
  }
  if (buf.byteLength > MAX_DMDATA_DECODED_BYTES) return null;
  return buf.toString("utf8");
}

function scheduleDmdataReconnect(pool: DmdataPoolEntry): void {
  if (pool.disposed || pool.clients.size === 0 || pool.retryTimer) return;
  const delay = pool.retryMs;
  pool.retryMs = Math.min(pool.retryMs * 2, 30000);
  pool.retryTimer = setTimeout(() => {
    pool.retryTimer = null;
    void connectDmdataPool(pool);
  }, delay);
}

async function connectDmdataPool(pool: DmdataPoolEntry): Promise<void> {
  if (pool.disposed || pool.clients.size === 0 || pool.connectingLock) return;
  if (pool.ws && (pool.ws.readyState === WebSocket.OPEN || pool.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (pool.retryTimer) {
    clearTimeout(pool.retryTimer);
    pool.retryTimer = null;
  }

  pool.connectingLock = true;
  pool.status = "connecting";
  pool.errorHint = null;
  broadcastPoolStatus(pool);

  try {
    const ticketRes = await openDmdataSocketTicket(pool.apiKey);
    if (pool.disposed || pool.clients.size === 0) return;

    if (!ticketRes.ok) {
      pool.status = "closed";
      pool.errorHint = ticketRes.message;
      broadcastPoolStatus(pool);
      if (ticketRes.authError) {
        // Do not tight-loop on invalid API keys; wait 60s before any retry unless updated
        pool.retryMs = 60000;
      }
      scheduleDmdataReconnect(pool);
      return;
    }

    const ws = new WebSocket(ticketRes.wsUrl, ["dmdata.v2"]);
    pool.ws = ws;

    ws.onopen = () => {
      if (pool.disposed || pool.ws !== ws) return;
      pool.status = "open";
      pool.errorHint = null;
      pool.retryMs = 2000;
      pool.lastMsgAt = Date.now();
      broadcastPoolStatus(pool);
    };

    ws.onmessage = (evt: MessageEvent) => {
      if (pool.disposed || pool.ws !== ws) return;
      const receivedAtMs = Date.now();
      pool.lastMsgAt = receivedAtMs;
      try {
        const text = typeof evt.data === "string" ? evt.data : String(evt.data);
        if (text.length > MAX_DMDATA_BODY_BYTES + 1024 * 1024) return;
        const msg = JSON.parse(text) as DmdataEnvelope & { pingId?: string };
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "ping") {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "pong", pingId: msg.pingId }));
          }
          return;
        }
        if (msg.type !== "data") return;

        if (msg.id) {
          if (pool.recentIds.has(msg.id)) return;
          pool.recentIds.add(msg.id);
          if (pool.recentIds.size > 300) {
            const oldest = pool.recentIds.values().next().value;
            if (oldest) pool.recentIds.delete(oldest);
          }
        }

        const decoded = decodeDmdataMessagePayload(msg);
        if (!decoded) return;

        const parsed =
          msg.format === "xml" || decoded.trimStart().startsWith("<")
            ? parseDmdataXmlBody(msg, decoded, stationCache, receivedAtMs)
            : parseDmdataJsonBody(
                msg,
                JSON.parse(decoded) as Record<string, any>,
                stationCache,
                receivedAtMs
              );

        if (!parsed) return;
        broadcastPoolEvent(
          pool,
          parsed.kind === "eew" ? "dmdata_eew" : "dmdata_quake",
          parsed.event
        );
      } catch {
        // isolate single corrupted frame
      }
    };

    ws.onclose = () => {
      if (pool.ws !== ws) return;
      pool.ws = null;
      if (pool.disposed) return;
      pool.status = "closed";
      broadcastPoolStatus(pool);
      scheduleDmdataReconnect(pool);
    };

    ws.onerror = () => {
      if (pool.ws !== ws) return;
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  } finally {
    pool.connectingLock = false;
  }
}

function trackKnownSseFile(file: string): void {
  if (!file || sseKnownFiles.has(file)) return;
  sseKnownFiles.add(file);
  while (sseKnownFiles.size > 200) {
    const oldest = sseKnownFiles.values().next().value;
    if (!oldest) break;
    sseKnownFiles.delete(oldest);
  }
}

function dropSseClient(client: express.Response): void {
  const cleanup = sseClientCleanups.get(client);
  if (cleanup) {
    cleanup();
    return;
  }
  sseClients.delete(client);
}

function safeSseWrite(client: express.Response, payload: string): boolean {
  if (client.writableEnded || client.destroyed) {
    dropSseClient(client);
    return false;
  }
  try {
    client.write(payload);
    return true;
  } catch {
    dropSseClient(client);
    try {
      client.destroy();
    } catch {
      // ignore
    }
    return false;
  }
}

async function pollJmaForSse() {
  if (sseClients.size === 0 || ssePollBusy) return;
  ssePollBusy = true;
  try {
    const { unchanged, list } = await fetchJmaListConditional(true);
    const relevant = selectRelevantJmaItems(list, 8);
    if (relevant.length === 0) return;

    const fingerprint = buildJmaRelevantFingerprint(relevant);
    const allKnown = relevant.every((item) => item.json && sseKnownFiles.has(item.json));
    if (sseKnownFiles.size > 0 && (unchanged || fingerprint === lastSsePollFingerprint) && allKnown) {
      return;
    }

    const stationsData = await ensureStationsLoaded();
    const rawEvents = await Promise.all(
      relevant.map((item) => fetchJmaDetailCached(item, stationsData).catch(() => null))
    );
    const events = rawEvents.filter((x): x is NormalizedJmaQuake => x !== null);

    if (sseKnownFiles.size === 0) {
      for (const ev of events) {
        if (ev.jmaJsonFile) trackKnownSseFile(ev.jmaJsonFile);
      }
      if (relevant.every((item) => item.json && sseKnownFiles.has(item.json))) {
        lastSsePollFingerprint = fingerprint;
      }
      return;
    }

    for (const ev of events.slice().reverse()) {
      if (!ev.jmaJsonFile || sseKnownFiles.has(ev.jmaJsonFile)) continue;
      trackKnownSseFile(ev.jmaJsonFile);
      lastSseNewEventAt = Date.now();
      const payload = `event: jma_quake\ndata: ${JSON.stringify(ev)}\n\n`;
      for (const client of Array.from(sseClients)) {
        safeSseWrite(client, payload);
      }
    }
    if (relevant.every((item) => item.json && sseKnownFiles.has(item.json))) {
      lastSsePollFingerprint = fingerprint;
    }
  } catch {
    // ignore transient poll error
  } finally {
    ssePollBusy = false;
  }
}

let lastSseNewEventAt = 0;

function ensureSsePoller() {
  if (ssePollTimer) return;
  const tick = () => {
    ssePollTimer = null;
    if (sseClients.size === 0) return;
    void pollJmaForSse();
    // Poll fast while an EEW/quake is fresh, slower when quiet. EEW itself
    // arrives over WebSocket, so this only affects the JMA list freshness.
    const now = Date.now();
    const active =
      now - lastEewEventAt < 180_000 || now - lastSseNewEventAt < 120_000;
    const base = active ? 2000 : 10000;
    const jitter = Math.floor(Math.random() * 1000);
    ssePollTimer = setTimeout(tick, base + jitter);
    ssePollTimer.unref();
  };
  ssePollTimer = setTimeout(tick, 2000);
  ssePollTimer.unref();
}

function broadcastAppUpdateReady(payload: AppUpdateReadyPayload): void {
  const line = `event: app_update_ready\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of Array.from(sseClients)) {
    safeSseWrite(client, line);
  }
}

let viteDevServer: { moduleGraph: { invalidateAll: () => void } } | null = null;

const gitAutoUpdater = createGitAutoUpdater({
  rootDir: __dirname,
  fastLsRemoteCheck: true,
  isBusy: () => Date.now() - lastEewEventAt < 180_000,
  onUpdateReady: (payload) => {
    console.log(`KISHŌ WATCH updated to Version ${payload.version} (${payload.commit.slice(0, 7)})`);
    viteDevServer?.moduleGraph.invalidateAll();
    broadcastAppUpdateReady(payload);
  },
});

async function startServer() {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    if (!isAllowedHost(req)) {
      res.status(403).json({ ok: false, error: "Forbidden host" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "64kb" }));

  // Security headers + session cookie issuance. The cookie is (re)issued on
  // GETs so a page opened after a server restart picks up the new token
  // without any user action (auto-start workflow stays intact).
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    if (IS_PRODUCTION) {
      res.setHeader(
        "Content-Security-Policy",
        [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "media-src 'self' blob: data:",
          "font-src 'self' data:",
          "connect-src 'self' https://api.p2pquake.net https://api.wolfx.jp https://msearch.gsi.go.jp wss://api.p2pquake.net wss://ws-api.wolfx.jp",
          "object-src 'none'",
          "base-uri 'self'",
          "frame-ancestors 'none'",
          "form-action 'self'",
        ].join("; ")
      );
    }
    if (req.method === "GET" && !hasValidSession(req)) {
      res.setHeader(
        "Set-Cookie",
        `${SESSION_COOKIE}=${SESSION_TOKEN}; Path=/; HttpOnly; SameSite=Strict`
      );
    }
    next();
  });

  // Warm station cache asynchronously on startup
  void ensureStationsLoaded();

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, serverTime: getSyncedServerTimeMs() });
  });

  app.get("/api/time", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      serverTime: getSyncedServerTimeMs(),
      rawServerTime: Date.now(),
      upstreamOffsetMs: upstreamClockOffsetMs,
    });
  });

  app.get("/api/app-version", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const info = gitAutoUpdater.getVersionInfo();
    res.json({
      version: info.version,
      lastUpdateEvent: info.lastUpdateEvent,
      serverNow: Date.now(),
    });
  });

  app.post("/api/check-update", requireSession(10), async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const result = await gitAutoUpdater.checkForUpdates("manual");
    res.status(result.ok ? 200 : 500).json(result);
  });

  app.post("/api/force-update", requireSession(10), async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const result = await gitAutoUpdater.checkForUpdates("force");
    const info = gitAutoUpdater.getVersionInfo();
    res.status(result.ok ? 200 : 500).json({
      ...result,
      versionInfo: { version: info.version, lastUpdateEvent: info.lastUpdateEvent },
    });
  });

  app.get("/api/stations", async (_req, res) => {
    try {
      const data = await ensureStationsLoaded();
      res.setHeader(
        "Cache-Control",
        data.stations.length > 0 ? "public, max-age=3600" : "no-store"
      );
      res.json(data);
    } catch {
      res.status(502).json({ error: "Failed to load station dictionary" });
    }
  });

  app.get("/api/jma/quake-feed", async (req, res) => {
    try {
      const force = req.query.force === "1";
      const limit = Math.min(30, Math.max(1, Number(req.query.limit) || 15));
      const events = await getJmaQuakeFeed(force, limit);
      if (sseKnownFiles.size === 0) {
        for (const ev of events) {
          if (ev.jmaJsonFile) trackKnownSseFile(ev.jmaJsonFile);
        }
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({
        source: "jma",
        fetchedAt: Date.now(),
        serverTime: getSyncedServerTimeMs(),
        events,
      });
    } catch {
      res.status(502).json({ error: "Failed to fetch JMA quake feed" });
    }
  });

  app.post("/api/dmdata/config", requireSession(30), (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const clientId = body.clientId;
    if (!isValidClientId(clientId)) {
      res.status(400).json({ ok: false, error: "Invalid clientId" });
      return;
    }
    const rawKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!rawKey) {
      detachClientFromDmdataPool(clientId);
      sendDmdataStatusToClientId(clientId, { configured: false, status: "idle" });
      res.json({ ok: true, configured: false, status: "idle" });
      return;
    }
    if (rawKey.length > 512) {
      res.status(400).json({ ok: false, error: "Invalid API key length" });
      return;
    }

    const keyHash = crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
    const prevHash = dmdataPoolKeyByClient.get(clientId);
    if (prevHash && prevHash !== keyHash) {
      detachClientFromDmdataPool(clientId);
    }

    const grace = dmdataGraceTimers.get(clientId);
    if (grace) {
      clearTimeout(grace);
      dmdataGraceTimers.delete(clientId);
    }

    let pool = dmdataPools.get(keyHash);
    if (!pool && dmdataPools.size >= MAX_DMDATA_POOLS) {
      res.status(429).json({ ok: false, error: "Too many DMDATA pools" });
      return;
    }
    if (
      pool &&
      !pool.clients.has(clientId) &&
      (pool.clients.size >= MAX_DMDATA_CLIENTS_PER_POOL ||
        dmdataPoolKeyByClient.size >= MAX_DMDATA_CLIENTS_TOTAL)
    ) {
      res.status(429).json({ ok: false, error: "Too many DMDATA clients" });
      return;
    }
    if (!pool && dmdataPoolKeyByClient.size >= MAX_DMDATA_CLIENTS_TOTAL) {
      res.status(429).json({ ok: false, error: "Too many DMDATA clients" });
      return;
    }
    if (!pool) {
      pool = {
        keyHash,
        apiKey: rawKey,
        clients: new Set([clientId]),
        ws: null,
        status: "connecting",
        errorHint: null,
        retryMs: 2000,
        retryTimer: null,
        connectingLock: false,
        disposed: false,
        recentIds: new Set<string>(),
        lastMsgAt: 0,
      };
      dmdataPools.set(keyHash, pool);
    } else {
      pool.apiKey = rawKey;
      pool.clients.add(clientId);
    }
    ensureDmdataWatchdog();
    dmdataPoolKeyByClient.set(clientId, keyHash);
    void connectDmdataPool(pool);
    res.json({
      ok: true,
      configured: true,
      status: pool.status,
      ...(pool.errorHint ? { errorHint: pool.errorHint } : {}),
    });
  });

  app.get("/api/jma/stream", async (req, res) => {
    const rawCidEarly = typeof req.query.clientId === "string" ? req.query.clientId : "";
    if (
      sseClients.size >= MAX_SSE_CLIENTS ||
      (isValidClientId(rawCidEarly) &&
        (sseResByClientId.get(rawCidEarly)?.size || 0) >= MAX_SSE_CLIENTS_PER_ID)
    ) {
      res.status(429).json({ ok: false, error: "Too many stream clients" });
      return;
    }
    req.socket?.setNoDelay?.(true);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const rawCid = typeof req.query.clientId === "string" ? req.query.clientId : "";
    const clientId = isValidClientId(rawCid) ? rawCid : null;

    let closed = false;
    let keepAlive: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (keepAlive) {
        clearInterval(keepAlive);
        keepAlive = null;
      }
      sseClients.delete(res);
      sseClientCleanups.delete(res);
      const cid = sseClientIdByRes.get(res);
      sseClientIdByRes.delete(res);
      if (cid) {
        const set = sseResByClientId.get(cid);
        if (set) {
          set.delete(res);
          if (set.size === 0) {
            sseResByClientId.delete(cid);
            // Grace period for EventSource reconnects before tearing down DMDATA pool
            const existingGrace = dmdataGraceTimers.get(cid);
            if (existingGrace) clearTimeout(existingGrace);
            const t = setTimeout(() => {
              dmdataGraceTimers.delete(cid);
              if (!sseResByClientId.has(cid)) {
                detachClientFromDmdataPool(cid);
              }
            }, 15000);
            dmdataGraceTimers.set(cid, t);
          }
        }
      }
      req.off("close", cleanup);
      req.off("aborted", cleanup);
      res.off("close", cleanup);
      res.off("error", cleanup);
    };

    sseClientCleanups.set(res, cleanup);
    req.on("close", cleanup);
    req.on("aborted", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    if (clientId) {
      const existingGrace = dmdataGraceTimers.get(clientId);
      if (existingGrace) {
        clearTimeout(existingGrace);
        dmdataGraceTimers.delete(clientId);
      }
      sseClientIdByRes.set(res, clientId);
      let set = sseResByClientId.get(clientId);
      if (!set) {
        set = new Set();
        sseResByClientId.set(clientId, set);
      }
      set.add(res);
    }

    sseClients.add(res);
    ensureSsePoller();

    // Seed known files from current cache so we don't replay stale items on connect
    if (sseKnownFiles.size === 0) {
      try {
        const initial = await getJmaQuakeFeed(false, 10);
        for (const ev of initial) {
          if (ev.jmaJsonFile) trackKnownSseFile(ev.jmaJsonFile);
        }
      } catch {
        // ignore
      }
    }

    if (closed || res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }

    const versionInfo = gitAutoUpdater.getVersionInfo();
    safeSseWrite(
      res,
      `event: ready\ndata: ${JSON.stringify({
        ok: true,
        time: getSyncedServerTimeMs(),
        serverNow: Date.now(),
        appVersion: versionInfo.version,
        lastUpdateEvent: versionInfo.lastUpdateEvent,
      })}\n\n`
    );

    if (clientId) {
      const poolKey = dmdataPoolKeyByClient.get(clientId);
      const pool = poolKey ? dmdataPools.get(poolKey) : undefined;
      if (pool) {
        safeSseWrite(
          res,
          `event: dmdata_status\ndata: ${JSON.stringify({
            configured: true,
            status: pool.status,
            ...(pool.errorHint ? { errorHint: pool.errorHint } : {}),
          })}\n\n`
        );
      }
    }

    keepAlive = setInterval(() => {
      // Named heartbeat event (not just a comment) so the client can
      // detect a half-open SSE connection that stopped delivering.
      safeSseWrite(res, `event: heartbeat\ndata: ${JSON.stringify({ time: Date.now() })}\n\n`);
    }, 20000);
  });

  app.get("/api/p2p/history", async (_req, res) => {
    try {
      const data = await fetchJsonWithTimeout<unknown>(P2P_HISTORY_URL, 7000);
      res.setHeader("Cache-Control", "no-store");
      res.json(data);
    } catch {
      res.status(502).json({ error: "Failed to fetch P2P history" });
    }
  });

  app.get("/api/p2p/eew", async (_req, res) => {
    try {
      const data = await fetchJsonWithTimeout<unknown>(P2P_EEW_URL, 7000);
      res.setHeader("Cache-Control", "no-store");
      res.json(data);
    } catch {
      res.status(502).json({ error: "Failed to fetch P2P EEW" });
    }
  });

  app.get("/api/p2p/tsunami", async (_req, res) => {
    try {
      const data = await fetchJsonWithTimeout<unknown>(P2P_TSUNAMI_URL, 7000);
      res.setHeader("Cache-Control", "no-store");
      res.json(data);
    } catch {
      res.status(502).json({ error: "Failed to fetch P2P tsunami" });
    }
  });

  app.get("/api/wolfx/eew", async (_req, res) => {
    try {
      const data = await fetchJsonWithTimeout<unknown>(WOLFX_EEW_URL, 6000);
      res.setHeader("Cache-Control", "no-store");
      res.json(data);
    } catch {
      res.status(502).json({ error: "Failed to fetch Wolfx EEW" });
    }
  });

  if (!IS_PRODUCTION) {
    const { createServer: createViteServer } = await import("vite");
    const disableHmr = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ...(disableHmr ? { hmr: false, ws: false as const } : {}),
      },
      appType: "spa",
    });
    viteDevServer = vite;
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          }
        },
      })
    );
    app.get("*", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`KISHŌ WATCH server listening on http://${HOST}:${PORT}`);

    // Background GitHub auto-update check: 3s after boot, then every 60s (git ls-remote)
    setTimeout(() => {
      void gitAutoUpdater.checkForUpdates("startup");
    }, 3000).unref();

    setInterval(() => {
      void gitAutoUpdater.checkForUpdates("interval");
    }, GIT_AUTO_UPDATE_INTERVAL_MS).unref();
  });
}

startServer().catch((err) => {
  console.error("Server failed to start:", err);
  process.exit(1);
});
