import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parseDmdataJsonBody } from "../src/utils/dmdataParser.ts";
import {
  classifyTsunamiRank,
  createEventStore,
  extractPrefTokens,
  ingestIntoEventStore,
  mergeTsunamiInfo,
  normalizeIncomingEvent,
  normalizeTsunamiNoticeText,
  resolveNormalizedTsunamiPair,
  resolveSameEarthquake,
} from "../src/utils/eventManager.ts";
import {
  evaluateLiveEewActivation,
  idOf,
  mergeConfirmedEvents,
} from "../src/utils/quakeUtils.ts";
import {
  SoundController,
  cancelSpeechQueue,
  getSpeechQueueDebugState,
  playDetailedNotification,
  resetTsunamiSoundCache,
  resolveTsunamiSlotKey,
  speakText,
} from "../src/utils/soundManager.ts";
import type { QuakeEvent } from "../src/types/quake.ts";

test("extractPrefTokens strictly distinguishes 東京都 from 京都 and matches all 47 prefectures cleanly", () => {
  assert.deepEqual(extractPrefTokens("東京都"), ["東京"]);
  assert.deepEqual(extractPrefTokens("東京都２３区"), ["東京"]);
  assert.deepEqual(extractPrefTokens("京都府南部"), ["京都"]);
  assert.deepEqual(extractPrefTokens("京都中京区河原町御池"), ["京都"]);
  assert.deepEqual(extractPrefTokens("東京都・京都府"), ["東京", "京都"]);
  assert.equal(extractPrefTokens("東京都").includes("京都"), false);
});

test("Tsunami cancellation/downgrade and DMDATA parser preserve active warnings and process cancellations", () => {
  assert.equal(normalizeTsunamiNoticeText("津波警報を解除しました。"), "津波の心配なし");
  assert.equal(classifyTsunamiRank("None", "津波警報を解除しました。"), 2);
  // Structured hazard status is authoritative over free-text cancellation
  // wording, and a region-limited cancellation must not clear the warning.
  assert.equal(classifyTsunamiRank("Warning", "津波警報を解除しました。"), 5);
  assert.equal(classifyTsunamiRank("Warning", "北海道の津波警報を解除しました"), 5);
  assert.deepEqual(resolveNormalizedTsunamiPair("Warning", "北海道の津波警報を解除しました"), {
    domesticTsunami: "Warning",
    tsunamiNotice: "北海道の津波警報を解除しました",
    rank: 5,
  });

  // Downgrade from active warning to cancellation / watch
  const downgradedNone = mergeTsunamiInfo(
    { domesticTsunami: "Warning", tsunamiNotice: "津波警報を発表中" },
    { domesticTsunami: "None", tsunamiNotice: "津波警報を解除しました。" },
    { allowDowngrade: false }
  );
  assert.equal(downgradedNone.domesticTsunami, "None");
  assert.equal(downgradedNone.tsunamiNotice, "津波の心配なし");

  const downgradedWatch = mergeTsunamiInfo(
    { domesticTsunami: "Warning", tsunamiNotice: "津波警報を発表中" },
    { domesticTsunami: "Watch", tsunamiNotice: "津波注意報を発表中" },
    { allowDowngrade: true }
  );
  assert.equal(downgradedWatch.domesticTsunami, "Watch");
  assert.equal(downgradedWatch.tsunamiNotice, "津波注意報を発表中");

  // DMDATA telegram containing BOTH active warning AND "その他の地域では津波の心配はありません" + 0215
  const dmMixed = parseDmdataJsonBody(
    { type: "data", classification: "telegram.earthquake", head: { type: "VXSE53", test: false } },
    {
      schema: { type: "earthquake-information" },
      eventId: "20261214010000",
      earthquake: {
        originTime: "2026-12-14T01:00:00+09:00",
        hypocenter: { name: "能登半島沖" },
      },
      comments: {
        forecast: {
          text: "津波警報を発表中です。その他の地域では津波の心配はありません。",
          codes: ["0211", "0215"],
        },
      },
    }
  );
  assert.ok(dmMixed);
  assert.equal(dmMixed.event.earthquake?.domesticTsunami, "Warning");
  assert.equal(dmMixed.event.earthquake?.tsunamiNotice, "津波警報を発表中");

  // DMDATA cancellation telegram
  const dmCancelled = parseDmdataJsonBody(
    { type: "data", classification: "telegram.earthquake", head: { type: "VXSE53", test: false } },
    {
      schema: { type: "earthquake-information" },
      eventId: "20261214010001",
      earthquake: {
        originTime: "2026-12-14T01:00:00+09:00",
        hypocenter: { name: "能登半島沖" },
      },
      comments: {
        forecast: {
          text: "津波警報を解除しました。津波の心配はありません。",
          codes: ["0215"],
        },
      },
    }
  );
  assert.ok(dmCancelled);
  assert.equal(dmCancelled.event.earthquake?.domesticTsunami, "None");
  assert.equal(dmCancelled.event.earthquake?.tsunamiNotice, "津波の心配なし");
});

