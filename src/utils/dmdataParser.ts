import type { QuakeEvent, QuakeHypocenter, QuakePoint } from "../types/quake.ts";
import { analyzeTsunamiText } from "./eventManager.ts";
import { validateJmaAreaCodeName } from "../data/jmaAreas.ts";
import { resolveJmaAreaCodeForMunicipality, resolveJmaMunicipalityByCode } from "../data/jmaMunicipalities.ts";

export interface DmdataStationLike {
  code: string;
  name: string;
  pref: string;
  city: string;
  areaCode: string;
  areaName: string;
  lat: number;
  lon: number;
}

export interface DmdataCentroidLike {
  code: string;
  name: string;
  pref?: string;
  lat: number;
  lon: number;
}

export interface DmdataStationLookup {
  stations: DmdataStationLike[];
  areaCentroids: DmdataCentroidLike[];
  cityCentroids: DmdataCentroidLike[];
}

export interface DmdataEnvelope {
  type?: string;
  id?: string;
  classification?: string;
  head?: {
    type?: string;
    author?: string;
    time?: string;
    test?: boolean;
    xml?: boolean;
  };
  xmlReport?: {
    control?: {
      title?: string;
      status?: string;
      editorialOffice?: string;
      publishingOffice?: string;
    };
    head?: {
      title?: string;
      reportDateTime?: string;
      targetDateTime?: string;
      eventId?: string;
      serial?: string;
      infoType?: string;
      infoKind?: string;
      headline?: { text?: string };
    };
  };
  format?: string;
  compression?: string | null;
  encoding?: string;
  body?: string;
}

export interface DmdataParsedResult {
  kind: "eew" | "quake";
  event: QuakeEvent;
}

function asArr<T>(v: T | T[] | undefined | null): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function numVal(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    if ("value" in obj) return numVal(obj.value);
    return null;
  }
  const s = String(v).trim().replace(/[NSEW]/gi, "");
  if (!s) return null;
  const x = Number(s);
  return Number.isFinite(x) ? x : null;
}

function dmdataScaleValue(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    if ("to" in obj || "from" in obj) {
      const toRaw = obj.to;
      if (toRaw === "over" || toRaw === "程度以上" || toRaw === 99) {
        return dmdataScaleValue(obj.from);
      }
      return dmdataScaleValue(toRaw ?? obj.from);
    }
    if ("value" in obj) return dmdataScaleValue(obj.value);
  }
  const normalized = String(v)
    .normalize("NFKC")
    .trim()
    .replace(/[−ー－]/g, "-")
    .replace(/震度/g, "");
  if (!normalized || normalized === "不明" || normalized === "over") return null;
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
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return n >= 10 ? n : n >= 1 && n <= 4 ? n * 10 : null;
}

function parseCoordString(cod: unknown): { lat: number | null; lon: number | null; depth: number | null } {
  if (!cod || typeof cod !== "string") return { lat: null, lon: null, depth: null };
  const m = cod.trim().match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:([+-]\d+(?:\.\d+)?))?/);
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

function parseHypoCoords(hypo: Record<string, any> | undefined | null): {
  lat: number | null;
  lon: number | null;
  depth: number | null;
} {
  if (!hypo || typeof hypo !== "object") return { lat: null, lon: null, depth: null };
  const coord = hypo.coordinate;
  if (typeof coord === "string") {
    return parseCoordString(coord);
  }
  const cObj = coord && typeof coord === "object" ? coord : hypo;
  const lat = numVal(cObj.latitude ?? cObj.lat);
  const lon = numVal(cObj.longitude ?? cObj.lon ?? cObj.lng);
  let depth = numVal(cObj.depth ?? hypo.depth);
  if (depth !== null) {
    const depCond = String(cObj.depth?.condition ?? hypo.depth?.condition ?? "");
    if (depCond.includes("不明") || depth < 0) depth = null;
  }
  const bothZero = lat === 0 && lon === 0;
  return {
    lat: lat !== null && Math.abs(lat) <= 90 && !bothZero ? lat : null,
    lon: lon !== null && Math.abs(lon) <= 180 && !bothZero ? lon : null,
    depth: depth !== null && depth >= 0 ? Math.floor(depth) : null,
  };
}

