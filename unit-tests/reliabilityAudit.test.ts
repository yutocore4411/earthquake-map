import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";

import {
  applyServerClockSample,
  getServerClockOffsetMs,
  syncServerClock,
} from "../src/utils/clockSync.ts";
import {
  isWithinOneScaleStep,
  matchesLiveEewForConfirmedTransition,
  normalizeJmaEvent,
  normalizeP2pEvent,
} from "../src/utils/eventManager.ts";
import {
  areConfirmedSiblingReports,
  attachGridStationArv,
  buildArvSpatialIndex,
  buildConfirmedSideReports,
  buildEewGroups,
  buildP2pArchiveSearchUrls,
  buildPastEewTimelineSteps,
  buildStationRegistry,
  computeLiveEewExpiresAt,
  computePastEewPhase1TargetElapsed,
  computePastEewTimeline,
  concreteScaleValue,
  consolidateConfirmedHistoryList,
  cullOverlappingScreenLabels,
  detectHypocenterAnomalies,
  eewMaxScale,
  estimateScaleAt,
  filterArchiveEvents,
  findRelatedQuakeInfo,
  formatArrivalCountdownDigital,
  formatEewMaxIntensityText,
  formatJstYmdHm,
  formatQuakeDepthText,
  getWaveCircleEdgeStyle,
  hmOf,
  ingestEewEntry,
  jpDateOf,
  lookupNearestStationArv,
  mergeConfirmedEvents,
  normalizeAndDedupeArchiveEvents,
  normalizeUiTheme,
  normalizeWolfxEEW,
  parseJstTimeMs,
  resolveAdjacentDateStep,
  resolveArrivalHudSeverityTier,
  resolveEewIntensityHypo,
  resolveEewWindowTopTime,
  resolveHudLocationLabel,
  resolveIntensityCircleStyle,
  resolveMapLayerThemeStyles,
  resolvePastEewReplayTargets,
  resolvePointLocationMeta,
  resolvePointPosition,
  sanitizeLoadedEewEntries,
  scaleValue,
  selectNewestEewEntriesForStorage,
  shortOriginTime,
  shouldInterpolateEewGrid,
  shouldShowPromptHypoCard,
  stationHoverIdentityKey,
} from "../src/utils/quakeUtils.ts";
import { SoundController } from "../src/utils/soundManager.ts";

test("Reliability 1: Time formatting helpers never emit NaN/undefined/null strings on invalid input", () => {
  for (const bad of [undefined, null, "", "NaN", "undefined", "null", "不明", "invalid"]) {
    const shortRes = shortOriginTime(bad as string | undefined);
    assert.ok(!shortRes.includes("NaN") && !shortRes.includes("undefined") && !shortRes.includes("null"));
    if (bad !== "invalid") assert.equal(shortRes, "--");

    assert.equal(hmOf(bad as string | undefined), "--:--");
    assert.equal(jpDateOf(bad as string | undefined), "地震情報");
  }

  assert.equal(shortOriginTime("2026/05/01 09:05:12"), "09:05:12");
  assert.equal(hmOf("2026/05/01 9:05:12"), "09:05");
  assert.equal(jpDateOf("2026/05/01 09:05:12"), "2026年5月1日");
});

test("Reliability 2: normalizeWolfxEEW rejects malformed payloads, invalid coords, and null WarnArea entries", () => {
  assert.equal(normalizeWolfxEEW(null), null);
  assert.equal(normalizeWolfxEEW(undefined), null);
  assert.equal(normalizeWolfxEEW([] as unknown as Record<string, unknown>), null);
  assert.equal(normalizeWolfxEEW({}), null);

  const outOfRange = normalizeWolfxEEW({
    EventID: "WOLFX_BAD_POS",
    Serial: 1,
    OriginTime: "2026/12/01 12:00:00",
    AnnouncedTime: "2026/12/01 12:00:02",
    Hypocenter: "座標異常",
    Latitude: 999,
    Longitude: Infinity,
    Depth: "不明",
    Magnitude: "不明",
    MaxIntensity: "不明",
    WarnArea: [null, undefined, "bad", { Chiiki: "東京都２３区", Shindo1: "4", Shindo2: "over" }],
  });

  assert.ok(outOfRange);
  assert.equal(outOfRange.earthquake?.hypocenter?.latitude, null);
  assert.equal(outOfRange.earthquake?.hypocenter?.longitude, null);
  assert.equal(outOfRange.earthquake?.hypocenter?.depth, null);
  assert.equal(outOfRange.earthquake?.hypocenter?.magnitude, null);
  assert.equal(outOfRange.areas?.length, 1);
  assert.equal(outOfRange.areas?.[0].name, "東京都２３区");
  assert.equal(outOfRange.areas?.[0].scaleFrom, 40);
});

test("Reliability 3: public build syncServerClock is a no-op and never calls /api/time", async () => {
  const g = globalThis as unknown as {
    fetch: typeof fetch;
    setTimeout: typeof setTimeout;
  };
  const origFetch = g.fetch;
  const origSetTimeout = g.setTimeout;
  const baseClient = Date.now();

  try {
    applyServerClockSample(baseClient, baseClient, 0);

    // 1. Simulate a stalled /api/time fetch whose internal 6000ms abort timer triggers immediately
    g.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === 6000) {
        return origSetTimeout(fn, 10, ...args);
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;

    g.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true }
        );
      })) as typeof fetch;

    const offsetAfterTimeout = await syncServerClock(undefined, 0);
    assert.equal(offsetAfterTimeout, 0);

    // 2. Subsequent healthy /api/time call must NOT be stuck on stale syncInFlight
    g.setTimeout = origSetTimeout;
    const expectedServerTime = Date.now() + 25_000;
    g.fetch = (async () =>
      new Response(JSON.stringify({ serverTime: expectedServerTime }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const recovered = await syncServerClock(undefined, 0);
    // Static public build has no server clock endpoint; device clock is used.
    assert.equal(recovered, 0);
    assert.equal(getServerClockOffsetMs(), 0);
  } finally {
    g.fetch = origFetch;
    g.setTimeout = origSetTimeout;
    applyServerClockSample(Date.now(), Date.now(), 0);
  }
});

test("Reliability 4: SoundController re-resumes suspended AudioContext, disconnects nodes, and cleans HTMLAudioElement", async () => {
  const g = globalThis as unknown as {
    AudioContext?: unknown;
    Audio?: unknown;
  };
  const origAudioContext = g.AudioContext;
  const origAudio = g.Audio;

  let resumeCount = 0;
  let disconnectedCount = 0;

  class FakeNode {
    onended: (() => void) | null = null;
    connect() {}
    disconnect() {
      disconnectedCount += 1;
    }
    start() {
      if (this.onended) this.onended();
    }
    stop() {}
  }

  class FakeGainNode extends FakeNode {
    gain = {
      setValueAtTime() {},
      exponentialRampToValueAtTime() {},
    };
  }

  class FakeOscNode extends FakeNode {
    type = "sine";
    frequency = { setValueAtTime() {} };
  }

  class FakeAudioContext {
    state: "running" | "suspended" = "suspended";
    currentTime = 0;
    destination = {};
    async resume() {
      resumeCount += 1;
      this.state = "running";
    }
    createBuffer() {
      return {};
    }
    createBufferSource() {
      return new FakeNode();
    }
    createOscillator() {
      return new FakeOscNode();
    }
    createGain() {
      return new FakeGainNode();
    }
    async close() {}
  }

  const audioInstances: FakeAudio[] = [];
  const ctxInstances: FakeAudioContext[] = [];

  class FakeAudio {
    src: string;
    volume = 1;
    paused = false;
    ended = false;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    playCalls = 0;
    pauseCalls = 0;
    removeAttributeCalled = false;

    constructor(url: string) {
      this.src = url;
      audioInstances.push(this);
    }
    async play() {
      this.playCalls += 1;
    }
    pause() {
      this.paused = true;
      this.pauseCalls += 1;
    }
    removeAttribute(attr: string) {
      if (attr === "src") {
        this.src = "";
        this.removeAttributeCalled = true;
      }
    }
  }

  g.AudioContext = class extends FakeAudioContext {
    constructor() {
      super();
      ctxInstances.push(this);
    }
  };
  g.Audio = FakeAudio;

  const ctrl = new SoundController();
  try {
    // First unlock resumes suspended AudioContext and disconnects unlock buffer source
    ctrl.unlock();
    assert.equal(resumeCount, 1);
    assert.ok(disconnectedCount >= 1);

    // Simulate OS/tab sleep putting AudioContext back into suspended after already unlocked
    const latestCtx = ctxInstances.at(-1);
    assert.ok(latestCtx);
    latestCtx.state = "suspended";
    ctrl.unlock();
    assert.equal(resumeCount, 2);

    // Trigger synth fallback and verify oscillator + gain disconnect cleanly
    const beforeSynthDisc = disconnectedCount;
    ctrl.play("eewWarn", { enabled: true, volume: 0.7, fallbackBeep: true }, {});
    assert.ok(disconnectedCount > beforeSynthDisc);

    // Play audio file and verify stop() releases src/handlers cleanly
    ctrl.play(
      "eewWarn",
      { enabled: true, volume: 0.9, fallbackBeep: false },
      { eewWarn: { name: "warn.mp3", url: "blob:warn" } }
    );
    const createdWarn = audioInstances.at(-1);
    assert.ok(createdWarn);
    assert.equal(createdWarn.playCalls, 1);
    ctrl.stop();
    assert.equal(createdWarn.pauseCalls, 1);
    assert.equal(createdWarn.removeAttributeCalled, true);

    // Simulate stalled/ignored priority vs recovery after onerror
    ctrl.play(
      "eewWarn",
      { enabled: true, volume: 0.9, fallbackBeep: false },
      { eewWarn: { name: "warn.mp3", url: "blob:warn" } }
    );
    const first = audioInstances.at(-1)!;
    first.onerror?.();
    assert.equal(first.removeAttributeCalled, true);

    // Lower-priority sound should now play immediately because activeMeta was cleared onerror
    ctrl.play(
      "detailScale",
      { enabled: true, volume: 0.8, fallbackBeep: false },
      { detailScale: { name: "detail.mp3", url: "blob:detail" } }
    );
    const latestAudio = audioInstances.at(-1)!;
    assert.notEqual(latestAudio, first);
    assert.equal(latestAudio.playCalls, 1);
  } finally {
    ctrl.dispose();
    g.AudioContext = origAudioContext;
    g.Audio = origAudio;
  }
});