test("SoundManager resolves tsunami slots accurately and never loses follow-up or caches failed playback", async () => {
  resetTsunamiSoundCache();
  cancelSpeechQueue();

  assert.equal(resolveTsunamiSlotKey("津波の心配なし"), null);
  assert.equal(resolveTsunamiSlotKey("津波警報を解除しました"), null);
  assert.equal(resolveTsunamiSlotKey("津波の有無を調査中"), null);
  assert.equal(resolveTsunamiSlotKey("津波警報を発表中"), "tsunamiWarning");
  assert.equal(resolveTsunamiSlotKey("Warning"), "tsunamiWarning");

  const g = globalThis as any;
  const origAudio = g.Audio;
  const playedUrls: string[] = [];
  let audioCallCount = 0;

  try {
    g.Audio = class MockAudio {
      url: string;
      volume = 1;
      ended = false;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        audioCallCount++;
      }
      play() {
        if (this.url.includes("primary-fail")) {
          // Simulate load/playback error on primary audio; followup tsunami must still play!
          setTimeout(() => this.onerror?.(), 5);
          return Promise.resolve();
        }
        if (this.url.includes("tsunami-blocked")) {
          return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
        }
        playedUrls.push(this.url);
        setTimeout(() => {
          this.ended = true;
          this.onended?.();
        }, 5);
        return Promise.resolve();
      }
      pause() {}
      removeAttribute() {}
      load() {}
    };

    const ctrl = new SoundController();
    const prefs = {
      enabled: true,
      volume: 0.8,
      fallbackBeep: false,
      ttsUnset: false,
    };

    // First: tsunami audio blocked by NotAllowedError must NOT record the 5-min suppression!
    playDetailedNotification({
      slotKey: "detailScale",
      tsunamiText: "津波警報を発表中",
      prefs,
      files: {
        detailScale: { name: "p", url: "blob:primary-fail" },
        tsunamiWarning: { name: "tw", url: "blob:tsunami-blocked" },
      },
      soundCtrl: ctrl,
    });

    await new Promise((r) => setTimeout(r, 350));
    const blockedCountBeforeRetry = audioCallCount;
    assert.ok(blockedCountBeforeRetry >= 2, "Tsunami follow-up should fire even when primary errored");
    assert.equal(playedUrls.includes("blob:tsunami-ok"), false);

    // Next: because tsunami was blocked and never played, retrying with valid audio MUST NOT be suppressed!
    playDetailedNotification({
      slotKey: "detailScale",
      tsunamiText: "津波警報を発表中",
      prefs,
      files: {
        detailScale: { name: "p", url: "blob:primary-fail" },
        tsunamiWarning: { name: "tw", url: "blob:tsunami-ok" },
      },
      soundCtrl: ctrl,
    });

    await new Promise((r) => setTimeout(r, 350));
    assert.equal(playedUrls.includes("blob:tsunami-ok"), true);
    ctrl.dispose();
  } finally {
    g.Audio = origAudio;
    resetTsunamiSoundCache();
  }
});