function parseDmdataTsunami(text: string, codes: unknown): {
  domesticTsunami: "None" | "Checking" | "NonEffective" | "Watch" | "Warning" | "Unknown";
  tsunamiNotice: string;
  tsunamiCancelled?: boolean;
} {
  const txt = String(text || "").trim();
  const codeList = asArr(codes)
    .flatMap((c) => String(c || "").trim().split(/\s+/))
    .filter(Boolean);
  const { activeText, hasFullCancelClause, hasNegatedOrPartialCancel, hasActiveHazard } =
    analyzeTsunamiText(txt);
  // Hazard codes (0211-0214) are authoritative: body text must never
  // invalidate them. Only a full-cancel code (0215) or a genuine
  // full-cancel clause with no hazard code may yield None.
  const hasHazardCode = ["0211", "0212", "0213", "0214"].some((code) =>
    codeList.includes(code)
  );
  const hasExplicitCancel =
    !hasHazardCode &&
    hasFullCancelClause &&
    !hasActiveHazard &&
    !hasNegatedOrPartialCancel;

  if (activeText.includes("大津波警報")) {
    return { domesticTsunami: "Warning", tsunamiNotice: "大津波警報を発表中" };
  }
  if (
    activeText.includes("津波警報") ||
    (codeList.includes("0211") || codeList.includes("0212"))
  ) {
    return { domesticTsunami: "Warning", tsunamiNotice: "津波警報を発表中" };
  }
  if (activeText.includes("津波注意報") || codeList.includes("0213")) {
    return { domesticTsunami: "Watch", tsunamiNotice: "津波注意報を発表中" };
  }
  if (activeText.includes("若干の海面変動") || codeList.includes("0214")) {
    return { domesticTsunami: "NonEffective", tsunamiNotice: "若干の海面変動あり（被害の心配なし）" };
  }
  if (hasNegatedOrPartialCancel) {
    return { domesticTsunami: "Unknown", tsunamiNotice: txt ? txt.split("\n")[0].slice(0, 40) : "" };
  }
  if (
    hasExplicitCancel ||
    (!hasHazardCode && codeList.includes("0215")) ||
    txt.includes("津波の心配はありません") ||
    txt.includes("津波の心配なし")
  ) {
    return {
      domesticTsunami: "None",
      tsunamiNotice: "津波の心配なし",
      // 0215 is the structured full-cancel code: treat it like an
      // explicit textual cancellation so the banner/sound are cleared.
      ...(hasExplicitCancel || (!hasHazardCode && codeList.includes("0215"))
        ? { tsunamiCancelled: true }
        : {}),
    };
  }
  if (txt.includes("調査中") || txt.includes("津波の有無")) {
    return { domesticTsunami: "Checking", tsunamiNotice: "津波の有無を調査中" };
  }
  return { domesticTsunami: "Unknown", tsunamiNotice: txt ? txt.split("\n")[0].slice(0, 40) : "" };
}

function isDmdataTraining(envelope: DmdataEnvelope, bodyObj?: Record<string, any> | null): boolean {
  if (envelope.head?.test === true) return true;
  const ctrlStatus = String(
    envelope.xmlReport?.control?.status || bodyObj?.control?.status || bodyObj?.status || ""
  );
  const title = String(
    envelope.xmlReport?.head?.title ||
      envelope.xmlReport?.control?.title ||
      bodyObj?.title ||
      ""
  );
  const infoType = String(envelope.xmlReport?.head?.infoType || bodyObj?.infoType || "");
  return /訓練|試験|テスト/.test(`${ctrlStatus} ${title} ${infoType}`);
}

