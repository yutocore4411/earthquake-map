import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";

import {
  parseDmdataJsonBody,
  parseDmdataXmlBody,
  type DmdataEnvelope,
  type DmdataStationLookup,
} from "../src/utils/dmdataParser.ts";
import {
  createEventStore,
  detectEewAccuracyInfo,
  ingestIntoEventStore,
  normalizeP2pEvent,
} from "../src/utils/eventManager.ts";
import {
  areSameEarthquake,
  evaluateLiveEewActivation,
  ingestEewEntry,
  mergeConfirmedEvents,
  normalizeWolfxEEW,
} from "../src/utils/quakeUtils.ts";

const SAMPLE_LOOKUP: DmdataStationLookup = {
  stations: [
    {
      code: "1310100",
      name: "東京千代田区大手町",
      pref: "東京都",
      city: "千代田区",
      areaCode: "350",
      areaName: "東京都２３区",
      lat: 35.689,
      lon: 139.763,
    },
  ],
  areaCentroids: [
    { code: "350", name: "東京都２３区", pref: "東京都", lat: 35.68, lon: 139.75 },
  ],
  cityCentroids: [],
};

test("DMDATA JSON eew-information: 1-point Report #1 sets isOnePoint=true, Report #2 (rank>=2) clears it", () => {
  const env1: DmdataEnvelope = {
    type: "data",
    id: "dm_1",
    classification: "eew.forecast",
    head: { type: "VXSE45", test: false },
    xmlReport: {
      control: { status: "通常" },
      head: { title: "緊急地震速報（地震動予報）", eventId: "20261207090000", serial: "1", infoType: "発表" },
    },
  };
  const body1 = {
    schema: { type: "eew-information", version: "1.0.0" },
    eventId: "20261207090000",
    serialNo: "1",
    isLastInfo: false,
    isCanceled: false,
    isWarning: false,
    earthquake: {
      originTime: "2026-12-07T09:00:00+09:00",
      hypocenter: {
        name: "東京湾",
        code: "350",
        coordinate: { latitude: { value: "35.6" }, longitude: { value: "139.8" }, depth: { value: "20" } },
        accuracy: { epicenters: ["1", "0"] },
      },
      magnitude: { value: "4.6" },
    },
    intensity: {
      forecastMaxInt: { from: "4", to: "4" },
      regions: [{ code: "350", name: "東京都２３区", forecastMaxInt: { from: "3", to: "4" } }],
    },
  };

  const parsed1 = parseDmdataJsonBody(env1, body1, SAMPLE_LOOKUP, 1000);
  assert.ok(parsed1 && parsed1.kind === "eew");
  assert.equal(parsed1.event.source, "DMDATA");
  assert.equal(parsed1.event.isOnePoint, true);
  assert.equal(parsed1.event.isWarn, false);
  assert.equal(parsed1.event.earthquake?.hypocenter?.depth, 20);
  assert.equal(parsed1.event.earthquake?.hypocenter?.magnitude, 4.6);

  // Report #2 upgrades to 3+ points (rank "3") -> isOnePoint immediately becomes false
  const body2 = {
    ...body1,
    serialNo: "2",
    isWarning: true,
    earthquake: {
      ...body1.earthquake,
      hypocenter: {
        ...body1.earthquake.hypocenter,
        accuracy: { epicenters: ["3", "2"] },
      },
      magnitude: { value: "5.8" },
    },
    intensity: {
      forecastMaxInt: { from: "5-", to: "5+" },
      regions: [{ code: "350", name: "東京都２３区", forecastMaxInt: { from: "5-", to: "5+" } }],
    },
  };
  const parsed2 = parseDmdataJsonBody({ ...env1, id: "dm_2" }, body2, SAMPLE_LOOKUP, 2500);
  assert.ok(parsed2 && parsed2.kind === "eew");
  assert.equal(parsed2.event.isOnePoint, false);
  assert.equal(parsed2.event.isWarn, true);
});