test("Reliability 5: Intensity 5-unreceived (46), full-width strings, and P2P unknown -1 sentinels", () => {
  assert.equal(scaleValue("5弱以上未入電"), 46);
  assert.equal(scaleValue("5弱(未入電)"), 46);
  assert.equal(scaleValue("５弱"), 45);
  assert.equal(scaleValue("５−"), 45);
  assert.equal(scaleValue("５＋"), 50);
  assert.equal(scaleValue("６強"), 60);
  assert.equal(scaleValue(46), 46);

  const p2pUnknownMag = normalizeP2pEvent({
    id: "P2P_UNKNOWN_MAG",
    code: 551,
    time: "2026/12/31 23:59:50",
    issue: { type: "DetailScale", time: "2026/12/31 23:59:50" },
    earthquake: {
      time: "2026/12/31 23:59:00",
      maxScale: 46,
      hypocenter: { name: "日向灘", latitude: 32.0, longitude: 132.0, depth: -1, magnitude: -1 },
    },
  });
  assert.equal(p2pUnknownMag.earthquake?.maxScale, 46);
  assert.equal(p2pUnknownMag.earthquake?.hypocenter?.depth, null);
  assert.equal(p2pUnknownMag.earthquake?.hypocenter?.magnitude, null);
  const anomalies = detectHypocenterAnomalies({
    lat: 32.0,
    lon: 132.0,
    depth: p2pUnknownMag.earthquake?.hypocenter?.depth ?? null,
    magnitude: p2pUnknownMag.earthquake?.hypocenter?.magnitude ?? null,
    originTime: p2pUnknownMag.earthquake?.originTime,
  });
  assert.equal(anomalies.some((a) => a.code === "invalid_mag"), false);
});

test("Reliability 6: Midnight, month-end, leap-year, year-end, and UTC->JST formatting & timestamp comparison", () => {
  // 2026-12-31T15:30:00Z === 2027-01-01 00:30:00 JST
  const utcYearEnd = "2026-12-31T15:30:00Z";
  assert.equal(jpDateOf(utcYearEnd, 0), "2027年1月1日");
  assert.equal(jpDateOf(utcYearEnd, -1), "2026年12月31日");
  assert.equal(hmOf(utcYearEnd), "00:30");
  assert.equal(shortOriginTime(utcYearEnd), "00:30:00");
  assert.equal(parseJstTimeMs(utcYearEnd), parseJstTimeMs("2027/01/01 00:30:00"));

  // Month-end & leap-year boundaries
  assert.equal(jpDateOf("2026/03/01 00:02:00", -1), "2026年2月28日");
  assert.equal(jpDateOf("2024/03/01 00:02:00", -1), "2024年2月29日");
  assert.equal(jpDateOf("2027/01/01 00:02:00", -1), "2026年12月31日");
});

test("Reliability 7: Station lookup resolves old kanji, variant width, and parenthesized station names", () => {
  const registry = buildStationRegistry({
    stations: [
      {
        code: "ST_RYU",
        name: "龍ケ崎市役所",
        pref: "茨城県",
        city: "龍ケ崎市",
        areaCode: "301",
        areaName: "茨城県南部",
        lat: 35.91,
        lon: 140.18,
      },
      {
        code: "ST_CHI",
        name: "千代田区富士見（防）",
        pref: "東京都",
        city: "千代田区",
        areaCode: "350",
        areaName: "東京都２３区",
        lat: 35.698,
        lon: 139.745,
      },
      {
        code: "ST_TAK",
        name: "髙松市番町",
        pref: "香川県",
        city: "高松市",
        areaCode: "720",
        areaName: "香川県東部",
        lat: 34.342,
        lon: 134.046,
      },
    ],
  });

  const p1 = resolvePointPosition(
    { pref: "茨城県", addr: "竜ヶ崎市役所（防）", scale: 30 },
    0,
    registry,
    [],
    new Map(),
    new Map(),
    new Map()
  );
  assert.deepEqual(p1, { lat: 35.91, lon: 140.18, precision: "exact" });

  const p2 = resolvePointPosition(
    { pref: "東京都", addr: "千代田区富士見＊", scale: 30 },
    1,
    registry,
    [],
    new Map(),
    new Map(),
    new Map()
  );
  assert.deepEqual(p2, { lat: 35.698, lon: 139.745, precision: "exact" });

  const meta3 = resolvePointLocationMeta(
    { addr: "高松市番町(気)", scale: 20 },
    registry,
    []
  );
  assert.equal(meta3.pref, "香川県");
  assert.equal(meta3.city, "高松市");
  assert.equal(meta3.areaCode, "720");
});

test("Regression: PLUM assumption EEW with unknown M & unknown/99/0/-1 maxScale shows 不明, skips grid interpolation, and preserves date bar consistency", () => {
  // 1. Scale codes 99 / 0 / -1 / null are treated as non-concrete -> eewMaxScale = -1, overlay = "不明"
  assert.equal(concreteScaleValue(99), null);
  assert.equal(concreteScaleValue(0), null);
  assert.equal(concreteScaleValue(-1), null);
  assert.equal(concreteScaleValue(null), null);
  assert.equal(concreteScaleValue(45), 45);

  const plumUnknownP2p = normalizeP2pEvent({
    id: "p2p_plum_20261119",
    code: 556,
    time: "2026/11/19 02:22:15",
    issue: { type: "EEW", eventId: "20261119022210", serial: "1", time: "2026/11/19 02:22:15" },
    earthquake: {
      originTime: "2026/11/19 02:22:00",
      condition: "仮定震源要素",
      maxScale: 99,
      hypocenter: {
        name: "熊本県天草・芦北地方",
        latitude: 32.3,
        longitude: 130.5,
        depth: 10,
        magnitude: 1.0,
      },
    },
    areas: [{ name: "熊本県天草・芦北", scaleFrom: 99, scaleTo: 99 }],
  });

  assert.equal(eewMaxScale(plumUnknownP2p), -1);
  assert.equal(formatEewMaxIntensityText(99, "程度以上"), "不明");
  assert.equal(formatEewMaxIntensityText(0, "震度0"), "不明");
  assert.equal(formatEewMaxIntensityText(-1, "未発表"), "不明");
  assert.equal(formatEewMaxIntensityText(null, "不明"), "不明");
  assert.equal(formatEewMaxIntensityText(45, "震度5弱"), "5 弱");

  const related = findRelatedQuakeInfo(plumUnknownP2p, [], []);
  assert.equal(related.maxLabel, "不明");

  // Area with scaleFrom: 45, scaleTo: 99 still resolves concrete 45 ("5 弱")
  const overAreaMax = eewMaxScale({
    id: "test_over_area",
    time: "2026/11/19 02:22:15",
    areas: [{ name: "熊本県熊本", scaleFrom: 45, scaleTo: 99 }],
    earthquake: { maxScale: 99 },
  });
  assert.equal(overAreaMax, 45);
  assert.equal(formatEewMaxIntensityText(overAreaMax), "5 弱");

  // 2. Grid interpolation MUST NOT synthesize dummy magnitude or Kyushu-wide icons when M <= 1.5 & cap is unknown/99/0/-1
  for (const invalidCap of [null, -1, 0, 99]) {
    const resolved = resolveEewIntensityHypo(
      { name: "熊本県天草・芦北地方", latitude: 32.3, longitude: 130.5, depth: 10, magnitude: 1.0 },
      invalidCap,
      true
    );
    assert.equal(resolved?.magnitude, null);
    assert.equal(
      shouldInterpolateEewGrid(
        { name: "熊本県天草・芦北地方", latitude: 32.3, longitude: 130.5, depth: 10, magnitude: 1.0 },
        invalidCap
      ),
      false
    );
    assert.equal(
      shouldInterpolateEewGrid(
        { name: "熊本県天草・芦北地方", latitude: 32.3, longitude: 130.5, depth: 10, magnitude: null },
        invalidCap
      ),
      false
    );
  }

  // Assumption EEW WITH concrete cap >= 30 still interpolates normally
  assert.equal(
    shouldInterpolateEewGrid(
      { name: "熊本県熊本地方", latitude: 32.8, longitude: 130.7, depth: 10, magnitude: 1.0 },
      50
    ),
    true
  );

  // 3. Multi-date EEW history window top date resolves to selected EEW's date
  const e1 = ingestEewEntry(
    [],
    {
      id: "eew_dec04",
      code: 556,
      time: "2026/12/04 10:15:00",
      issue: { type: "EEW", eventId: "20261204101500", serial: "1", time: "2026/12/04 10:15:00" },
      earthquake: {
        originTime: "2026/12/04 10:14:50",
        maxScale: 30,
        hypocenter: { name: "千葉県東方沖", latitude: 35.5, longitude: 140.8, depth: 30, magnitude: 4.5 },
      },
    },
    "P2P"
  );
  const e2 = ingestEewEntry(e1.nextList, plumUnknownP2p, "P2P");
  const groups = buildEewGroups(e2.nextList);
  assert.equal(groups.length, 2);

  // Selected Nov 19 EEW updates top date bar to 2026年11月19日 (instead of staying on Dec 4)
  const selectedTopTime = resolveEewWindowTopTime({
    selectedEewKey: plumUnknownP2p.id,
    filteredEewGroups: groups,
    eewGroups: groups,
    fallbackTime: "2026/12/05 09:00:00",
  });
  assert.equal(jpDateOf(selectedTopTime, 0), "2026年11月19日");
  assert.equal(jpDateOf(selectedTopTime, -1), "2026年11月18日");

  // Unselected defaults to newest EEW (Dec 4)
  const defaultTopTime = resolveEewWindowTopTime({
    selectedEewKey: null,
    filteredEewGroups: groups,
    eewGroups: groups,
    fallbackTime: "2026/12/05 09:00:00",
  });
  assert.equal(jpDateOf(defaultTopTime, 0), "2026年12月4日");
});