export function parseDmdataJsonBody(
  envelope: DmdataEnvelope,
  bodyObj: Record<string, any>,
  stationsData: DmdataStationLookup | null = null,
  receivedAtMs = Date.now()
): DmdataParsedResult | null {
  if (!bodyObj || typeof bodyObj !== "object" || Array.isArray(bodyObj)) return null;
  if (isDmdataTraining(envelope, bodyObj)) return null;

  const schemaType = String(bodyObj.schema?.type || "");
  const headType = String(envelope.head?.type || "");
  const classification = String(envelope.classification || "");
  const xmlHead = envelope.xmlReport?.head || {};

  const isEew =
    schemaType === "eew-information" ||
    headType === "VXSE44" || headType === "VXSE45" ||
    classification.startsWith("eew.");

  const rawEventId = String(bodyObj.eventId || xmlHead.eventId || "").trim();
  const serialRaw = bodyObj.serialNo ?? bodyObj.serial ?? xmlHead.serial ?? "";
  const serial = serialRaw !== undefined && serialRaw !== null && String(serialRaw).trim() !== ""
    ? String(serialRaw).trim()
    : undefined;
  const rawInfoType = String(bodyObj.infoType || xmlHead.infoType || "発表").trim();
  const isCancel = Boolean(
    bodyObj.isCanceled ||
      bodyObj.isCancelled ||
      rawInfoType.includes("取消")
  );
  const isCorrection = rawInfoType.includes("訂正");
  const infoType = isCancel ? "cancel" : isCorrection ? "correction" : "normal";

  const reportTime = String(
    bodyObj.reportDateTime ||
      xmlHead.reportDateTime ||
      envelope.head?.time ||
      new Date(receivedAtMs).toISOString()
  );
  const eq = bodyObj.earthquake && typeof bodyObj.earthquake === "object" ? bodyObj.earthquake : {};
  const originTime = String(
    eq.originTime ||
      bodyObj.originTime ||
      xmlHead.targetDateTime ||
      reportTime
  );
  const hypoRaw = eq.hypocenter && typeof eq.hypocenter === "object" ? eq.hypocenter : {};
  const coords = parseHypoCoords(hypoRaw);
  const magRaw = numVal(eq.magnitude ?? bodyObj.magnitude);
  const magCond = String(eq.magnitude?.condition ?? "");
  const mag =
    magRaw !== null && Number.isFinite(magRaw) && magRaw >= 0 && !magCond.includes("不明")
      ? magRaw
      : null;

  if (isEew) {
    const condition = String(eq.condition || "");
    const isWarning = Boolean(
      bodyObj.isWarning === true ||
        bodyObj.isWarn === true ||
        String(xmlHead.title || "").includes("警報")
    );
    const isFinal = Boolean(bodyObj.isLastInfo || bodyObj.isFinal);
    const isPlum = Boolean(bodyObj.isPlum || /PLUM|レベル法/.test(condition));
    const isAssumption = Boolean(
      bodyObj.isAssumption ||
        /仮定|PLUM|レベル法/.test(condition) ||
        (mag !== null && mag <= 1.0 && !isCancel)
    );

    const acc = hypoRaw.accuracy || eq.accuracy || bodyObj.accuracy || {};
    const epRankRaw = Array.isArray(acc.epicenters) ? acc.epicenters[0] : acc.epicenter;
    const epRank = numVal(epRankRaw);
    const detectedStationsDirect = numVal(
      bodyObj.detectedStations ?? acc.stations ?? acc.numberOfStations
    );
    const explicitOnePoint =
      bodyObj.is_one_point === true || bodyObj.isOnePoint === true
        ? true
        : bodyObj.is_one_point === false || bodyObj.isOnePoint === false
          ? false
          : null;

    let isOnePoint = false;
    if (detectedStationsDirect !== null) {
      isOnePoint = detectedStationsDirect === 1;
    } else if (explicitOnePoint !== null) {
      isOnePoint = explicitOnePoint;
    } else if (epRank !== null && epRank >= 2 && epRank <= 8) {
      isOnePoint = false;
    } else if (epRank === 1 || epRank === 9 || isAssumption || isPlum) {
      isOnePoint = true;
    }
    const detectedStations =
      detectedStationsDirect !== null
        ? Math.floor(detectedStationsDirect)
        : epRank === 1
          ? 1
          : epRank === 2
            ? 2
            : epRank === 3
              ? 3
              : epRank === 4
                ? 5
                : null;

    const forecastMaxInt = dmdataScaleValue(bodyObj.intensity?.forecastMaxInt);
    const rawAreas = asArr<Record<string, any>>(
      bodyObj.intensity?.regions || bodyObj.intensity?.areas || bodyObj.areas
    );
    const areas = rawAreas
      .map((r) => {
        const name = String(r.name || r.area || "").trim();
        const code = String(r.code || r.areaCode || "").trim() || undefined;
        const rawFrom = r.forecastMaxInt?.from ?? r.scaleFrom ?? r.maxScale;
        const rawTo = r.forecastMaxInt?.to ?? r.scaleTo;
        const sFrom = dmdataScaleValue(rawFrom);
        const sTo =
          rawTo === "over" || rawTo === "程度以上" || rawTo === 99
            ? 99
            : dmdataScaleValue(rawTo);
        if (!name && !code) return null;
        return {
          code,
          areaCode: code,
          name,
          kindCode: r.kind?.code ? String(r.kind.code) : undefined,
          scaleFrom: sFrom,
          scaleTo: sTo === 99 ? sFrom : sTo ?? sFrom,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    let computedMax = forecastMaxInt ?? -1;
    for (const a of areas) {
      const s = a.scaleTo ?? a.scaleFrom ?? -1;
      if (typeof s === "number" && s > computedMax) computedMax = s;
    }

    const effectiveMag = isAssumption && mag !== null && mag <= 1.0 ? null : mag;
    const effectiveDep =
      coords.depth !== null && coords.depth > 0
        ? coords.depth
        : isAssumption
          ? 10
          : coords.depth;

    const hypo: QuakeHypocenter = {
      name: String(hypoRaw.name || (isCancel ? "EEW取消" : "震源情報")),
      code: hypoRaw.code ? String(hypoRaw.code) : undefined,
      latitude: coords.lat,
      longitude: coords.lon,
      depth: effectiveDep,
      magnitude: effectiveMag,
    };

    const ev: QuakeEvent = {
      id: `DMDATA_${rawEventId || originTime}_${serial || envelope.id || receivedAtMs}`,
      code: 556,
      source: "DMDATA",
      receivedVia: "DMDATA.JP",
      firstReceivedAt: receivedAtMs,
      eventId: rawEventId || undefined,
      serial,
      infoType,
      time: reportTime,
      cancelled: isCancel,
      isWarn: !isCancel && !isOnePoint && isWarning,
      isFinal,
      isAssumption,
      isOnePoint: !isCancel && isOnePoint,
      accuracyEpicenterRank: epRank,
      detectedStations,
      eewAnnouncementType: isCancel ? "cancel" : !isOnePoint && isWarning ? "warning" : "forecast",
      issue: {
        type: "EEW",
        time: reportTime,
        serial,
        eventId: rawEventId || undefined,
        isFinal,
        correct: isCorrection,
        infoType: rawInfoType,
        source: "DMDATA.JP",
      },
      earthquake: {
        time: originTime,
        originTime,
        maxScale: computedMax,
        condition: condition || undefined,
        hypocenter: hypo,
      },
      areas,
    };
    return { kind: "eew", event: ev };
  }

  // Confirmed earthquake information (VXSE51 / VXSE52 / VXSE53 / earthquake-information)
  if (
    schemaType === "earthquake-information" ||
    headType === "VXSE51" ||
    headType === "VXSE52" ||
    headType === "VXSE53" ||
    classification === "telegram.earthquake"
  ) {
    const title = String(xmlHead.title || bodyObj.title || "");
    const issueType: NonNullable<QuakeEvent["issue"]>["type"] =
      headType === "VXSE51" || title.includes("震度速報")
        ? "ScalePrompt"
        : headType === "VXSE52" || title.includes("震源に関する")
          ? "Destination"
          : title.includes("遠地")
            ? "Foreign"
            : "DetailScale";

    const areaMap = new Map<string, DmdataCentroidLike>();
    const cityMap = new Map<string, DmdataCentroidLike>();
    const stByCode = new Map<string, DmdataStationLike>();
    const stByName = new Map<string, DmdataStationLike>();
    if (stationsData) {
      for (const a of stationsData.areaCentroids) {
        if (a.code) areaMap.set(a.code, a);
        if (a.name) areaMap.set(a.name, a);
      }
      for (const c of stationsData.cityCentroids) {
        if (c.code) cityMap.set(c.code, c);
      }
      for (const s of stationsData.stations) {
        if (s.code) stByCode.set(s.code, s);
        if (s.name) stByName.set(s.name, s);
      }
    }

    const intObj = bodyObj.intensity && typeof bodyObj.intensity === "object" ? bodyObj.intensity : {};
    let maxScale = dmdataScaleValue(intObj.maxInt) ?? -1;
    const points: QuakePoint[] = [];

    const stationsArr = asArr<Record<string, any>>(intObj.stations);
    const citiesArr = asArr<Record<string, any>>(intObj.cities);
    const regionsArr = asArr<Record<string, any>>(intObj.regions);
    const prefsArr = asArr<Record<string, any>>(intObj.prefectures);
    const prefNameByCode = new Map<string, string>();
    for (const p of prefsArr) {
      if (p?.code && p?.name) prefNameByCode.set(String(p.code), String(p.name));
    }

    if (issueType === "ScalePrompt" || (stationsArr.length === 0 && citiesArr.length === 0 && regionsArr.length > 0)) {
      for (const r of regionsArr) {
        const name = String(r?.name || "").trim();
        const code = String(r?.code || "").trim();
        const sc = dmdataScaleValue(r?.maxInt ?? r?.int);
        if (!name || sc === null) continue;
        if (sc > maxScale) maxScale = sc;
        const c = areaMap.get(code) || areaMap.get(name);
        const prefName = code.length >= 2 ? prefNameByCode.get(code.slice(0, 2)) || "" : "";
        points.push({
          pref: String(r?.prefecture?.name || prefName || ""),
          area: name,
          areaCode: code || undefined,
          addr: name,
          scale: sc,
          latitude: c ? c.lat : null,
          longitude: c ? c.lon : null,
          isArea: true,
        });
      }
    } else if (stationsArr.length > 0) {
      for (const st of stationsArr) {
        const name = String(st?.name || "").trim();
        const code = String(st?.code || "").trim();
        const sc = dmdataScaleValue(st?.maxInt ?? st?.int);
        if (!name || sc === null) continue;
        if (sc > maxScale) maxScale = sc;
        const dict = (code && stByCode.get(code)) || stByName.get(name);
        points.push({
          pref: String(st?.prefecture?.name || dict?.pref || ""),
          city: String(st?.city?.name || dict?.city || ""),
          area: String(st?.region?.name || dict?.areaName || ""),
          areaCode: String(st?.region?.code || dict?.areaCode || "") || undefined,
          addr: name,
          stationCode: code || undefined,
          scale: sc,
          latitude: dict ? dict.lat : null,
          longitude: dict ? dict.lon : null,
          isArea: false,
        });
      }
    } else if (citiesArr.length > 0) {
      for (const ct of citiesArr) {
        const name = String(ct?.name || "").trim();
        const code = String(ct?.code || "").trim();
        const sc = dmdataScaleValue(ct?.maxInt ?? ct?.int);
        if (!name || sc === null) continue;
        if (sc > maxScale) maxScale = sc;
        const c = cityMap.get(code);
        points.push({
          pref: String(ct?.prefecture?.name || c?.pref || ""),
          city: name,
          addr: name,
          cityCode: code || undefined,
          areaCode: resolveJmaAreaCodeForMunicipality(code) || resolveJmaAreaCodeForMunicipality(name) || undefined,
          pointKind: "city" as const,
          scale: sc,
          latitude: c ? c.lat : null,
          longitude: c ? c.lon : null,
          isArea: false,
        });
      }
    }

    const forecastRaw = bodyObj.comments?.forecast;
    const forecastList = Array.isArray(forecastRaw)
      ? forecastRaw
      : forecastRaw && typeof forecastRaw === "object"
        ? [forecastRaw]
        : [];
    const forecastText = forecastList
      .map((c: any) => String(c?.text || ""))
      .filter(Boolean)
      .join("\n");
    const forecastCodes = forecastList.flatMap((c: any) =>
      Array.isArray(c?.codes) ? c.codes : c?.code !== undefined ? [c.code] : []
    );
    const tsunami = parseDmdataTsunami(forecastText, forecastCodes);

    const ev: QuakeEvent = {
      id: `DMDATA_${rawEventId || reportTime}_${issueType}_${serial || "1"}`,
      code: 551,
      source: "DMDATA",
      receivedVia: "DMDATA.JP",
      firstReceivedAt: receivedAtMs,
      eventId: rawEventId || undefined,
      serial,
      infoType,
      cancelled: isCancel || undefined,
      time: reportTime,
      issue: {
        type: issueType,
        time: reportTime,
        source: "DMDATA.JP",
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
          name: String(
            hypoRaw.name || (issueType === "ScalePrompt" ? "震度速報（震源調査中）" : "震源情報")
          ),
          code: hypoRaw.code ? String(hypoRaw.code) : undefined,
          latitude: coords.lat,
          longitude: coords.lon,
          depth: coords.depth,
          magnitude: mag,
        },
      },
      points,
    };
    return { kind: "quake", event: ev };
  }

  return null;
}

function xmlTagText(block: string, tag: string): string {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, "i");
  const m = block.match(re);
  return m ? m[1].trim() : "";
}

function xmlTagAttr(block: string, tag: string, attr: string): string {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}[^>]*\\b${attr}=["']([^"']*)["'][^>]*>`, "i");
  const m = block.match(re);
  return m ? m[1].trim() : "";
}

function xmlBlocks(block: string, tag: string): string[] {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/(?:[\\w-]+:)?${tag}>`, "gi");
  return block.match(re) || [];
}