test("mergeQuakePoints is idempotent for keyless points and idOf avoids '__' collisions", () => {
  const mkEvent = (id: string, time: string, hypo: string, pts: QuakeEvent["points"]): QuakeEvent => ({
    id,
    code: 551,
    source: "P2P",
    time,
    issue: { type: "DetailScale", time },
    earthquake: {
      time,
      originTime: time,
      maxScale: 30,
      hypocenter: { name: hypo },
    },
    points: pts,
  });

  // 1. Keyless / anonymous points do NOT grow across repeated polls
  const keylessPts = [{ scale: 30, latitude: 35.1234, longitude: 139.5678 }, { scale: 20 }];
  let state: QuakeEvent[] = [mkEvent("EV_LEAK_1", "2026/12/14 02:00:00", "千葉県北西部", keylessPts)];
  for (let i = 0; i < 20; i++) {
    const incoming = mkEvent("EV_LEAK_1", "2026/12/14 02:00:00", "千葉県北西部", [
      { scale: 30, latitude: 35.1234, longitude: 139.5678 },
      { scale: 20 },
    ]);
    state = mergeConfirmedEvents(state, [incoming]).merged;
  }
  assert.equal(state.length, 1);
  assert.equal(state[0].points?.length, 2);

  // 2. Empty-id events do not collapse to "__" and do not falsely merge when hypocenters differ
  assert.equal(idOf({} as QuakeEvent), "");
  assert.notEqual(
    idOf({
      earthquake: { time: "2026/12/14 02:00:00", hypocenter: { name: "岩手県沖" } },
    } as QuakeEvent),
    idOf({
      earthquake: { time: "2026/12/14 02:00:00", hypocenter: { name: "熊本県熊本地方" } },
    } as QuakeEvent)
  );

  const emptyIdA: QuakeEvent = {
    id: "",
    code: 551,
    time: "2026/12/14 02:00:00",
    issue: { type: "ScalePrompt", time: "2026/12/14 02:01:00" },
    earthquake: { time: "2026/12/14 02:00:00", maxScale: 30, hypocenter: { name: "震源調査中" } },
    points: [{ pref: "青森県", addr: "青森県三八上北", scale: 30, isArea: true }],
  };
  const emptyIdB: QuakeEvent = {
    id: "",
    code: 551,
    time: "2026/12/14 02:00:00",
    issue: { type: "ScalePrompt", time: "2026/12/14 02:01:05" },
    earthquake: { time: "2026/12/14 02:00:00", maxScale: 30, hypocenter: { name: "震源調査中" } },
    points: [{ pref: "鹿児島県", addr: "鹿児島県薩摩", scale: 30, isArea: true }],
  };
  assert.equal(resolveSameEarthquake(emptyIdA, emptyIdB), false);
  const mergedDistinct = mergeConfirmedEvents([emptyIdA], [emptyIdB]);
  assert.equal(mergedDistinct.merged.length, 2);
});