test("Archive search: builds P2P archive URLs, dedupes sibling reports, and filters by date, minScale, and keyword", () => {
  const defaultUrls = buildP2pArchiveSearchUrls({});
  assert.equal(defaultUrls[0], "https://api.p2pquake.net/v2/history?codes=551&limit=100");

  const datedUrls = buildP2pArchiveSearchUrls({
    sinceDate: "2026-11-20",
    untilDate: "2026-11-10",
    minScale: 45,
  });
  assert.equal(
    datedUrls[0],
    "https://api.p2pquake.net/v2/jma/quake?limit=100&since_date=20261110&until_date=20261120&min_scale=45"
  );
  assert.ok(datedUrls.includes("https://api.p2pquake.net/v2/history?codes=551&limit=100"));

  const deduped = normalizeAndDedupeArchiveEvents([
    {
      id: "arch_prompt_1",
      code: 551,
      time: "2026/11/19 02:23:00",
      issue: { type: "ScalePrompt", time: "2026/11/19 02:23:00" },
      earthquake: { time: "2026/11/19 02:22:00", maxScale: 40, hypocenter: { name: "" } },
      points: [{ pref: "熊本県", addr: "熊本県天草・芦北", scale: 40, isArea: true }],
    },
    {
      id: "arch_detail_1",
      code: 551,
      time: "2026/11/19 02:26:00",
      issue: { type: "DetailScale", time: "2026/11/19 02:26:00" },
      earthquake: {
        time: "2026/11/19 02:22:00",
        maxScale: 45,
        hypocenter: {
          name: "熊本県天草・芦北地方",
          latitude: 32.3,
          longitude: 130.5,
          depth: 10,
          magnitude: 4.8,
        },
      },
      points: [{ pref: "熊本県", addr: "芦北町芦北", scale: 45, isArea: false }],
    },
    {
      id: "arch_chiba_2",
      code: 551,
      time: "2026/12/01 11:05:00",
      issue: { type: "DetailScale", time: "2026/12/01 11:05:00" },
      earthquake: {
        time: "2026/12/01 11:00:00",
        maxScale: 30,
        hypocenter: {
          name: "千葉県北西部",
          latitude: 35.7,
          longitude: 140.1,
          depth: 70,
          magnitude: 4.1,
        },
      },
      points: [{ pref: "千葉県", addr: "千葉中央区", scale: 30, isArea: false }],
    },
    {
      id: "arch_train",
      code: 551,
      test: true,
      time: "2026/12/01 12:00:00",
      issue: { type: "DetailScale", time: "2026/12/01 12:00:00" },
      earthquake: { time: "2026/12/01 12:00:00", maxScale: 60, hypocenter: { name: "訓練震源" } },
    },
  ]);

  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].earthquake?.hypocenter?.name, "千葉県北西部");
  assert.equal(deduped[1].earthquake?.hypocenter?.name, "熊本県天草・芦北地方");
  assert.equal(deduped[1].issue?.type, "DetailScale");

  const min45 = filterArchiveEvents(deduped, { minScale: 45 });
  assert.equal(min45.length, 1);
  assert.equal(min45[0].earthquake?.hypocenter?.name, "熊本県天草・芦北地方");

  const byDateAndKeyword = filterArchiveEvents(deduped, {
    sinceDate: "2026-11-19",
    untilDate: "2026-11-19",
    keyword: "天草",
  });
  assert.equal(byDateAndKeyword.length, 1);
  assert.equal(byDateAndKeyword[0].earthquake?.maxScale, 45);
});

test("Audit Enhancement A: Station ARV 0.1-deg spatial bucket lookup and EEW grid amplification", () => {
  const reg = buildStationRegistry({
    stations: [
      { code: "BASIN1", name: "甲府盆地", pref: "山梨県", city: "甲府市", areaCode: "411", areaName: "山梨県中・西部", lat: 35.662, lon: 138.568, arv: 2.15 },
      { code: "ROCK1", name: "富士山麓硬質", pref: "静岡県", city: "富士宮市", areaCode: "441", areaName: "静岡県東部", lat: 35.24, lon: 138.62, arv: 0.72 },
    ],
  });
  assert.ok(reg.arvIndex);
  assert.equal(reg.arvIndex.stationCount, 2);

  // Near basin station (crosses 0.1-deg cell boundary at 35.69/138.61) -> resolves BASIN1 ARV=2.15 in O(1)
  assert.equal(lookupNearestStationArv(reg.arvIndex, 35.69, 138.61), 2.15);
  // Near hard-rock station -> resolves ROCK1 ARV=0.72
  assert.equal(lookupNearestStationArv(reg.arvIndex, 35.23, 138.61), 0.72);
  // Isolated island > 25km from any station -> falls back cleanly to 1.4
  assert.equal(lookupNearestStationArv(reg.arvIndex, 27.09, 142.19), 1.4);
  // Empty index -> falls back cleanly to 1.4
  assert.equal(lookupNearestStationArv(buildArvSpatialIndex([]), 35.662, 138.568), 1.4);

  const grid = [
    { lat: 35.67, lng: 138.57, name: "盆地地点", areaCode: "411", normName: "盆地地点", resolvedCode: "411", resolvedAreaName: "山梨県中・西部", resolvedPref: "山梨県", estAddr: "盆地" },
    { lat: 35.245, lng: 138.625, name: "岩盤地点", areaCode: "441", normName: "岩盤地点", resolvedCode: "441", resolvedAreaName: "静岡県東部", resolvedPref: "静岡県", estAddr: "岩盤" },
  ];
  attachGridStationArv(grid, reg.arvIndex);
  assert.equal((grid[0] as { arv?: number }).arv, 2.15);
  assert.equal((grid[1] as { arv?: number }).arv, 0.72);

  const hypo = { latitude: 35.45, longitude: 138.6, depth: 10, magnitude: 5.5 };
  const basinScale = estimateScaleAt(hypo, grid[0].lat, grid[0].lng, null, { arv: (grid[0] as { arv?: number }).arv });
  const rockScale = estimateScaleAt(hypo, grid[1].lat, grid[1].lng, null, { arv: (grid[1] as { arv?: number }).arv });
  assert.ok(basinScale !== null && rockScale !== null && basinScale > rockScale);
});

test("Audit Enhancement B: ScalePrompt screen-pixel collision culling prioritizes higher scale", () => {
  // Zoomed out: two areas overlap inside 36x36 box; higher scale (50) wins over lower scale (30),
  // while separated area (x=200, scale=20) remains visible.
  const zoomedOut = cullOverlappingScreenLabels(
    [
      { item: "low_near", x: 100, y: 100, scale: 30 },
      { item: "high_near", x: 112, y: 108, scale: 50 },
      { item: "far_low", x: 200, y: 100, scale: 20 },
    ],
    36,
    36
  );
  assert.deepEqual(zoomedOut.visible, ["high_near", "far_low"]);
  assert.deepEqual(zoomedOut.hidden, ["low_near"]);

  // Zoomed in: previously overlapping items are >36px apart, so all become visible again.
  const zoomedIn = cullOverlappingScreenLabels(
    [
      { item: "low_near", x: 100, y: 100, scale: 30 },
      { item: "high_near", x: 148, y: 132, scale: 50 },
      { item: "far_low", x: 300, y: 100, scale: 20 },
    ],
    36,
    36
  );
  assert.deepEqual(zoomedIn.visible, ["high_near", "low_near", "far_low"]);
  assert.deepEqual(zoomedIn.hidden, []);
});