export function parseDmdataXmlBody(
  envelope: DmdataEnvelope,
  xmlText: string,
  stationsData: DmdataStationLookup | null = null,
  receivedAtMs = Date.now()
): DmdataParsedResult | null {
  if (!xmlText || typeof xmlText !== "string") return null;
  const control = xmlTagText(xmlText, "Control");
  const head = xmlTagText(xmlText, "Head");
  const body = xmlTagText(xmlText, "Body");
  if (!body) return null;

  const ctrlStatus = xmlTagText(control, "Status");
  const title = xmlTagText(head, "Title") || xmlTagText(control, "Title");
  const rawInfoType = xmlTagText(head, "InfoType") || "発表";
  if (
    envelope.head?.test === true ||
    /訓練|試験|テスト/.test(`${ctrlStatus} ${title} ${rawInfoType}`)
  ) {
    return null;
  }

  const headType = String(envelope.head?.type || "");
  const classification = String(envelope.classification || "");
  const isEew =
    headType === "VXSE44" || headType === "VXSE45" ||
    classification.startsWith("eew.") ||
    title.includes("緊急地震速報");

  const rawEventId = xmlTagText(head, "EventID") || String(envelope.xmlReport?.head?.eventId || "");
  const serial = xmlTagText(head, "Serial") || String(envelope.xmlReport?.head?.serial || "") || undefined;
  const reportTime =
    xmlTagText(head, "ReportDateTime") ||
    String(envelope.xmlReport?.head?.reportDateTime || envelope.head?.time || new Date(receivedAtMs).toISOString());
  const isCancel = rawInfoType.includes("取消");
  const isCorrection = rawInfoType.includes("訂正");
  const infoType = isCancel ? "cancel" : isCorrection ? "correction" : "normal";

  const eqBlock = xmlTagText(body, "Earthquake");
  const originTime = xmlTagText(eqBlock, "OriginTime") || xmlTagText(head, "TargetDateTime") || reportTime;
  const hypoArea = xmlTagText(xmlTagText(eqBlock, "Hypocenter"), "Area") || xmlTagText(eqBlock, "Hypocenter");
  const coordStr = xmlTagText(hypoArea, "Coordinate");
  const coords = parseCoordString(coordStr);
  const hypoName = xmlTagText(hypoArea, "Name");
  const hypoCode = xmlTagText(hypoArea, "Code");
  const magRaw = numVal(xmlTagText(eqBlock, "Magnitude"));
  const magCond = xmlTagAttr(eqBlock, "Magnitude", "condition");
  const mag = magRaw !== null && !magCond.includes("不明") && magRaw >= 0 ? magRaw : null;

  if (isEew) {
    const accuracyBlock = xmlTagText(hypoArea, "Accuracy");
    const epRank = numVal(xmlTagAttr(accuracyBlock, "Epicenter", "rank"));
    const condition = xmlTagText(eqBlock, "Condition");
    const forecastBlock = xmlTagText(body, "Forecast");
    const isWarning =
      title.includes("警報") ||
      /<Kind>[\s\S]*?<Code>(?:10|11)<\/Code>/i.test(forecastBlock);
    const isFinal =
      xmlTagText(body, "LastInfo") !== "" ||
      /<(?:[\w-]+:)?LastInfo\b/i.test(body) ||
      /<Name>最終報<\/Name>/i.test(body) ||
      xmlTagText(head, "InfoKind").includes("最終");
    const isAssumption = /仮定|PLUM|レベル法/.test(condition) || (mag !== null && mag <= 1.0 && !isCancel);
    const isOnePoint =
      epRank !== null && epRank >= 2 && epRank <= 8
        ? false
        : epRank === 1 || epRank === 9 || isAssumption;
    const detectedStations =
      epRank === 1 ? 1 : epRank === 2 ? 2 : epRank === 3 ? 3 : epRank === 4 ? 5 : null;

    const forecastIntBlock = xmlTagText(forecastBlock, "ForecastInt");
    const forecastMaxInt = dmdataScaleValue({
      from: xmlTagText(forecastIntBlock, "From"),
      to: xmlTagText(forecastIntBlock, "To"),
    });
    const areas = xmlBlocks(forecastBlock, "Pref")
      .flatMap((p) => xmlBlocks(p, "Area"))
      .map((a) => {
        const name = xmlTagText(a, "Name");
        const code = xmlTagText(a, "Code") || undefined;
        const kindCode = xmlTagText(xmlTagText(a, "Kind"), "Code") || undefined;
        const fInt = xmlTagText(a, "ForecastInt");
        const fromStr = xmlTagText(fInt, "From");
        const toStr = xmlTagText(fInt, "To");
        const sFrom = dmdataScaleValue(fromStr);
        const sTo = toStr === "over" || toStr === "程度以上" ? sFrom : dmdataScaleValue(toStr);
        if (!name && !code) return null;
        return {
          code,
          areaCode: code,
          name,
          kindCode,
          scaleFrom: sFrom,
          scaleTo: sTo ?? sFrom,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    let maxScale = forecastMaxInt ?? -1;
    for (const a of areas) {
      const s = a.scaleTo ?? a.scaleFrom ?? -1;
      if (typeof s === "number" && s > maxScale) maxScale = s;
    }

    const effectiveMag = isAssumption && mag !== null && mag <= 1.0 ? null : mag;
    const effectiveDep =
      coords.depth !== null && coords.depth > 0 ? coords.depth : isAssumption ? 10 : coords.depth;

    return {
      kind: "eew",
      event: {
        id: `DMDATA_${rawEventId || originTime}_${serial || envelope.id || receivedAtMs}`,
        code: 556,
        source: "DMDATA",
        receivedVia: "DMDATA.JP",
        firstReceivedAt: receivedAtMs,
        eventId: rawEventId || undefined,
        serial,
        infoType,
        time: reportTime,
        cancelled: isCancel,
        isWarn: !isCancel && !isOnePoint && isWarning,
        isFinal,
        isAssumption,
        isOnePoint: !isCancel && isOnePoint,
        accuracyEpicenterRank: epRank,
        detectedStations,
        eewAnnouncementType: isCancel ? "cancel" : !isOnePoint && isWarning ? "warning" : "forecast",
        issue: {
          type: "EEW",
          time: reportTime,
          serial,
          eventId: rawEventId || undefined,
          isFinal,
          correct: isCorrection,
          infoType: rawInfoType,
          source: "DMDATA.JP",
        },
        earthquake: {
          time: originTime,
          originTime,
          maxScale,
          condition: condition || undefined,
          hypocenter: {
            name: hypoName || (isCancel ? "EEW取消" : "震源情報"),
            code: hypoCode || undefined,
            latitude: coords.lat,
            longitude: coords.lon,
            depth: effectiveDep,
            magnitude: effectiveMag,
          },
        },
        areas,
      },
    };
  }

  // Confirmed XML (VXSE51 / 52 / 53)
  const issueType: NonNullable<QuakeEvent["issue"]>["type"] =
    headType === "VXSE51" || title.includes("震度速報")
      ? "ScalePrompt"
      : headType === "VXSE52" || title.includes("震源に関する")
        ? "Destination"
        : title.includes("遠地")
          ? "Foreign"
          : "DetailScale";

  const obsBlock = xmlTagText(xmlTagText(body, "Intensity"), "Observation");
  let maxScale = dmdataScaleValue(xmlTagText(obsBlock, "MaxInt")) ?? -1;
  const points: QuakePoint[] = [];

  const areaMap = new Map<string, DmdataCentroidLike>();
  const stByCode = new Map<string, DmdataStationLike>();
  if (stationsData) {
    for (const a of stationsData.areaCentroids) {
      if (a.code) areaMap.set(a.code, a);
      if (a.name) areaMap.set(a.name, a);
    }
    for (const s of stationsData.stations) {
      if (s.code) stByCode.set(s.code, s);
    }
  }

  for (const prefBlk of xmlBlocks(obsBlock, "Pref")) {
    const prefName = xmlTagText(prefBlk, "Name");
    for (const areaBlk of xmlBlocks(prefBlk, "Area")) {
      const areaName = xmlTagText(areaBlk, "Name");
      const areaCode = xmlTagText(areaBlk, "Code");
      const areaScale = dmdataScaleValue(xmlTagText(areaBlk, "MaxInt"));
      const cityBlocks = xmlBlocks(areaBlk, "City");
      if (issueType === "ScalePrompt" || cityBlocks.length === 0) {
        if (areaName && areaScale !== null) {
          if (areaScale > maxScale) maxScale = areaScale;
          const c = areaMap.get(areaCode) || areaMap.get(areaName);
          points.push({
            pref: prefName,
            area: areaName,
            areaCode: areaCode || undefined,
            addr: areaName,
            scale: areaScale,
            latitude: c ? c.lat : null,
            longitude: c ? c.lon : null,
            isArea: true,
          });
        }
        continue;
      }
      for (const cityBlk of cityBlocks) {
        const cityName = xmlTagText(cityBlk, "Name");
        const cityScale = dmdataScaleValue(xmlTagText(cityBlk, "MaxInt"));
        const stBlocks = xmlBlocks(cityBlk, "IntensityStation");
        for (const stBlk of stBlocks) {
          const stName = xmlTagText(stBlk, "Name") || cityName;
          const stCode = xmlTagText(stBlk, "Code");
          const stScale = dmdataScaleValue(xmlTagText(stBlk, "Int")) ?? cityScale;
          if (!stName || stScale === null) continue;
          if (stScale > maxScale) maxScale = stScale;
          const dict = stCode ? stByCode.get(stCode) : undefined;
          const latlon = parseCoordString(xmlTagText(stBlk, "latlon") || xmlTagText(stBlk, "LatLon"));
          const cityCode = xmlTagText(cityBlk, "Code") || undefined;
          points.push({
            pref: prefName,
            city: cityName,
            cityCode,
            pointKind: "station" as const,
            area: areaName,
            areaCode: resolveJmaMunicipalityByCode(cityCode)?.areaCode || areaCode || undefined,
            addr: stName,
            stationCode: stCode || undefined,
            scale: stScale,
            latitude: latlon.lat ?? (dict ? dict.lat : null),
            longitude: latlon.lon ?? (dict ? dict.lon : null),
            isArea: false,
          });
        }
      }
    }
  }

  const commentsBlock = xmlTagText(body, "Comments");
  const forecastBlocks = xmlBlocks(commentsBlock, "ForecastComment");
  const forecastText = forecastBlocks
    .map((fc) => xmlTagText(fc, "Text"))
    .filter(Boolean)
    .join("\n");
  const forecastCodes = forecastBlocks.flatMap((fc) =>
    [xmlTagAttr(fc, "ForecastComment", "code"), xmlTagText(fc, "Code")].filter(Boolean)
  );
  const tsunami = parseDmdataTsunami(forecastText, forecastCodes);

  return {
    kind: "quake",
    event: {
      id: `DMDATA_${rawEventId || reportTime}_${issueType}_${serial || "1"}`,
      code: 551,
      source: "DMDATA",
      receivedVia: "DMDATA.JP",
      firstReceivedAt: receivedAtMs,
      eventId: rawEventId || undefined,
      serial,
      infoType,
      cancelled: isCancel || undefined,
      time: reportTime,
      issue: {
        type: issueType,
        time: reportTime,
        source: "DMDATA.JP",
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
          name:
            hypoName ||
            (issueType === "ScalePrompt" ? "震度速報（震源調査中）" : "震源情報"),
          code: hypoCode || undefined,
          latitude: coords.lat,
          longitude: coords.lon,
          depth: coords.depth,
          magnitude: mag,
        },
      },
      points,
    },
  };
}