test("DMDATA XML fallback parses EEW and confirmed DetailScale & rejects training telegrams", () => {
  const xmlEew = `<?xml version="1.0" encoding="UTF-8"?>
  <Report>
    <Control><Title>緊急地震速報（予報）</Title><Status>通常</Status></Control>
    <Head><Title>緊急地震速報（予報）</Title><ReportDateTime>2026-12-07T09:05:00+09:00</ReportDateTime><EventID>20261207090500</EventID><Serial>1</Serial><InfoType>発表</InfoType></Head>
    <Body>
      <Earthquake>
        <OriginTime>2026-12-07T09:04:55+09:00</OriginTime>
        <Hypocenter><Area><Name>千葉県北西部</Name><Code>341</Code><Coordinate>+35.7+140.1-50000/</Coordinate><Accuracy><Epicenter rank="1" rank2="1">IPF法(1点)</Epicenter></Accuracy></Area></Hypocenter>
        <Magnitude>4.2</Magnitude>
      </Earthquake>
      <Intensity><Forecast><ForecastInt><From>3</From><To>4</To></ForecastInt><Pref><Area><Name>千葉県北西部</Name><Code>341</Code><ForecastInt><From>3</From><To>4</To></ForecastInt></Area></Pref></Forecast></Intensity>
    </Body>
  </Report>`;

  const resEew = parseDmdataXmlBody(
    { type: "data", head: { type: "VXSE45", test: false }, classification: "eew.forecast" },
    xmlEew,
    SAMPLE_LOOKUP
  );
  assert.ok(resEew && resEew.kind === "eew");
  assert.equal(resEew.event.isOnePoint, true);
  assert.equal(resEew.event.earthquake?.hypocenter?.depth, 50);

  const xmlTraining = xmlEew.replace("<Status>通常</Status>", "<Status>訓練</Status>");
  const resTraining = parseDmdataXmlBody(
    { type: "data", head: { type: "VXSE45", test: false }, classification: "eew.forecast" },
    xmlTraining,
    SAMPLE_LOOKUP
  );
  assert.equal(resTraining, null);

  const xmlDetail = `<?xml version="1.0" encoding="UTF-8"?>
  <Report>
    <Control><Title>震源・震度に関する情報</Title><Status>通常</Status></Control>
    <Head><Title>震源・震度に関する情報</Title><ReportDateTime>2026-12-07T09:07:00+09:00</ReportDateTime><EventID>20261207090500</EventID><Serial>1</Serial><InfoType>発表</InfoType></Head>
    <Body>
      <Earthquake>
        <OriginTime>2026-12-07T09:04:55+09:00</OriginTime>
        <Hypocenter><Area><Name>千葉県北西部</Name><Code>341</Code><Coordinate>+35.7+140.1-50000/</Coordinate></Area></Hypocenter>
        <Magnitude>4.5</Magnitude>
      </Earthquake>
      <Intensity><Observation><MaxInt>4</MaxInt><Pref><Name>東京都</Name><Area><Name>東京都２３区</Name><Code>350</Code><MaxInt>4</MaxInt><City><Name>千代田区</Name><MaxInt>4</MaxInt><IntensityStation><Name>東京千代田区大手町</Name><Code>1310100</Code><Int>4</Int></IntensityStation></City></Area></Pref></Observation></Intensity>
      <Comments><ForecastComment code="0215"><Text>この地震による津波の心配はありません。</Text></ForecastComment></Comments>
    </Body>
  </Report>`;
  const resDetail = parseDmdataXmlBody(
    { type: "data", head: { type: "VXSE53", test: false }, classification: "telegram.earthquake" },
    xmlDetail,
    SAMPLE_LOOKUP
  );
  assert.ok(resDetail && resDetail.kind === "quake");
  assert.equal(resDetail.event.points?.length, 1);
  assert.equal(resDetail.event.points?.[0]?.latitude, 35.689);
  assert.equal(resDetail.event.earthquake?.domesticTsunami, "None");
  assert.equal(resDetail.event.earthquake?.tsunamiNotice, "津波の心配なし");
});