test("Audit Enhancement C: SoundController triggers synth fallback on audio onerror and non-NotAllowedError rejection", async () => {
  const g = globalThis as unknown as {
    AudioContext?: unknown;
    Audio?: unknown;
  };
  const origAudioContext = g.AudioContext;
  const origAudio = g.Audio;

  let oscStartedCount = 0;
  let playBehavior: "resolve" | "not_allowed" | "decode_error" = "resolve";

  class FakeGain {
    gain = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
    connect() {}
    disconnect() {}
  }
  class FakeOsc {
    type = "sine";
    frequency = { setValueAtTime() {} };
    onended: (() => void) | null = null;
    connect() {}
    disconnect() {}
    start() {
      oscStartedCount += 1;
    }
    stop() {}
  }
  class FakeCtx {
    state = "running";
    currentTime = 0;
    destination = {};
    createOscillator() {
      return new FakeOsc();
    }
    createGain() {
      return new FakeGain();
    }
    async close() {}
  }

  const audioInstances: FakeAudio[] = [];
  class FakeAudio {
    src: string;
    volume = 1;
    paused = false;
    ended = false;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    constructor(url: string) {
      this.src = url;
      audioInstances.push(this);
    }
    async play() {
      if (playBehavior === "not_allowed") {
        const e = new Error("Not allowed");
        e.name = "NotAllowedError";
        throw e;
      }
      if (playBehavior === "decode_error") {
        const e = new Error("Failed to load because no supported source was found.");
        e.name = "NotSupportedError";
        throw e;
      }
    }
    pause() {
      this.paused = true;
    }
    removeAttribute(attr: string) {
      if (attr === "src") this.src = "";
    }
  }

  g.AudioContext = FakeCtx;
  g.Audio = FakeAudio;

  const ctrl = new SoundController();
  try {
    // 1. onerror with fallbackBeep: true triggers synth fallback
    ctrl.play(
      "eewWarn",
      { enabled: true, volume: 0.8, fallbackBeep: true },
      { eewWarn: { name: "corrupt.mp3", url: "blob:corrupt" } }
    );
    assert.equal(oscStartedCount, 0);
    audioInstances.at(-1)!.onerror?.();
    assert.ok(oscStartedCount > 0, "Expected synth fallback beep on audio.onerror");

    // 2. Non-NotAllowedError rejection from audio.play() with fallbackBeep: true triggers synth fallback
    ctrl.stop();
    const beforeDecodeReject = oscStartedCount;
    playBehavior = "decode_error";
    ctrl.play(
      "detailScale",
      { enabled: true, volume: 0.8, fallbackBeep: true },
      { detailScale: { name: "bad.ogg", url: "blob:bad" } }
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(oscStartedCount > beforeDecodeReject, "Expected synth fallback on NotSupportedError play rejection");

    // 3. NotAllowedError calls onBlocked without looping into synth fallback
    ctrl.stop();
    const beforeNotAllowed = oscStartedCount;
    let blockedCalls = 0;
    playBehavior = "not_allowed";
    ctrl.play(
      "eewForecast",
      { enabled: true, volume: 0.8, fallbackBeep: true },
      { eewForecast: { name: "forecast.mp3", url: "blob:forecast" } },
      false,
      () => {
        blockedCalls += 1;
      }
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(blockedCalls, 1);
    assert.equal(oscStartedCount, beforeNotAllowed);
  } finally {
    ctrl.dispose();
    g.AudioContext = origAudioContext;
    g.Audio = origAudio;
  }
});

test("Bottom Dock Date & Time Formatting: formatJstYmdHm removes T/hyphens and resolveAdjacentDateStep steps days", () => {
  assert.equal(formatJstYmdHm("2026-12-08T17:01:45+09:00"), "2026/12/08 17:01");
  assert.equal(formatJstYmdHm("2026-12-08T08:01:00Z"), "2026/12/08 17:01");
  assert.equal(formatJstYmdHm("2026-12-08T17:01"), "2026/12/08 17:01");
  assert.equal(formatJstYmdHm("2026/12/08 17:01:09"), "2026/12/08 17:01");
  assert.equal(formatJstYmdHm(undefined), "--/-- --:--");

  const dates = ["2026年12月8日", "2026年12月7日", "2026年12月6日"];
  assert.equal(resolveAdjacentDateStep(dates, "2026年12月8日", "prev"), "2026年12月7日");
  assert.equal(resolveAdjacentDateStep(dates, "2026年12月7日", "prev"), "2026年12月6日");
  assert.equal(resolveAdjacentDateStep(dates, "2026年12月6日", "prev"), null);
  assert.equal(resolveAdjacentDateStep(dates, "2026年12月6日", "next"), "2026年12月7日");
  assert.equal(resolveAdjacentDateStep(dates, "2026年12月7日", "next"), "2026年12月8日");
  assert.equal(resolveAdjacentDateStep(dates, "2026年12月8日", "next"), null);
});

test("Confirmed History Consolidation: merges ScalePrompt/Destination/DetailScale, prioritizes DetailScale, and drops standalone '-' Destination", () => {
  const promptNoId = {
    id: "p2p_prompt_1",
    code: 551,
    source: "P2P" as const,
    time: "2026/12/06 14:24:30",
    issue: { type: "ScalePrompt", time: "2026/12/06 14:24:30" },
    earthquake: {
      time: "2026/12/06 14:23:00",
      maxScale: 30,
      hypocenter: { name: "" },
    },
    points: [{ pref: "茨城県", addr: "茨城県南部", scale: 30, isArea: true }],
  };
  const destNoId = {
    id: "p2p_dest_1",
    code: 551,
    source: "P2P" as const,
    time: "2026/12/06 14:25:10",
    issue: { type: "Destination", time: "2026/12/06 14:25:10" },
    earthquake: {
      time: "2026/12/06 14:23:42",
      maxScale: -1,
      domesticTsunami: "None",
      hypocenter: {
        name: "茨城県南部",
        latitude: 36.1,
        longitude: 140.0,
        depth: 40,
        magnitude: 3.9,
      },
    },
    points: [],
  };
  const detailNoId = {
    id: "p2p_detail_1",
    code: 551,
    source: "P2P" as const,
    time: "2026/12/06 14:26:00",
    issue: { type: "DetailScale", time: "2026/12/06 14:26:00" },
    earthquake: {
      time: "2026/12/06 14:23:42",
      maxScale: 30,
      domesticTsunami: "None",
      hypocenter: {
        name: "茨城県南部",
        latitude: 36.1,
        longitude: 140.0,
        depth: 40,
        magnitude: 3.9,
      },
    },
    points: [{ pref: "茨城県", addr: "土浦市常名", scale: 30, isArea: false }],
  };

  // Standalone unreceived Destination (maxScale: -1) with no ScalePrompt or DetailScale
  const standaloneDestUnreceived = {
    id: "p2p_dest_orphan",
    code: 551,
    source: "P2P" as const,
    time: "2026/12/06 09:05:00",
    issue: { type: "Destination", time: "2026/12/06 09:05:00" },
    earthquake: {
      time: "2026/12/06 09:02:11",
      maxScale: -1,
      domesticTsunami: "None",
      hypocenter: { name: "鳥島近海", latitude: 30.2, longitude: 141.8, depth: 10, magnitude: 4.6 },
    },
    points: [],
  };

  assert.equal(areConfirmedSiblingReports(promptNoId, detailNoId), true);
  assert.equal(areConfirmedSiblingReports(destNoId, detailNoId), true);

  const consolidated = consolidateConfirmedHistoryList([
    promptNoId,
    destNoId,
    detailNoId,
    standaloneDestUnreceived,
  ]);
  assert.equal(consolidated.length, 1);
  assert.equal(consolidated[0].id, "p2p_detail_1");
  assert.equal(consolidated[0].issue?.type, "DetailScale");
  assert.equal(consolidated[0].earthquake?.maxScale, 30);
  assert.equal(consolidated[0].earthquake?.hypocenter?.name, "茨城県南部");

  // Pre-DetailScale pair (ScalePrompt + Destination) collapses into 1 enriched row instead of leaving a '-' Destination row
  const promptPlusDest = consolidateConfirmedHistoryList([promptNoId, destNoId]);
  assert.equal(promptPlusDest.length, 1);
  assert.equal(promptPlusDest[0].issue?.type, "ScalePrompt");
  assert.equal(promptPlusDest[0].earthquake?.maxScale, 30);
  assert.equal(promptPlusDest[0].earthquake?.hypocenter?.name, "茨城県南部");
  assert.equal(promptPlusDest[0].earthquake?.hypocenter?.magnitude, 3.9);

  // Two distinct DetailScale quakes 25s apart without eventId remain separate
  const detailNearA = {
    ...detailNoId,
    id: "near_a",
    earthquake: { ...detailNoId.earthquake, time: "2026/12/05 10:00:00", maxScale: 30 },
  };
  const detailNearB = {
    ...detailNoId,
    id: "near_b",
    earthquake: { ...detailNoId.earthquake, time: "2026/12/05 10:00:25", maxScale: 30 },
  };
  const nearSplit = consolidateConfirmedHistoryList([detailNearA, detailNearB]);
  assert.equal(nearSplit.length, 2);
});

test("Immediate 0s EEW-to-Confirmed matching tolerates :00-truncated P2P ScalePrompt and offshore JMA DetailScale", () => {
  const liveWolfxEew = normalizeWolfxEEW({
    EventID: "20261209054159",
    Serial: 3,
    OriginTime: "2026/12/09 05:41:59",
    AnnouncedTime: "2026/12/09 05:42:08",
    Hypocenter: "千葉県東方沖",
    Latitude: 35.5,
    Longitude: 141.1,
    Depth: 20,
    Magnitude: 5.2,
    MaxIntensity: "4",
    isWarn: false,
    isFinal: false,
  })!;

  // Case 1: P2P ScalePrompt arrives with :00-truncated originTime (59s diff) and missing eventId
  const p2pPrompt = normalizeP2pEvent({
    id: "p2p_prompt_054100",
    code: 551,
    time: "2026/12/09 05:43:15",
    issue: { type: "ScalePrompt", time: "2026/12/09 05:43:15" },
    earthquake: {
      time: "2026/12/09 05:41:00",
      originTime: "2026/12/09 05:41:00",
      maxScale: 40,
      hypocenter: { name: "震源調査中" },
    },
    points: [{ pref: "千葉県", addr: "千葉県北東部", scale: 40, isArea: true }],
  });
  assert.equal(matchesLiveEewForConfirmedTransition(liveWolfxEew, p2pPrompt), true);

  // Case 2: JMA official XML DetailScale shifts 85km offshore and crosses minute boundary (05:42:01) without shared eventId
  const jmaDetail = normalizeJmaEvent({
    id: "jma_detail_054201",
    time: "2026-12-09T05:45:00+09:00",
    issue: { type: "DetailScale", time: "2026-12-09T05:45:00+09:00" },
    earthquake: {
      time: "2026-12-09T05:42:01+09:00",
      originTime: "2026-12-09T05:42:01+09:00",
      maxScale: 40,
      hypocenter: { name: "茨城県沖", latitude: 36.15, longitude: 141.55, depth: 30, magnitude: 5.0 },
    },
    points: [{ pref: "千葉県", addr: "銚子市川口町", scale: 40, latitude: 35.73, longitude: 140.86, isArea: false }],
  });
  assert.equal(matchesLiveEewForConfirmedTransition(liveWolfxEew, jmaDetail), true);

  // Case 3: Unrelated distant quake or >120s later stays false
  const farLater = normalizeJmaEvent({
    ...jmaDetail,
    id: "jma_unrelated",
    earthquake: {
      time: "2026-12-09T05:45:00+09:00",
      originTime: "2026-12-09T05:45:00+09:00",
      maxScale: 30,
      hypocenter: { name: "九州地方", latitude: 32.8, longitude: 130.7, depth: 10, magnitude: 4.5 },
    },
  });
  assert.equal(matchesLiveEewForConfirmedTransition(liveWolfxEew, farLater), false);
});

test("Cross-source ±120s minute-boundary duplicates consolidate cleanly while preserving strict physical separation", () => {
  assert.equal(isWithinOneScaleStep(30, 40), true);
  assert.equal(isWithinOneScaleStep(40, 45), true);
  assert.equal(isWithinOneScaleStep(30, 45), false);
  assert.equal(isWithinOneScaleStep(20, 40), false);
  assert.equal(isWithinOneScaleStep(-1, 40), true);

  // Minute boundary split: P2P DetailScale (05:41:59 M4.2 Shindo 3) vs JMA DetailScale (05:42:01 M4.5 Shindo 4) without eventId
  const p2pDetail = normalizeP2pEvent({
    id: "p2p_054159",
    code: 551,
    source: "P2P",
    time: "2026/12/09 05:44:00",
    issue: { type: "DetailScale", time: "2026/12/09 05:44:00" },
    earthquake: {
      time: "2026/12/09 05:41:59",
      originTime: "2026/12/09 05:41:59",
      maxScale: 30,
      hypocenter: { name: "千葉県北東部", latitude: 35.75, longitude: 140.65, depth: 30, magnitude: 4.2 },
    },
    points: [{ pref: "千葉県", addr: "香取市役所", scale: 30, isArea: false }],
  });
  const jmaDetail = normalizeJmaEvent({
    id: "jma_054201",
    source: "JMA",
    time: "2026-12-09T05:44:30+09:00",
    issue: { type: "DetailScale", time: "2026-12-09T05:44:30+09:00" },
    earthquake: {
      time: "2026-12-09T05:42:01+09:00",
      originTime: "2026-12-09T05:42:01+09:00",
      maxScale: 40,
      hypocenter: { name: "千葉県北東部", latitude: 35.76, longitude: 140.67, depth: 32, magnitude: 4.5 },
    },
    points: [
      { pref: "千葉県", addr: "香取市役所", scale: 40, latitude: 35.89, longitude: 140.49, isArea: false },
    ],
  });

  const mergedRes = mergeConfirmedEvents([p2pDetail], [jmaDetail]);
  assert.equal(mergedRes.merged.length, 1);
  assert.equal(mergedRes.merged[0].source, "HYBRID");
  assert.equal(mergedRes.merged[0].earthquake?.maxScale, 40);

  const listConsolidated = consolidateConfirmedHistoryList([p2pDetail, jmaDetail]);
  assert.equal(listConsolidated.length, 1);
  assert.equal(listConsolidated[0].issue?.type, "DetailScale");

  // Cross-type 105s apart (P2P :00-truncated ScalePrompt 05:41:00 vs JMA DetailScale 05:42:45) -> consolidates into 1 DetailScale row
  const prompt105 = normalizeP2pEvent({
    id: "p2p_prompt_105",
    code: 551,
    source: "P2P",
    time: "2026/12/09 05:42:20",
    issue: { type: "ScalePrompt", time: "2026/12/09 05:42:20" },
    earthquake: { time: "2026/12/09 05:41:00", maxScale: 40, hypocenter: { name: "震源調査中" } },
    points: [{ pref: "千葉県", addr: "千葉県北東部", scale: 40, isArea: true }],
  });
  const detail105 = {
    ...jmaDetail,
    id: "jma_detail_105",
    earthquake: {
      ...jmaDetail.earthquake!,
      time: "2026-12-09T05:42:45+09:00",
      originTime: "2026-12-09T05:42:45+09:00",
    },
  };
  const consolidated105 = consolidateConfirmedHistoryList([prompt105, detail105]);
  assert.equal(consolidated105.length, 1);
  assert.equal(consolidated105[0].issue?.type, "DetailScale");

  // Border-adjacent distinct names within 30km (~18km) -> consolidates; >30km (~45km) -> stays separate
  const borderClose = {
    ...jmaDetail,
    id: "border_close",
    earthquake: {
      ...jmaDetail.earthquake!,
      time: "2026-12-09T05:42:50+09:00",
      originTime: "2026-12-09T05:42:50+09:00",
      hypocenter: { name: "茨城県南部", latitude: 35.88, longitude: 140.55, depth: 30, magnitude: 4.4 },
    },
  };
  assert.equal(consolidateConfirmedHistoryList([p2pDetail, borderClose]).length, 1);

  const borderFar = {
    ...borderClose,
    id: "border_far",
    earthquake: {
      ...borderClose.earthquake!,
      hypocenter: { name: "東京都23区", latitude: 35.69, longitude: 139.75, depth: 30, magnitude: 4.4 },
    },
  };
  assert.equal(consolidateConfirmedHistoryList([p2pDetail, borderFar]).length, 2);

  // Guard rejections: >120s (125s), |magDiff| > 0.5 (0.7), |scaleStep| > 1 (震度2 vs 震度4) all stay 2 rows
  const tooFarTime = {
    ...jmaDetail,
    id: "jma_125s",
    earthquake: {
      ...jmaDetail.earthquake!,
      time: "2026-12-09T05:44:05+09:00",
      originTime: "2026-12-09T05:44:05+09:00",
    },
  };
  assert.equal(consolidateConfirmedHistoryList([p2pDetail, tooFarTime]).length, 2);

  const magDiffHigh = {
    ...jmaDetail,
    id: "jma_mag_diff",
    earthquake: {
      ...jmaDetail.earthquake!,
      hypocenter: { ...jmaDetail.earthquake!.hypocenter!, magnitude: 4.9 }, // |4.9 - 4.2| = 0.7 > 0.5
    },
  };
  assert.equal(consolidateConfirmedHistoryList([p2pDetail, magDiffHigh]).length, 2);

  const scaleJump = {
    ...jmaDetail,
    id: "jma_scale_jump",
    earthquake: { ...jmaDetail.earthquake!, maxScale: 45 }, // Shindo 3 (30) vs 5- (45) = 2 steps
  };
  assert.equal(consolidateConfirmedHistoryList([p2pDetail, scaleJump]).length, 2);
});

test("Full Audit Regression: scale-independent hover key preserves tooltip across EEW updates & depth <10km unifies to ごく浅い", () => {
  const report1Key = stationHoverIdentityKey({
    areaCode: "350",
    addr: "東京都２３区",
    lat: 35.6895,
    lng: 139.6917,
    kind: "predicted",
  });
  const report2Key = stationHoverIdentityKey({
    areaCode: "350",
    addr: "東京都２３区",
    lat: 35.68951,
    lng: 139.69172,
    kind: "predicted",
  });
  const observedKey = stationHoverIdentityKey({
    areaCode: "350",
    addr: "東京都２３区",
    lat: 35.6895,
    lng: 139.6917,
    kind: "observed",
  });

  assert.equal(report1Key, report2Key);
  assert.notEqual(report1Key, observedKey);

  assert.equal(formatQuakeDepthText(0), "ごく浅い");
  assert.equal(formatQuakeDepthText(5.4), "ごく浅い");
  assert.equal(formatQuakeDepthText(9.9), "ごく浅い");
  assert.equal(formatQuakeDepthText(10), "10km");
  assert.equal(formatQuakeDepthText(42.8), "42km");
  assert.equal(formatQuakeDepthText(-1), "--");
  assert.equal(formatQuakeDepthText(null), "--");
});

test("UI Theme: normalizeUiTheme defaults safely to blue and preserves slate and dark modes", () => {
  assert.equal(normalizeUiTheme(null), "blue");
  assert.equal(normalizeUiTheme(undefined), "blue");
  assert.equal(normalizeUiTheme("light"), "blue");
  assert.equal(normalizeUiTheme("standard"), "blue");
  assert.equal(normalizeUiTheme("blue"), "blue");
  assert.equal(normalizeUiTheme("slate"), "slate");
  assert.equal(normalizeUiTheme("dark"), "dark");
});

test("UI Theme Map Layers: blue palette stays unchanged while slate and dark apply dedicated palettes", () => {
  const blueNormal = resolveMapLayerThemeStyles("blue", false);
  assert.equal(blueNormal.areaStyle.fillColor, "#f7f8fa");
  assert.equal(blueNormal.areaStyle.color, "#a8b4c0");
  assert.equal(blueNormal.naturalEarthStyle.fillColor, "#dce3eb");
  assert.equal(blueNormal.prefBorderColor, "#1b2c3f");

  const slateNormal = resolveMapLayerThemeStyles("slate", false);
  assert.equal(slateNormal.areaStyle.fillColor, "#F1F2F0");
  assert.equal(slateNormal.areaStyle.color, "#7d8fa4");
  assert.equal(slateNormal.naturalEarthStyle.fillColor, "#2b3b52");
  assert.equal(slateNormal.naturalEarthStyle.color, "#b8c7d9");
  assert.equal(slateNormal.prefBorderColor, "#7d8fa4");

  const slateCancelled = resolveMapLayerThemeStyles("slate", true);
  assert.equal(slateCancelled.areaStyle.color, "#7d8fa4");

  const darkNormal = resolveMapLayerThemeStyles("dark", false);
  assert.equal(darkNormal.areaStyle.fillColor, "#131b2b");
  assert.equal(darkNormal.areaStyle.color, "#27354d");
  assert.equal(darkNormal.naturalEarthStyle.color, "#27354d");
  assert.equal(darkNormal.prefBorderColor, "#27354d");

  const darkCancelled = resolveMapLayerThemeStyles("dark", true);
  assert.equal(darkCancelled.areaStyle.color, "#27354d");
});

test("Wave Front Edge Styling: blue/slate use WNI outer gradient rings and dark mode uses NERV transparent solid dual-line rings", () => {
  for (const theme of ["blue", "slate"] as const) {
    const sStyle = getWaveCircleEdgeStyle("S", theme);
    const pStyle = getWaveCircleEdgeStyle("P", theme);
    assert.equal(sStyle.strokeStyle, "rgba(255, 115, 120, 0.88)");
    assert.equal(sStyle.lineWidth, 2.0);
    assert.equal(sStyle.shadowStrokeStyle, null);
    assert.deepEqual(sStyle.fillGradientStops, [
      [0.0, "rgba(255, 90, 100, 0.02)"],
      [0.4, "rgba(255, 90, 100, 0.02)"],
      [0.75, "rgba(255, 90, 100, 0.14)"],
      [1.0, "rgba(255, 95, 105, 0.30)"],
    ]);
    assert.equal(pStyle.strokeStyle, "rgba(115, 220, 255, 0.88)");
    assert.equal(pStyle.lineWidth, 1.8);
    assert.equal(pStyle.shadowStrokeStyle, null);
    assert.deepEqual(pStyle.fillGradientStops, [
      [0.0, "rgba(80, 200, 255, 0.01)"],
      [0.5, "rgba(80, 200, 255, 0.01)"],
      [0.8, "rgba(80, 200, 255, 0.10)"],
      [1.0, "rgba(80, 200, 255, 0.22)"],
    ]);
  }

  const sDark = getWaveCircleEdgeStyle("S", "dark");
  const pDark = getWaveCircleEdgeStyle("P", "dark");
  assert.equal(sDark.fillGradientStops, null);
  assert.equal(sDark.strokeStyle, "rgba(255, 52, 52, 0.95)");
  assert.equal(sDark.lineWidth, 2.2);
  assert.equal(sDark.shadowStrokeStyle, "rgba(0, 0, 0, 0.65)");

  assert.equal(pDark.fillGradientStops, null);
  assert.equal(pDark.strokeStyle, "rgba(205, 214, 224, 0.88)");
  assert.equal(pDark.lineWidth, 1.5);
  assert.equal(pDark.shadowStrokeStyle, "rgba(0, 0, 0, 0.55)");
});

test("Shallow Depth & Hover Identity Edge Cases: non-finite values and <10km boundary", () => {
  assert.equal(formatQuakeDepthText(Number.NaN), "--");
  assert.equal(formatQuakeDepthText(Number.POSITIVE_INFINITY), "--");
  assert.equal(formatQuakeDepthText(9.99), "ごく浅い");
  assert.equal(formatQuakeDepthText(10.0), "10km");

  const nanHoverKey = stationHoverIdentityKey({
    areaCode: "",
    addr: "不明地点",
    lat: Number.NaN,
    lng: Number.NaN,
    kind: "predicted",
  });
  assert.equal(nanHoverKey, "|不明地点|NaN|NaN|predicted");
});

test("Arrival HUD Formatting: strips '(GPS)' jargon, defaults unset to 登録地点, and formats digital MM:SS countdown", () => {
  assert.equal(resolveHudLocationLabel("現在地(GPS)", "現在地(GPS)"), "現在地");
  assert.equal(resolveHudLocationLabel("東京都千代田区", "東京都千代田区"), "東京都千代田区");
  assert.equal(resolveHudLocationLabel("", ""), "登録地点");
  assert.equal(resolveHudLocationLabel(null, undefined), "登録地点");

  assert.equal(formatArrivalCountdownDigital(94), "01:34");
  assert.equal(formatArrivalCountdownDigital(93.1), "01:34");
  assert.equal(formatArrivalCountdownDigital(8.2), "00:09");
  assert.equal(formatArrivalCountdownDigital(0), "00:00");
  assert.equal(formatArrivalCountdownDigital(-10), "00:00");

  assert.equal(resolveArrivalHudSeverityTier(null), "tier-low");
  assert.equal(resolveArrivalHudSeverityTier(0), "tier-low");
  assert.equal(resolveArrivalHudSeverityTier(10), "tier-low");
  assert.equal(resolveArrivalHudSeverityTier(20), "tier-low");
  assert.equal(resolveArrivalHudSeverityTier(30), "tier-mid");
  assert.equal(resolveArrivalHudSeverityTier(40), "tier-mid");
  assert.equal(resolveArrivalHudSeverityTier(45), "tier-high");
  assert.equal(resolveArrivalHudSeverityTier(50), "tier-high");
  assert.equal(resolveArrivalHudSeverityTier(55), "tier-extreme");
  assert.equal(resolveArrivalHudSeverityTier(60), "tier-extreme");
  assert.equal(resolveArrivalHudSeverityTier(70), "tier-extreme");
});

test("Theme-Linked Intensity Circle Styles: blue stays standard while slate uses white border+shadow and dark uses dark edge+inner rim", () => {
  const blueObs = resolveIntensityCircleStyle("blue", "observed");
  assert.equal(blueObs.variant, "blue");
  assert.equal(blueObs.outerStrokeColor, "#0e151f");
  assert.equal(blueObs.innerRimColor, null);
  assert.equal(blueObs.dropShadowColor, null);

  const slatePred = resolveIntensityCircleStyle("slate", "predicted");
  assert.equal(slatePred.variant, "slate");
  assert.equal(slatePred.outerStrokeColor, "#ffffff");
  assert.ok(slatePred.dropShadowColor !== null);
  assert.ok(slatePred.innerRimColor !== null);

  const slateObs = resolveIntensityCircleStyle("slate", "observed");
  assert.equal(slateObs.variant, "slate");
  assert.equal(slateObs.outerStrokeColor, "#ffffff");
  assert.ok(slateObs.dropShadowColor !== null);

  const darkPred = resolveIntensityCircleStyle("dark", "predicted");
  assert.equal(darkPred.variant, "dark");
  assert.equal(darkPred.outerStrokeColor, "#060a12");
  assert.ok(darkPred.innerRimColor !== null);

  const darkObs = resolveIntensityCircleStyle("dark", "observed");
  assert.equal(darkObs.variant, "dark");
  assert.equal(darkObs.outerStrokeColor, "#060a12");
  assert.ok(darkObs.innerRimColor !== null);
});

test("Past EEW Replay Targets: matches ScalePrompt + DetailScale within ±120s, synthesizes ScalePrompt when missing, and rejects unrelated quakes", () => {
  const eew = {
    id: "eew-101",
    code: 556,
    time: "2026/05/01 12:00:05",
    issue: { type: "EEW", time: "2026/05/01 12:00:05" },
    earthquake: {
      originTime: "2026/05/01 12:00:00",
      time: "2026/05/01 12:00:00",
      maxScale: 50,
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.6, depth: 40, magnitude: 5.8 },
    },
    areas: [{ name: "福島県浜通り", scaleFrom: 45, scaleTo: 50 }],
  } as any;

  const rawPrompt = {
    id: "prompt-101",
    code: 551,
    time: "2026/05/01 12:01:40",
    issue: { type: "ScalePrompt", time: "2026/05/01 12:01:40" },
    earthquake: {
      time: "2026/05/01 12:00:00",
      maxScale: 50,
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.6, depth: 40, magnitude: 5.8 },
    },
    points: [{ addr: "福島県浜通り", pref: "福島県", scale: 50, isArea: true }],
  } as any;

  const rawDetail = {
    id: "detail-101",
    code: 551,
    time: "2026/05/01 12:04:10",
    issue: { type: "DetailScale", time: "2026/05/01 12:04:10" },
    earthquake: {
      time: "2026/05/01 12:00:02",
      maxScale: 50,
      hypocenter: { name: "福島県沖", latitude: 37.52, longitude: 141.58, depth: 40, magnitude: 5.9 },
    },
    points: [
      { addr: "いわき市小名浜", pref: "福島県", scale: 50, latitude: 36.94, longitude: 140.9 },
      { addr: "郡山市朝日", pref: "福島県", scale: 40, latitude: 37.4, longitude: 140.38 },
      { addr: "水戸市金町", pref: "茨城県", scale: 20, latitude: 36.37, longitude: 140.47 },
    ],
  } as any;

  const unrelatedDetail = {
    id: "detail-other",
    code: 551,
    time: "2026/05/01 14:30:00",
    issue: { type: "DetailScale", time: "2026/05/01 14:30:00" },
    earthquake: {
      time: "2026/05/01 14:25:00",
      maxScale: 30,
      hypocenter: { name: "熊本県熊本地方", latitude: 32.8, longitude: 130.7, depth: 10, magnitude: 4.1 },
    },
    points: [{ addr: "熊本市中央区", pref: "熊本県", scale: 30, latitude: 32.8, longitude: 130.7 }],
  } as any;

  // Case 1: Both raw ScalePrompt and DetailScale exist -> uses raw ScalePrompt (with test:true) and DetailScale
  const matchedWithPrompt = resolvePastEewReplayTargets(eew, [unrelatedDetail, rawPrompt, rawDetail]);
  assert.equal(matchedWithPrompt.hasConfirmedMatch, true);
  assert.equal(matchedWithPrompt.promptEvent?.issue?.type, "ScalePrompt");
  assert.equal(matchedWithPrompt.promptEvent?.test, true);
  assert.equal(matchedWithPrompt.promptEvent?.id, "prompt-101");
  assert.equal(matchedWithPrompt.detailEvent?.issue?.type, "DetailScale");
  assert.ok(!matchedWithPrompt.detailEvent?.test);

  // Case 2: Only DetailScale exists -> synthesizes ScalePrompt with isArea points >=30
  const matchedSynthesized = resolvePastEewReplayTargets(eew, [unrelatedDetail, rawDetail]);
  assert.equal(matchedSynthesized.hasConfirmedMatch, true);
  assert.equal(matchedSynthesized.promptEvent?.issue?.type, "ScalePrompt");
  assert.equal(matchedSynthesized.promptEvent?.test, true);
  assert.ok((matchedSynthesized.promptEvent?.points?.length ?? 0) >= 2);
  assert.ok(matchedSynthesized.promptEvent?.points?.every((p) => p.isArea === true && (scaleValue(p.scale) ?? 0) >= 30));
  assert.equal(matchedSynthesized.detailEvent?.id, "detail-101");

  // Case 3: No confirmed match (only unrelated quakes) -> hasConfirmedMatch is false
  const noMatch = resolvePastEewReplayTargets(eew, [unrelatedDetail]);
  assert.equal(noMatch.hasConfirmedMatch, false);
  assert.equal(noMatch.promptEvent, null);
  assert.equal(noMatch.detailEvent, null);
});