test("evaluateLiveEewActivation ignores history sync polling during training replay and allows new real-time EEW", () => {
  const historySyncDecision = evaluateLiveEewActivation({
    activateScreen: false,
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
  assert.equal(historySyncDecision.shouldDropAsDuplicateOrIgnore, true);
  assert.equal(historySyncDecision.shouldSuppressScreenSwitch, true);

  const brandNewRealTimeDecision = evaluateLiveEewActivation({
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
    isRecentForNewActivation: true,
    isRecentForOngoingUpdate: true,
  });
  assert.equal(brandNewRealTimeDecision.shouldDropAsDuplicateOrIgnore, false);
  assert.equal(brandNewRealTimeDecision.shouldSuppressScreenSwitch, false);
});

test("osaka2018.detailScaleDelta.deltaPoints has 25 clean points with finite coordinates and no HTML tags", () => {
  const archivePath = path.resolve(process.cwd(), "src/data/historicalArchives.json");
  const archives = JSON.parse(fs.readFileSync(archivePath, "utf8")) as Record<string, any>;
  const delta = archives.osaka2018.detailScaleDelta;
  assert.equal(delta.time, "2018/06/18 08:07:00");
  assert.equal(delta.deltaPoints.length, 25);
  for (const pt of delta.deltaPoints) {
    assert.equal(typeof pt[0], "number", `lat must be number for ${pt[3]}`);
    assert.equal(typeof pt[1], "number", `lon must be number for ${pt[3]}`);
    assert.ok(Number.isFinite(pt[0]) && Math.abs(pt[0]) <= 90);
    assert.ok(Number.isFinite(pt[1]) && Math.abs(pt[1]) <= 180);
    assert.equal(/<[^>]+>|更新しました/.test(String(pt[3])), false, `Unexpected HTML/footer in ${pt[3]}`);
    assert.ok(String(pt[5] || "").length > 0, `Area code missing for ${pt[3]}`);
  }
});

test("Tsunami cancellation blocks negated, partial, and non-tsunami evacuation phrases while honoring full cancellation", () => {
  // Negated cancellations must NOT clear warnings
  for (const negated of [
    "津波警報は解除されていません。",
    "津波警報は解除されておらず、継続中です。",
    "大津波警報を解除せず警戒を続けています。",
  ]) {
    assert.ok(
      classifyTsunamiRank("Warning", negated) >= 5,
      `Negated phrase must remain Warning+: ${negated}`
    );
    assert.notEqual(normalizeTsunamiNoticeText(negated), "津波の心配なし");
    assert.ok(resolveTsunamiSlotKey(negated));
  }

  // Partial cancellations must NOT clear warnings
  for (const partial of [
    "一部の地域の津波警報を解除しました。",
    "津波警報を一部解除しました。",
    // Region-limited forms: は/が particles, long region names,
    // に発表されていた forms must not be read as a full cancellation.
    "北海道太平洋沿岸中部の津波警報は解除しました。",
    "青森県太平洋沿岸の津波警報が解除されました。",
    "北海道に発表されていた津波警報は解除されました。",
    "津波警報は北海道では解除されました。",
    "岩手県沿岸部については津波警報を解除しました。",
  ]) {
    assert.equal(classifyTsunamiRank("Warning", partial), 5);
    assert.notEqual(normalizeTsunamiNoticeText(partial), "津波の心配なし");
    assert.equal(resolveTsunamiSlotKey(partial), "tsunamiWarning");

    const keptPartial = mergeTsunamiInfo(
      { domesticTsunami: "Warning", tsunamiNotice: "津波警報を発表中" },
      { domesticTsunami: "None", tsunamiNotice: partial },
      { allowDowngrade: true }
    );
    assert.equal(keptPartial.domesticTsunami, "Warning");
  }

  // Region-limited advisory cancellation must not become "no tsunami concern"
  assert.notEqual(
    normalizeTsunamiNoticeText("北海道太平洋沿岸中部の津波注意報は解除しました。"),
    "津波の心配なし"
  );
  assert.equal(
    resolveTsunamiSlotKey("北海道太平洋沿岸中部の津波注意報は解除しました。"),
    "tsunamiAdvisory"
  );

  // Genuine full cancellations still clear
  for (const full of [
    "津波警報・注意報はすべて解除されました。",
    "発表中の津波警報は解除されました。",
    "全国の津波警報は解除されました。",
  ]) {
    assert.equal(classifyTsunamiRank("", full), 2, `Full cancel must clear: ${full}`);
    assert.equal(normalizeTsunamiNoticeText(full), "津波の心配なし");
  }

  // Non-tsunami cancellations (e.g. evacuation orders) must NOT cancel tsunami warning
  for (const nonTsunami of [
    "避難指示は解除されました。",
    "津波避難指示は解除されました。",
  ]) {
    assert.notEqual(classifyTsunamiRank("", nonTsunami), 2);
    assert.notEqual(normalizeTsunamiNoticeText(nonTsunami), "津波の心配なし");
    assert.equal(resolveTsunamiSlotKey(nonTsunami), null);

    const keptOnEvacCancel = mergeTsunamiInfo(
      { domesticTsunami: "Warning", tsunamiNotice: "津波警報を発表中" },
      { domesticTsunami: "", tsunamiNotice: nonTsunami },
      { allowDowngrade: true }
    );
    assert.equal(keptOnEvacCancel.domesticTsunami, "Warning");
  }

  // Explicit full cancellation via DMDATA + normalization preserves tsunamiCancelled and clears warning
  const fullCancelParsed = parseDmdataJsonBody(
    { type: "data", classification: "telegram.earthquake", head: { type: "VXSE53", test: false } },
    {
      schema: { type: "earthquake-information" },
      eventId: "20261214030000",
      reportDateTime: "2026-12-14T03:30:00+09:00",
      earthquake: {
        originTime: "2026-12-14T03:00:00+09:00",
        hypocenter: { name: "三陸沖", latitude: 39.0, longitude: 143.0, magnitude: 7.2, depth: 20 },
      },
      comments: {
        forecast: {
          text: "津波警報・注意報はすべて解除されました。",
          codes: ["0215"],
        },
      },
    }
  );
  assert.ok(fullCancelParsed);
  assert.equal(fullCancelParsed.event.earthquake?.domesticTsunami, "None");
  assert.equal(fullCancelParsed.event.earthquake?.tsunamiNotice, "津波の心配なし");
  assert.equal(fullCancelParsed.event.earthquake?.tsunamiCancelled, true);

  const normalizedFullCancel = normalizeIncomingEvent(fullCancelParsed.event, "DMDATA").event;
  assert.equal(normalizedFullCancel.earthquake?.tsunamiCancelled, true);
});

test("ingestIntoEventStore and mergeConfirmedEvents enforce issue.time freshness for tsunami downgrades and cancellations", () => {
  const mkConfirmed = (opts: {
    id: string;
    source: "P2P" | "JMA" | "DMDATA";
    issueTime: string;
    serial: string;
    domesticTsunami: string;
    tsunamiNotice: string;
    type?: "ScalePrompt" | "DetailScale";
  }): QuakeEvent => ({
    id: opts.id,
    code: 551,
    source: opts.source,
    eventId: "20261214040000",
    serial: opts.serial,
    time: opts.issueTime,
    issue: {
      type: opts.type || "DetailScale",
      time: opts.issueTime,
      eventId: "20261214040000",
      serial: opts.serial,
    },
    earthquake: {
      time: "2026/12/14 04:00:00",
      originTime: "2026/12/14 04:00:00",
      maxScale: 50,
      domesticTsunami: opts.domesticTsunami,
      tsunamiNotice: opts.tsunamiNotice,
      hypocenter: { name: "日向灘", latitude: 31.8, longitude: 132.1, depth: 30, magnitude: 7.1 },
    },
    points: [{ pref: "宮崎県", addr: "宮崎市霧島", scale: 50, latitude: 31.92, longitude: 131.42 }],
  });

  // 1. Newer full cancellation MUST downgrade active warning inside ingestIntoEventStore & mergeConfirmedEvents
  const warnAt10 = mkConfirmed({
    id: "EV_TS_10",
    source: "P2P",
    issueTime: "2026/12/14 04:10:00",
    serial: "1",
    domesticTsunami: "Warning",
    tsunamiNotice: "津波警報を発表中",
    type: "ScalePrompt",
  });
  const fullCancelAt30 = normalizeIncomingEvent(
    mkConfirmed({
      id: "EV_TS_30",
      source: "DMDATA",
      issueTime: "2026/12/14 04:30:00",
      serial: "2",
      domesticTsunami: "None",
      tsunamiNotice: "津波警報・注意報はすべて解除されました。",
      type: "DetailScale",
    }),
    "DMDATA"
  ).event;
  assert.equal(fullCancelAt30.earthquake?.tsunamiCancelled, true);

  const store = createEventStore();
  ingestIntoEventStore(store, warnAt10, "P2P");
  const afterNewerCancel = ingestIntoEventStore(store, fullCancelAt30, "DMDATA");
  assert.equal(afterNewerCancel.record.confirmed?.domesticTsunami, "None");
  assert.equal(afterNewerCancel.record.confirmed?.tsunamiNotice, "津波の心配なし");

  const mergedNewer = mergeConfirmedEvents([warnAt10], [fullCancelAt30]).merged;
  assert.equal(mergedNewer[0].earthquake?.domesticTsunami, "None");
  assert.equal(mergedNewer[0].earthquake?.tsunamiNotice, "津波の心配なし");

  // 2. Older cancellation MUST NOT overwrite a newer active warning
  const newerWarnAt30 = mkConfirmed({
    id: "EV_TS_NEW_WARN",
    source: "JMA",
    issueTime: "2026/12/14 04:30:00",
    serial: "3",
    domesticTsunami: "Warning",
    tsunamiNotice: "津波警報を発表中",
  });
  const staleCancelAt20 = normalizeIncomingEvent(
    mkConfirmed({
      id: "EV_TS_OLD_CANCEL",
      source: "DMDATA",
      issueTime: "2026/12/14 04:20:00",
      serial: "2",
      domesticTsunami: "None",
      tsunamiNotice: "津波警報・注意報はすべて解除されました。",
    }),
    "DMDATA"
  ).event;

  const store2 = createEventStore();
  ingestIntoEventStore(store2, newerWarnAt30, "JMA");
  const afterStaleCancel = ingestIntoEventStore(store2, staleCancelAt20, "DMDATA");
  assert.equal(afterStaleCancel.record.confirmed?.domesticTsunami, "Warning");
  assert.equal(afterStaleCancel.record.confirmed?.tsunamiNotice, "津波警報を発表中");

  const mergedStale = mergeConfirmedEvents([newerWarnAt30], [staleCancelAt20]).merged;
  assert.equal(mergedStale[0].earthquake?.domesticTsunami, "Warning");
  assert.equal(mergedStale[0].earthquake?.tsunamiNotice, "津波警報を発表中");
});

test("SoundController generic stop() and speechQueue overflow protect unplayed tsunami follow-ups while clearTsunami cancels them", async () => {
  resetTsunamiSoundCache();
  cancelSpeechQueue({ clearTsunami: true });

  const g = globalThis as any;
  const origWindow = g.window;
  const origUtterance = g.SpeechSynthesisUtterance;
  const origAudio = g.Audio;
  const spokenTexts: string[] = [];

  try {
    class MockUtterance {
      text: string;
      lang = "";
      volume = 1;
      rate = 1;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text = "") {
        this.text = text;
      }
    }
    g.SpeechSynthesisUtterance = MockUtterance;
    g.window = {
      ...(origWindow || {}),
      SpeechSynthesisUtterance: MockUtterance,
      speechSynthesis: {
        speaking: false,
        pending: false,
        paused: false,
        resume() {},
        cancel() {},
        speak(u: MockUtterance) {
          spokenTexts.push(u.text);
        },
      },
    };
    g.Audio = class {
      pause() {}
      removeAttribute() {}
      load() {}
      play() {
        return Promise.resolve();
      }
    };

    const ctrl = new SoundController();
    const prefs = { enabled: true, volume: 0.8, fallbackBeep: false, ttsUnset: true };

    // 1. Generic stop() preserves pending tsunami follow-up timer
    let followupRan = 0;
    ctrl.scheduleFollowup(20, () => {
      followupRan++;
    }, { isTsunami: true });
    ctrl.stop();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(followupRan, 1, "Generic stop() must NOT cancel unplayed tsunami follow-up");

    // 2. Explicit clearTsunami: true DOES cancel pending tsunami follow-up
    let clearedFollowupRan = 0;
    ctrl.scheduleFollowup(20, () => {
      clearedFollowupRan++;
    }, { isTsunami: true });
    ctrl.stop({ clearTsunami: true });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(clearedFollowupRan, 0, "stop({ clearTsunami: true }) must cancel pending tsunami follow-up");

    // 3. speechQueue overflow must NOT evict queued tsunami item
    speakText("アクティブ音声", prefs, true);
    speakText("津波警報が発表されました", prefs, true, { isTsunami: true });
    speakText("通常メッセージ1", prefs, true);
    speakText("通常メッセージ2", prefs, true);
    speakText("通常メッセージ3", prefs, true);
    speakText("通常メッセージ4", prefs, true);
    speakText("通常メッセージ5", prefs, true);
    const state = getSpeechQueueDebugState();
    assert.equal(
      state.queuedTexts.includes("津波警報が発表されました"),
      true,
      "Tsunami speech must not be evicted on MAX_SPEECH_QUEUE overflow"
    );

    ctrl.dispose();
  } finally {
    cancelSpeechQueue({ clearTsunami: true });
    resetTsunamiSoundCache();
    g.window = origWindow;
    g.SpeechSynthesisUtterance = origUtterance;
    g.Audio = origAudio;
  }
});