test("Multi-source fastest-first + silent enrichment merges depth/mag/areas/stations without replay or duplicate", () => {
  // 1. Wolfx arrives first without areas and with missing depth & dummy M1.0 assumption
  const fastWolfx = normalizeWolfxEEW({
    EventID: "20261207100000",
    Serial: 1,
    OriginTime: "2026/12/07 10:00:00",
    AnnouncedTime: "2026/12/07 10:00:04",
    Hypocenter: "日向灘",
    Latitude: 31.8,
    Longitude: 132.0,
    Depth: -1,
    Magnitude: 1.0,
    MaxIntensity: "4",
    isWarn: false,
    isFinal: false,
    is_one_point: true,
  })!;
  const r1 = ingestEewEntry([], fastWolfx, "WOLFX");
  assert.equal(r1.decision, "activate");
  assert.equal(r1.entry.isOnePoint, true);

  // 2. DMDATA arrives 120ms later for SAME serial 1 with real depth=30, M=5.2, areas, and 2 stations
  const dmdataRich = parseDmdataJsonBody(
    {
      type: "data",
      classification: "eew.forecast",
      head: { type: "VXSE45", test: false },
      xmlReport: { head: { eventId: "20261207100000", serial: "1", infoType: "発表" } },
    },
    {
      schema: { type: "eew-information" },
      eventId: "20261207100000",
      serialNo: "1",
      isWarning: false,
      earthquake: {
        originTime: "2026-12-07T10:00:00+09:00",
        hypocenter: {
          name: "日向灘",
          coordinate: { latitude: { value: "31.8" }, longitude: { value: "132.0" }, depth: { value: "30" } },
          accuracy: { epicenters: ["2", "1"] },
        },
        magnitude: { value: "5.2" },
      },
      intensity: {
        forecastMaxInt: { from: "4", to: "4" },
        regions: [{ code: "760", name: "宮崎県北部平野部", forecastMaxInt: { from: "4", to: "4" } }],
      },
    }
  )!.event;

  const r2 = ingestEewEntry(r1.nextList, dmdataRich, "DMDATA");
  assert.equal(r2.decision, "merge");
  assert.equal(r2.shouldUpgradeWarnSound, false);
  assert.equal(r2.nextList.length, 1);
  assert.equal(r2.entry.source, "HYBRID");
  assert.equal(r2.entry.data.earthquake?.hypocenter?.depth, 30);
  assert.equal(r2.entry.data.earthquake?.hypocenter?.magnitude, 5.2);
  assert.equal(r2.entry.data.areas?.length, 1);
  assert.equal(r2.entry.isOnePoint, false);

  // 3. Confirmed ScalePrompt from DMDATA matches EEW and gets silently enriched by late JMA DetailScale coordinates
  const store = createEventStore();
  ingestIntoEventStore(store, r2.entry.data, "HYBRID", 1000);

  const dmPrompt = parseDmdataJsonBody(
    {
      type: "data",
      classification: "telegram.earthquake",
      head: { type: "VXSE51", test: false },
      xmlReport: { head: { title: "震度速報", eventId: "20261207100000", serial: "1", infoType: "発表" } },
    },
    {
      schema: { type: "earthquake-information" },
      eventId: "20261207100000",
      serialNo: "1",
      earthquake: { originTime: "2026-12-07T10:00:00+09:00" },
      intensity: {
        maxInt: "4",
        regions: [{ code: "760", name: "宮崎県北部平野部", maxInt: "4" }],
      },
    }
  )!.event;

  const conf1 = ingestIntoEventStore(store, dmPrompt, "DMDATA", 2000);
  assert.equal(conf1.record.lifecycleState, "intensity_received");
  assert.equal(areSameEarthquake(r2.entry.data, dmPrompt), true);

  const p2pPromptRicher = normalizeP2pEvent({
    code: 551,
    issue: { type: "ScalePrompt", eventId: "20261207100000", serial: "1", time: "2026/12/07 10:01:30" },
    earthquake: { originTime: "2026/12/07 10:00:00", maxScale: 40 },
    points: [
      { pref: "宮崎県", addr: "宮崎県北部平野部", scale: 40, latitude: 32.5, longitude: 131.6, isArea: true },
    ],
  });
  const merged = mergeConfirmedEvents([dmPrompt], [p2pPromptRicher]);
  assert.equal(merged.newlyAdded.length, 0);
  assert.equal(merged.merged.length, 1);
  assert.equal(merged.merged[0].points?.[0]?.latitude, 32.5);
});

test("detectEewAccuracyInfo clears 1-point when stations>=2 regardless of legacy assumption text", () => {
  const rep1 = detectEewAccuracyInfo({
    is_one_point: true,
    earthquake: { condition: "仮定震源要素" },
  });
  assert.equal(rep1.isOnePoint, true);

  const rep2 = detectEewAccuracyInfo({
    is_one_point: true,
    detectedStations: 3,
    earthquake: { condition: "仮定震源要素" },
  });
  assert.equal(rep2.isOnePoint, false);
});