test("Past EEW Replay Timing: holds EEW continuously until ScalePrompt/userLoc S-wave and uses 180s timeout only for unmatched standalone EEWs", () => {
  const shallowUnmatched = computePastEewPhase1TargetElapsed({
    depthKm: 10,
    hypoLat: 35.6,
    hypoLon: 139.7,
    userLoc: null,
    hasConfirmedMatch: false,
  });
  assert.ok(shallowUnmatched.initialElapsedSec >= 3);
  assert.equal(shallowUnmatched.phase1DurationSec, 180);
  assert.equal(
    shallowUnmatched.phase1EndElapsedSec,
    shallowUnmatched.initialElapsedSec + shallowUnmatched.phase1DurationSec
  );

  // Deep 350km quake must start past depth-to-surface S delay so wave circles expand right away
  const deepMatched = computePastEewPhase1TargetElapsed({
    depthKm: 350,
    hypoLat: 33.0,
    hypoLon: 137.0,
    userLoc: null,
    hasConfirmedMatch: true,
  });
  assert.ok(deepMatched.initialElapsedSec > 60);
  assert.equal(deepMatched.phase1DurationSec, 16);

  // Nearby userLoc (~100km, S arrival ~29s < prompt ~75s): holds EEW continuously until ScalePrompt (~75s from origin)
  const nearbyUserMatched = computePastEewPhase1TargetElapsed({
    depthKm: 10,
    hypoLat: 35.68,
    hypoLon: 139.77,
    userLoc: { enabled: true, query: "水戸市", label: "水戸市", lat: 36.4, lon: 140.47 },
    hasConfirmedMatch: true,
  });
  assert.ok(nearbyUserMatched.userSTravelSec !== null && nearbyUserMatched.userSTravelSec > 20);
  assert.equal(nearbyUserMatched.phase1DurationSec, 70);

  // Distant userLoc (~300km, S arrival > 75s): extends past default prompt until S arrival + 3s
  const distantUserMatched = computePastEewPhase1TargetElapsed({
    depthKm: 10,
    hypoLat: 35.68,
    hypoLon: 139.77,
    userLoc: { enabled: true, query: "仙台市", label: "仙台市", lat: 38.27, lon: 140.87 },
    hasConfirmedMatch: true,
  });
  assert.ok(distantUserMatched.userSTravelSec !== null && distantUserMatched.userSTravelSec > 75);
  assert.ok(distantUserMatched.phase1DurationSec >= 75);
});

test("Past EEW Stepped Timeline: multi-report real deltas vs 1-report 3-stage (+0s M-0.5/+6s/+14s), continuous EEW until ScalePrompt, and 180s standalone fallback", () => {
  // 1. Single history API report -> auto-generates 3-stage progression (+0s 第1報 1-point M-0.5 -> +6s 第2報 M-0.2 -> +14s final warn+areas)
  const singleFinalEntry = {
    key: "hist_eew_final",
    groupKey: "G_501",
    serial: "6",
    serialNum: 6,
    source: "P2P" as const,
    receivedAt: 1000,
    announcedAtMs: parseJstTimeMs("2026/05/01 12:00:23"),
    isWarn: true,
    isFinal: true,
    time: "2026/05/01 12:00:23",
    label: "福島県沖",
    scale: 50,
    data: {
      id: "hist_eew_final",
      code: 556,
      isWarn: true,
      isFinal: true,
      time: "2026/05/01 12:00:23",
      issue: { type: "EEW", serial: "6", time: "2026/05/01 12:00:23", isFinal: true },
      earthquake: {
        originTime: "2026/05/01 12:00:00",
        maxScale: 50,
        hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.6, depth: 40, magnitude: 6.2 },
      },
      areas: [{ name: "福島県浜通り", scaleFrom: 45, scaleTo: 50 }],
    },
  } as any;

  const syntheticSteps = buildPastEewTimelineSteps(singleFinalEntry, [singleFinalEntry]);
  assert.equal(syntheticSteps.length, 3);
  assert.equal(syntheticSteps[0].offsetFromClickSec, 0);
  assert.equal(syntheticSteps[0].isSynthetic, true);
  assert.equal(syntheticSteps[0].entry.serial, "1");
  assert.equal(syntheticSteps[0].entry.isWarn, false);
  assert.equal(syntheticSteps[0].entry.data.isOnePoint, true);
  assert.equal(syntheticSteps[0].entry.data.earthquake?.hypocenter?.magnitude, 5.7);
  assert.deepEqual(syntheticSteps[0].entry.data.areas, []);

  assert.equal(syntheticSteps[1].offsetFromClickSec, 6);
  assert.equal(syntheticSteps[1].isSynthetic, true);
  assert.equal(syntheticSteps[1].entry.isWarn, false);
  assert.equal(syntheticSteps[1].entry.data.isOnePoint, false);
  assert.equal(syntheticSteps[1].entry.data.earthquake?.hypocenter?.magnitude, 6.0);

  assert.equal(syntheticSteps[2].offsetFromClickSec, 14);
  assert.equal(syntheticSteps[2].isSynthetic, false);
  assert.equal(syntheticSteps[2].entry.isWarn, true);
  assert.equal(syntheticSteps[2].entry.isFinal, true);
  assert.equal(syntheticSteps[2].entry.data.areas?.length, 1);

  // 2. Multi-report live group -> replays real issuedAt deltas starting from 第1報 when latest is clicked
  const rep1 = {
    ...singleFinalEntry,
    key: "live_rep_1",
    serial: "1",
    serialNum: 1,
    isWarn: false,
    isFinal: false,
    announcedAtMs: parseJstTimeMs("2026/05/01 12:00:05"),
    time: "2026/05/01 12:00:05",
    data: { ...singleFinalEntry.data, id: "live_rep_1", isWarn: false, areas: [] },
  };
  const rep2 = {
    ...singleFinalEntry,
    key: "live_rep_2",
    serial: "3",
    serialNum: 3,
    isWarn: true,
    isFinal: false,
    announcedAtMs: parseJstTimeMs("2026/05/01 12:00:14"),
    time: "2026/05/01 12:00:14",
    data: { ...singleFinalEntry.data, id: "live_rep_2", isWarn: true },
  };
  const rep3 = {
    ...singleFinalEntry,
    key: "live_rep_3",
    serial: "5",
    serialNum: 5,
    isWarn: true,
    isFinal: true,
    announcedAtMs: parseJstTimeMs("2026/05/01 12:00:26"),
    time: "2026/05/01 12:00:26",
    data: { ...singleFinalEntry.data, id: "live_rep_3", isWarn: true, isFinal: true },
  };
  const realSteps = buildPastEewTimelineSteps(rep3, [rep3, rep1, rep2]);
  assert.equal(realSteps.length, 3);
  assert.equal(realSteps[0].isSynthetic, false);
  assert.equal(realSteps[0].offsetFromClickSec, 0);
  assert.equal(realSteps[1].offsetFromClickSec, 9);
  assert.equal(realSteps[2].offsetFromClickSec, 21);

  // 3. ScalePrompt (+90s) and DetailScale (+210s): EEW stays active continuously with waitForPromptSec = 0 until ScalePrompt (+90s), then 10s DetailScale auto-return
  const rawPrompt = {
    id: "p_90",
    code: 551,
    time: "2026/05/01 12:01:30",
    issue: { type: "ScalePrompt", time: "2026/05/01 12:01:30" },
    earthquake: { time: "2026/05/01 12:00:00", maxScale: 50, hypocenter: { name: "福島県沖" } },
    points: [{ addr: "福島県浜通り", pref: "福島県", scale: 50, isArea: true }],
  } as any;
  const rawDetail = {
    id: "d_210",
    code: 551,
    time: "2026/05/01 12:03:30",
    issue: { type: "DetailScale", time: "2026/05/01 12:03:30" },
    earthquake: {
      time: "2026/05/01 12:00:00",
      maxScale: 50,
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.6, depth: 40, magnitude: 6.2 },
    },
    points: [{ addr: "いわき市小名浜", pref: "福島県", scale: 50, latitude: 36.94, longitude: 140.9 }],
  } as any;
  const targets = resolvePastEewReplayTargets(singleFinalEntry.data, [rawPrompt, rawDetail]);
  const realPlan = computePastEewTimeline({
    eewData: singleFinalEntry.data,
    steps: realSteps,
    targets,
    depthKm: 40,
    hypoLat: 37.5,
    hypoLon: 141.6,
    userLoc: null,
  });
  assert.equal(realPlan.waitForPromptSec, 0);
  assert.equal(
    realPlan.phase1EndElapsedSec,
    realPlan.initialElapsedSec + realPlan.phase1DurationSec
  );
  assert.ok(Math.abs(realPlan.phase1EndElapsedSec - 90) < 1);
  assert.ok(Math.abs(realPlan.promptStartElapsedSec - 90) < 1);
  assert.ok(Math.abs(realPlan.promptToDetailDelaySec - 120) < 1);
  assert.equal(realPlan.detailHoldSec, 10);

  // 4. Unmatched standalone EEW -> stays active 180s (3 min) then auto-returns to live
  const unmatchedTargets = resolvePastEewReplayTargets(singleFinalEntry.data, []);
  const unmatchedPlan = computePastEewTimeline({
    eewData: singleFinalEntry.data,
    steps: realSteps,
    targets: unmatchedTargets,
    depthKm: 40,
    hypoLat: 37.5,
    hypoLon: 141.6,
    userLoc: null,
  });
  assert.equal(unmatchedPlan.phase1DurationSec, 180);
  assert.equal(unmatchedPlan.waitForPromptSec, 0);
  assert.equal(unmatchedPlan.detailHoldSec, 0);
});