test("evaluateLiveEewActivation promotes unannounced live EEW while viewing past archive earthquake and blocks stale WS cache", () => {
  // 1. Live EEW seeded silently by background fetchEewHistory, then live WS/HTTP arrives while viewing an archive quake
  const archiveSwitchFromMerge = evaluateLiveEewActivation({
    activateScreen: true,
    decision: "merge",
    storeStatus: "merged",
    serialRegressed: false,
    alreadyAnnouncedGroup: false,
    shouldUpgradeWarnSound: false,
    hasConfirmedForThisEvent: false,
    selectedIsEew: false,
    hasSelectedEvent: true,
    isCancelled: false,
    isRecentForNewActivation: true,
    isRecentForOngoingUpdate: true,
  });
  assert.equal(archiveSwitchFromMerge.shouldDropAsDuplicateOrIgnore, false);
  assert.equal(archiveSwitchFromMerge.shouldSuppressScreenSwitch, false);

  const archiveSwitchFromDuplicate = evaluateLiveEewActivation({
    activateScreen: true,
    decision: "ignore",
    storeStatus: "duplicate",
    serialRegressed: false,
    alreadyAnnouncedGroup: false,
    shouldUpgradeWarnSound: false,
    hasConfirmedForThisEvent: false,
    selectedIsEew: false,
    hasSelectedEvent: true,
    isCancelled: false,
    isRecentForNewActivation: true,
    isRecentForOngoingUpdate: true,
  });
  assert.equal(archiveSwitchFromDuplicate.shouldDropAsDuplicateOrIgnore, false);
  assert.equal(archiveSwitchFromDuplicate.shouldSuppressScreenSwitch, false);

  // 2. Stale old cached EEW pushed by WS onopen (>5min old and never announced) does not hijack screen
  const staleWsCache = evaluateLiveEewActivation({
    activateScreen: true,
    decision: "activate",
    storeStatus: "accepted",
    serialRegressed: false,
    alreadyAnnouncedGroup: false,
    shouldUpgradeWarnSound: false,
    hasConfirmedForThisEvent: false,
    selectedIsEew: false,
    hasSelectedEvent: true,
    isCancelled: false,
    isRecentForNewActivation: false,
    isRecentForOngoingUpdate: false,
  });
  assert.equal(staleWsCache.shouldSuppressScreenSwitch, true);

  // 3. Confirmed quake already present suppresses EEW takeover
  const confirmedAlready = evaluateLiveEewActivation({
    activateScreen: true,
    decision: "activate",
    storeStatus: "accepted",
    serialRegressed: false,
    alreadyAnnouncedGroup: false,
    shouldUpgradeWarnSound: false,
    hasConfirmedForThisEvent: true,
    selectedIsEew: false,
    hasSelectedEvent: true,
    isCancelled: false,
    isRecentForNewActivation: true,
    isRecentForOngoingUpdate: true,
  });
  assert.equal(confirmedAlready.shouldSuppressScreenSwitch, true);
});

test("mergeConfirmedEvents upgrades station coordinates from P2P fallback to JMA without duplicate and honors correction downgrades", () => {
  const p2pDetail = normalizeP2pEvent({
    id: "p2p_detail_1",
    code: 551,
    time: "2026/12/07 12:02:00",
    issue: { type: "DetailScale", time: "2026/12/07 12:02:00", eventId: "20261207120000", serial: "1" },
    earthquake: {
      time: "2026/12/07 12:00:00",
      originTime: "2026/12/07 12:00:00",
      maxScale: 45,
      hypocenter: { name: "東京湾", latitude: 35.6, longitude: 139.8, depth: 20, magnitude: 5.0 },
    },
    points: [
      { pref: "東京都", addr: "東京千代田区大手町", scale: 45, latitude: 35.68, longitude: 139.75, isArea: false },
    ],
  });

  const jmaDetail = {
    id: "jma_detail_1",
    code: 551 as const,
    source: "JMA" as const,
    time: "2026-12-07T12:02:05+09:00",
    eventId: "20261207120000",
    serial: "1",
    infoType: "normal" as const,
    issue: { type: "DetailScale", time: "2026-12-07T12:02:05+09:00", eventId: "20261207120000", serial: "1" },
    earthquake: {
      time: "2026-12-07T12:00:00+09:00",
      originTime: "2026-12-07T12:00:00+09:00",
      maxScale: 45,
      hypocenter: { name: "東京湾", latitude: 35.612, longitude: 139.814, depth: 22, magnitude: 5.1 },
    },
    points: [
      { pref: "東京都", addr: "東京千代田区大手町", scale: 45, latitude: 35.689, longitude: 139.763, isArea: false },
    ],
  };

  const enriched = mergeConfirmedEvents([p2pDetail], [jmaDetail]);
  assert.equal(enriched.newlyAdded.length, 0);
  assert.equal(enriched.merged.length, 1);
  assert.equal(enriched.merged[0].points?.length, 1);
  assert.equal(enriched.merged[0].points?.[0]?.latitude, 35.689);
  assert.equal(enriched.merged[0].points?.[0]?.longitude, 139.763);

  const jmaCorrection = {
    ...jmaDetail,
    id: "jma_detail_corr",
    infoType: "correction" as const,
    issue: {
      ...jmaDetail.issue,
      correct: true,
      infoType: "訂正",
    },
    earthquake: {
      ...jmaDetail.earthquake,
      maxScale: 30,
    },
    points: [
      { pref: "東京都", addr: "東京千代田区大手町", scale: 30, latitude: 35.689, longitude: 139.763, isArea: false },
    ],
  };

  const corrected = mergeConfirmedEvents(enriched.merged, [jmaCorrection]);
  assert.equal(corrected.merged.length, 1);
  assert.equal(corrected.merged[0].earthquake?.maxScale, 30);
  assert.equal(corrected.merged[0].points?.[0]?.scale, 30);
});