test("Live EEW Expiry & LocalStorage Persistence: keeps EEW active 180s for standalone EEW, extends for userLoc S-wave, and retains newest 50 reports", () => {
  const baseFirst = 1_700_000_000_000;
  // First report -> 180s standalone fallback (confirmed report releases immediately via maybeReleaseEewLockForQuake)
  assert.equal(
    computeLiveEewExpiresAt({
      firstActivatedAtMs: baseFirst,
      lastUpdateAtMs: baseFirst,
      userLoc: null,
    }),
    baseFirst + 180_000
  );
  // Subsequent update keeps full 180s from first activation without premature 30s/55s cutoff
  assert.equal(
    computeLiveEewExpiresAt({
      firstActivatedAtMs: baseFirst,
      lastUpdateAtMs: baseFirst + 40_000,
      userLoc: null,
    }),
    baseFirst + 180_000
  );
  // Very distant userLoc (~900km, S-wave > 180s): extends past 180s until S-wave passes + 3s
  const originMs = parseJstTimeMs("2026/05/01 12:00:00");
  const extendedExp = computeLiveEewExpiresAt({
    firstActivatedAtMs: baseFirst,
    lastUpdateAtMs: baseFirst,
    originMs,
    depthKm: 10,
    hypoLat: 35.68,
    hypoLon: 139.77,
    userLoc: { enabled: true, query: "札幌市", label: "札幌市", lat: 43.06, lon: 141.35 },
    nowMs: baseFirst,
    syncedNowMsVal: originMs + 5_000,
  });
  assert.ok(extendedExp > baseFirst + 180_000);

  // Storage helper preserves newest 50 individual reports (1st..Final) even when older history is appended
  const makeEntry = (idx: number, isTest = false) => ({
    key: `eew_${idx}`,
    groupKey: `G_${Math.floor(idx / 3)}`,
    serial: String((idx % 3) + 1),
    serialNum: (idx % 3) + 1,
    source: "WOLFX" as const,
    receivedAt: 1_700_000_000_000 + idx * 1000,
    announcedAtMs: 1_700_000_000_000 + idx * 1000,
    isWarn: false,
    isFinal: idx % 3 === 2,
    time: `2026/05/01 12:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}`,
    label: "テスト震源",
    scale: 30,
    data: {
      id: `eew_${idx}`,
      code: 556,
      test: isTest,
      time: "2026/05/01 12:00:00",
    },
  });

  // Put older entries first and newest entries mixed in, plus duplicates & a test entry
  const mixed = [
    makeEntry(5),
    makeEntry(1),
    makeEntry(64),
    makeEntry(65, true), // test entry must be filtered out
    ...Array.from({ length: 64 }, (_, i) => makeEntry(i)),
  ];
  const saved = selectNewestEewEntriesForStorage(mixed as any, 50);
  assert.equal(saved.length, 50);
  assert.equal(saved[0].key, "eew_64");
  assert.equal(saved[49].key, "eew_15");
  assert.ok(saved.every((e) => !e.data.test));

  const reloaded = sanitizeLoadedEewEntries([...saved, { bad: true }, makeEntry(99, true)], 50);
  assert.equal(reloaded.length, 50);
  assert.equal(reloaded[0].key, "eew_64");
});

test("3-Stage Confirmed Flow: hides top-right prompt hypo card until Destination arrives, builds side list progression, and schedules Phase 2 replay cleanly", () => {
  const eewRef: any = {
    id: "EEW_3STAGE_1",
    time: "2026/06/01 10:00:05",
    issue: { type: "EEW", time: "2026/06/01 10:00:05" },
    earthquake: {
      time: "2026/06/01 10:00:00",
      originTime: "2026/06/01 10:00:00",
      maxScale: 50,
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.6, depth: 40, magnitude: 6.1 },
    },
  };

  const scalePromptOnly: any = {
    id: "JMA_PROMPT_3S",
    time: "2026/06/01 10:01:20",
    issue: { type: "ScalePrompt", time: "2026/06/01 10:01:20" },
    earthquake: {
      time: "2026/06/01 10:00:00",
      originTime: "2026/06/01 10:00:00",
      maxScale: 50,
      hypocenter: { name: "震源調査中", latitude: null, longitude: null, depth: null, magnitude: null },
    },
    points: [{ addr: "福島県中通り", scale: 50, isArea: true }],
  };

  // Stage 1: ScalePrompt only -> even if EEW exists in history, prompt hypo card MUST stay hidden
  const stage1Related = findRelatedQuakeInfo(scalePromptOnly, [scalePromptOnly], [
    {
      key: "eew_3stage",
      groupKey: "EEW_3STAGE_1",
      serial: "1",
      serialNum: 1,
      source: "WOLFX",
      receivedAt: 1,
      isWarn: true,
      isFinal: true,
      time: eewRef.time,
      label: "福島県沖",
      scale: 50,
      data: eewRef,
    },
  ] as any);
  assert.equal(shouldShowPromptHypoCard("prompt", scalePromptOnly, stage1Related), false);

  const side1 = buildConfirmedSideReports({
    selConfirmed: scalePromptOnly,
    selected: scalePromptOnly,
    history: [scalePromptOnly],
  });
  assert.deepEqual(
    side1.items.map((i) => i.stage),
    ["prompt"]
  );
  assert.equal(side1.activeKey, `${scalePromptOnly.id}:prompt`);

  // Stage 2: Destination arrives -> side list has [destination, prompt] with destination active,
  // and prompt hypo card becomes visible while square icons remain intact
  const destEvent: any = {
    id: "JMA_DEST_3S",
    time: "2026/06/01 10:02:00",
    issue: { type: "Destination", time: "2026/06/01 10:02:00" },
    earthquake: {
      time: "2026/06/01 10:00:00",
      originTime: "2026/06/01 10:00:00",
      maxScale: -1,
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.6, depth: 40, magnitude: 6.2 },
    },
    points: [],
  };

  const side2 = buildConfirmedSideReports({
    selConfirmed: destEvent,
    selected: destEvent,
    history: [destEvent, scalePromptOnly],
  });
  assert.deepEqual(
    side2.items.map((i) => ({ stage: i.stage, label: i.label })),
    [
      { stage: "destination", label: "震源情報" },
      { stage: "prompt", label: "震度速報 震度5+" },
    ]
  );
  assert.equal(side2.activeKey, `${destEvent.id}:destination`);

  const destItemEvent = side2.items[0].event;
  assert.equal(destItemEvent.points?.length, 1);
  assert.equal(destItemEvent.earthquake?.maxScale, 50);
  const destRelated = findRelatedQuakeInfo(destItemEvent, [destEvent, scalePromptOnly], []);
  assert.equal(shouldShowPromptHypoCard("prompt", destItemEvent, destRelated), true);

  // Even after Stage 2 enriches ScalePrompt in history, clicking 震度速報 keeps hypoPending:true and hides the card
  const promptPreviewItem = side2.items[1].event;
  assert.equal(promptPreviewItem.hypoPending, true);
  const promptPreviewRelated = findRelatedQuakeInfo(promptPreviewItem, [destEvent, scalePromptOnly], []);
  assert.equal(shouldShowPromptHypoCard("prompt", promptPreviewItem, promptPreviewRelated), false);

  // Stage 3: DetailScale arrives -> [detail, destination, prompt] with detail active
  const detailEvent: any = {
    id: "JMA_DETAIL_3S",
    time: "2026/06/01 10:03:20",
    issue: { type: "DetailScale", time: "2026/06/01 10:03:20" },
    earthquake: {
      time: "2026/06/01 10:00:00",
      originTime: "2026/06/01 10:00:00",
      maxScale: 50,
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.6, depth: 40, magnitude: 6.2 },
    },
    points: [{ addr: "福島市桜木町", pref: "福島県", scale: 50, latitude: 37.75, longitude: 140.47, isArea: false }],
  };

  const side3 = buildConfirmedSideReports({
    selConfirmed: detailEvent,
    selected: detailEvent,
    history: [detailEvent, destEvent, scalePromptOnly],
  });
  assert.deepEqual(
    side3.items.map((i) => i.stage),
    ["detail", "destination", "prompt"]
  );
  assert.equal(side3.activeKey, `${detailEvent.id}:detail`);

  // Replay targets & timeline:
  // 1) With explicit Destination report: uses real Destination timing (~40s after ScalePrompt)
  const targetsWithDest = resolvePastEewReplayTargets(eewRef, [detailEvent, destEvent, scalePromptOnly]);
  assert.equal(targetsWithDest.hasConfirmedMatch, true);
  assert.equal(targetsWithDest.promptEvent?.hypoPending, true);
  assert.equal(targetsWithDest.promptEvent?.earthquake?.hypocenter?.name, "震源調査中");
  assert.equal(targetsWithDest.destinationEvent?.issue?.type, "Destination");
  assert.equal(targetsWithDest.destinationEvent?.points?.length, 1);
  assert.equal(targetsWithDest.destinationEvent?.earthquake?.hypocenter?.name, "福島県沖");

  const eewEntryObj: any = {
    key: "eew_3stage_1",
    groupKey: "EEW_3STAGE_1",
    serial: "1",
    serialNum: 1,
    source: "WOLFX",
    receivedAt: 1,
    announcedAtMs: parseJstTimeMs("2026/06/01 10:00:05"),
    isWarn: true,
    isFinal: true,
    time: eewRef.time,
    label: "福島県沖",
    scale: 50,
    data: eewRef,
  };
  const steps = buildPastEewTimelineSteps(eewEntryObj, [eewEntryObj]);

  const planWithDest = computePastEewTimeline({
    eewData: eewRef,
    steps,
    targets: targetsWithDest,
    depthKm: 40,
    hypoLat: 37.5,
    hypoLon: 141.6,
    userLoc: null,
  });
  assert.ok(Math.abs(planWithDest.promptToDestDelaySec - 40) < 1);
  assert.ok(Math.abs(planWithDest.destToDetailDelaySec - 80) < 1);
  assert.ok(
    Math.abs(planWithDest.promptToDestDelaySec + planWithDest.destToDetailDelaySec - planWithDest.promptToDetailDelaySec) <
      0.001
  );

  // 2) Without explicit Destination report in history -> synthesizes Phase 2 ~25s after ScalePrompt
  const targetsNoDest = resolvePastEewReplayTargets(eewRef, [detailEvent, scalePromptOnly]);
  assert.equal(targetsNoDest.destinationEvent?.issue?.type, "Destination");
  assert.equal(targetsNoDest.destinationEvent?.earthquake?.hypocenter?.name, "福島県沖");
  const planNoDest = computePastEewTimeline({
    eewData: eewRef,
    steps,
    targets: targetsNoDest,
    depthKm: 40,
    hypoLat: 37.5,
    hypoLon: 141.6,
    userLoc: null,
  });
  assert.equal(planNoDest.promptToDestDelaySec, 25);
  assert.ok(Math.abs(planNoDest.destToDetailDelaySec - (planNoDest.promptToDetailDelaySec - 25)) < 0.001);
});









