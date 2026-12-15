import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";

import { PAST_EVENTS } from "../src/data/pastEvents.ts";
import {
  buildPastEewTimelineSteps,
  computeHistoricalPhaseDelayMs,
  computePastEewTimeline,
  computeReplayTargetElapsed,
  computeScaledPhaseDelayMs,
  detectPastEventAnomalies,
  evaluateConfirmedSoundDecision,
  evaluatePromptViewportFollowup,
  mergeConfirmedEvents,
  parseJstTimeMs,
  recomputeRemainingRealMs,
  resolvePastEewReplayTargets,
  seedConfirmedSoundTracker,
  type ConfirmedSoundStateEntry,
} from "../src/utils/quakeUtils.ts";
import {
  SoundController,
  cancelSpeechQueue,
  getSpeechQueueDebugState,
  playDetailedNotification,
  playScalePromptNotification,
  resetTsunamiSoundCache,
  speakText,
} from "../src/utils/soundManager.ts";
import type { PastEvent, QuakeEvent, SoundPrefs } from "../src/types/quake.ts";

test("Real JMA historical scenarios (all 6 scenarios) load cleanly with real intervals", () => {
  for (const id of ["tokyoBay2015", "noto2024", "kumamoto2016", "osaka2018", "iburi2018", "tohoku2011"] as const) {
    const ev = PAST_EVENTS[id];
    assert.ok(ev, `Missing PAST_EVENTS.${id}`);
    assert.equal(ev.useRealIntervals, true, `${id} must set useRealIntervals=true`);
    assert.ok(ev.destinationTime, `${id} must define destinationTime`);
    assert.deepEqual(
      detectPastEventAnomalies(ev),
      [],
      `Unexpected anomalies in ${id}: ${JSON.stringify(detectPastEventAnomalies(ev))}`
    );
    assert.ok(ev.reports.length >= 1, `${id} should include stepped EEW reports`);
    assert.ok((ev.scalePromptReports?.length || 0) >= 1, `${id} should include ScalePrompt reports`);
    assert.ok((ev.detailScaleReports?.length || 0) >= 1, `${id} should include DetailScale reports`);
  }

  // 1. Tokyo Bay 2015 (Chofu 5-lower, 981 Kanto stations, real intervals)
  const tokyoBay = PAST_EVENTS.tokyoBay2015;
  assert.equal(tokyoBay.originTime, "2015/09/12 05:49:06");
  assert.equal(tokyoBay.maxScale, 45);
  assert.equal(tokyoBay.detailScaleReports?.[0].points.length, 981);
  const chofu = tokyoBay.detailScaleReports?.[0].points.find((p) => p[3].includes("調布市西つつじヶ丘"));
  assert.ok(chofu, "Expected 調布市西つつじヶ丘 in tokyoBay2015 stations");
  assert.equal(chofu?.[2], 45);

  const tbTarget = computeReplayTargetElapsed(tokyoBay);
  const tbPromptOffsetSec =
    (parseJstTimeMs(tokyoBay.scalePromptReports![0].time) - parseJstTimeMs(tokyoBay.originTime)) / 1000;
  assert.equal(tbTarget.targetSec, tbPromptOffsetSec);
  assert.equal(tokyoBay.scalePromptReports?.length, 2);
  assert.equal(computeHistoricalPhaseDelayMs(tokyoBay, "prompt", 0), 32_000);
  assert.equal(computeHistoricalPhaseDelayMs(tokyoBay, "prompt", 1), 38_000);
  assert.equal(computeHistoricalPhaseDelayMs(tokyoBay, "dest", 0), 126_000);

  // 2. Noto 2024 (7 ScalePrompts 60->70, 2825->2829 DetailScale, 大津波警報)
  const noto = PAST_EVENTS.noto2024;
  assert.equal(noto.originTime, "2024/01/01 16:10:09");
  assert.equal(noto.maxScale, 70);
  assert.equal(noto.tsunamiNotice, "大津波警報を発表中");
  assert.equal(noto.scalePromptReports?.length, 7);
  assert.equal(noto.scalePromptReports?.[0].maxScale, 60);
  assert.equal(noto.scalePromptReports?.[6].maxScale, 70);
  assert.equal(noto.detailScaleReports?.length, 2);
  assert.equal(noto.detailScaleReports?.[0].points.length, 2825);
  assert.equal(noto.detailScaleReports?.[1].points.length, 2829);
  const shika = noto.detailScaleReports?.[1].points.find((p) => p[3].includes("志賀町香能"));
  assert.ok(shika, "Expected 志賀町香能 in noto2024 stations");
  assert.equal(shika?.[2], 70);

  const notoTarget = computeReplayTargetElapsed(noto);
  const notoPrompt0Sec =
    (parseJstTimeMs(noto.scalePromptReports![0].time) - parseJstTimeMs(noto.originTime)) / 1000;
  assert.equal(notoTarget.targetSec, notoPrompt0Sec);
  assert.equal(computeHistoricalPhaseDelayMs(noto, "prompt", 0), 15_000);
  assert.equal(computeHistoricalPhaseDelayMs(noto, "prompt", 6), 22_000);
  assert.equal(computeHistoricalPhaseDelayMs(noto, "dest", 0), 90_000);
  assert.ok(computeHistoricalPhaseDelayMs(noto, "detail", 0) > 60_000);

  // 3. Kumamoto 2016 Mainshock (4 ScalePrompts, 1557->1868 DetailScale, 津波注意報)
  const kumamoto = PAST_EVENTS.kumamoto2016;
  assert.equal(kumamoto.originTime, "2016/04/16 01:25:05");
  assert.equal(kumamoto.maxScale, 70);
  assert.equal(kumamoto.tsunamiNotice, "津波注意報を発表中");
  assert.equal(kumamoto.scalePromptReports?.length, 4);
  assert.equal(kumamoto.detailScaleReports?.length, 2);
  assert.equal(kumamoto.detailScaleReports?.[0].points.length, 1557);
  assert.equal(kumamoto.detailScaleReports?.[1].points.length, 1868);
  const mashiki = kumamoto.detailScaleReports?.[1].points.find((p) => p[3].includes("益城町宮園"));
  const nishihara = kumamoto.detailScaleReports?.[1].points.find((p) => p[3].includes("西原村小森"));
  assert.equal(mashiki?.[2], 46);
  assert.equal(nishihara?.[2], 46);
  assert.equal(computeHistoricalPhaseDelayMs(kumamoto, "prompt", 0), 60_000);
  assert.equal(computeHistoricalPhaseDelayMs(kumamoto, "prompt", 3), 18_000);
  assert.equal(computeHistoricalPhaseDelayMs(kumamoto, "dest", 0), 28_000);
  assert.equal(computeHistoricalPhaseDelayMs(kumamoto, "detail", 0), 90_000);
});

test("Tokyo91 scenario keeps shortened timing defaults and useRealIntervals undefined", () => {
  assert.equal(PAST_EVENTS.tokyo91.useRealIntervals, undefined);
});

test("resolvePastEewReplayTargets skips synthesizing ScalePrompt when max scale < 3 and no raw prompt exists", () => {
  const eew: QuakeEvent = {
    id: "eew_test",
    source: "P2P",
    time: "2026/05/01 12:00:00",
    earthquake: { time: "2026/05/01 12:00:00", maxScale: 40, hypocenter: { name: "テスト", latitude: 35, longitude: 140 } },
  };
  const confirmedBelow3: QuakeEvent = {
    id: "confirmed_below3",
    source: "JMA",
    time: "2026/05/01 12:00:00",
    issue: { type: "DetailScale", time: "2026/05/01 12:01:00", eventId: "20260501120000" },
    earthquake: { time: "2026/05/01 12:00:00", maxScale: 20, hypocenter: { name: "テスト", latitude: 35, longitude: 140 } },
    points: [{ addr: "テスト市", scale: 20, latitude: 35.1, longitude: 140.1 }],
  };
  const targets = resolvePastEewReplayTargets(eew, [confirmedBelow3]);
  assert.equal(targets.hasConfirmedMatch, true);
  assert.equal(targets.promptEvent, null);
  assert.ok(targets.detailEvent);
});

test("Speed scaling (1x/5x/10x/30x) and mid-phase speed switches compute remaining time without cumulative drift", () => {
  assert.equal(computeScaledPhaseDelayMs(100_000, 1), 100_000);
  assert.equal(computeScaledPhaseDelayMs(100_000, 5), 20_000);
  assert.equal(computeScaledPhaseDelayMs(100_000, 10), 10_000);
  assert.equal(computeScaledPhaseDelayMs(100_000, 30), 3_333);
  assert.equal(computeScaledPhaseDelayMs(500, 30, 120), 120);
  assert.equal(computeScaledPhaseDelayMs(0, 30, 120), 0);

  // Mid-phase switch: start with 90,000ms real at 1x -> 10,000ms wall passes -> 80,000ms real left
  const remainAfter1x = recomputeRemainingRealMs(90_000, 1_000_000, 1, 1_010_000);
  assert.equal(remainAfter1x, 80_000);

  // Switch to 30x -> 1,000ms wall passes (= 30,000ms real) -> 50,000ms real left
  const remainAfter30x = recomputeRemainingRealMs(remainAfter1x, 1_010_000, 30, 1_011_000);
  assert.equal(remainAfter30x, 50_000);

  // Switch to 5x -> remaining wall wait must be 10,000ms
  assert.equal(computeScaledPhaseDelayMs(remainAfter30x, 5), 10_000);
});

test("TTS serial queue prevents mid-sentence cancel(), handles rate scaling, and preserves speech across soft stops", async (t) => {
  const g = globalThis as any;
  const origSynth = g.window.speechSynthesis;
  const origUtter = g.SpeechSynthesisUtterance;

  class MockUtterance {
    text: string;
    lang = "";
    volume = 1;
    rate = 1;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text = "") {
      this.text = text;
    }
  }

  let cancelCount = 0;
  let resumeCount = 0;
  const spoken: MockUtterance[] = [];

  const mockSynth = {
    paused: true,
    resume: () => {
      resumeCount += 1;
      mockSynth.paused = false;
    },
    cancel: () => {
      cancelCount += 1;
    },
    speak: (u: MockUtterance) => {
      spoken.push(u);
    },
  };

  g.window.speechSynthesis = mockSynth;
  g.speechSynthesis = mockSynth;
  g.SpeechSynthesisUtterance = MockUtterance;
  g.window.SpeechSynthesisUtterance = MockUtterance;

  t.after(() => {
    cancelSpeechQueue({ clearTsunami: true });
    g.window.speechSynthesis = origSynth;
    g.speechSynthesis = origSynth;
    g.SpeechSynthesisUtterance = origUtter;
    if (origUtter === undefined) {
      delete g.SpeechSynthesisUtterance;
      delete g.window.SpeechSynthesisUtterance;
    }
  });

  cancelSpeechQueue({ clearTsunami: true });
  resetTsunamiSoundCache();
  cancelCount = 0;

  const prefs: SoundPrefs = {
    enabled: true,
    volume: 0.8,
    fallbackBeep: false,
    ttsUnset: true,
  };
  const ctrl = new SoundController();

  // Enqueue ScalePrompt intensity announcement + Destination (tsunami schedules after Destination TTS completes)
  playScalePromptNotification({
    maxScale: 70,
    prefs,
    files: {},
    soundCtrl: ctrl,
    replaySpeed: 30,
    interrupt: false,
  });
  playDetailedNotification({
    slotKey: "destination",
    tsunamiText: "大津波警報を発表中",
    defaultTtsText: "震源情報が発表されました",
    prefs,
    files: {},
    soundCtrl: ctrl,
    replaySpeed: 30,
    interrupt: false,
  });

  assert.equal(cancelCount, 0, "Serial speech queue must not cancel active TTS");
  assert.equal(resumeCount, 1);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, "最大震度7の地震が発表されました");
  assert.equal(spoken[0].rate, 1.2);
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, ["震源情報が発表されました"]);

  // Soft stop during phase transition must keep in-flight speech queue alive
  ctrl.stop({ preserveSpeech: true });
  assert.equal(cancelCount, 0);
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, ["震源情報が発表されました"]);

  // Next phase notification (DetailScale) queues cleanly behind Destination speech
  playDetailedNotification({
    slotKey: "detailScale",
    defaultTtsText: "各地の震度情報が発表されました",
    prefs,
    files: {},
    soundCtrl: ctrl,
    replaySpeed: 10,
    interrupt: false,
  });
  assert.equal(cancelCount, 0);
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, [
    "震源情報が発表されました",
    "各地の震度情報が発表されました",
  ]);

  // Duplicate consecutive enqueue on tail is suppressed
  speakText("各地の震度情報が発表されました", prefs);
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, [
    "震源情報が発表されました",
    "各地の震度情報が発表されました",
  ]);

  // Simulate browser firing onend for utterance 0 -> utterance 1 ("震源情報が発表されました") starts
  spoken[0].onend?.();
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, "震源情報が発表されました");

  // Simulate onend for utterance 1 -> utterance 2 starts AND schedules tsunami follow-up after 650ms
  spoken[1].onend?.();
  assert.equal(spoken.length, 3);
  assert.equal(spoken[2].text, "各地の震度情報が発表されました");

  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, ["大津波警報が発表されました"]);

  // Queue caps cleanly at 4 items while protecting unplayed tsunami speech from overflow eviction
  for (const msg of ["A", "B", "C", "D", "E"]) {
    speakText(msg, prefs);
  }
  assert.equal(getSpeechQueueDebugState().queuedTexts.length, 4);
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, [
    "大津波警報が発表されました",
    "C",
    "D",
    "E",
  ]);

  // Explicit hard stop cancels speech queue completely (including tsunami follow-ups)
  ctrl.stop({ clearTsunami: true });
  assert.equal(cancelCount, 1);
  assert.equal(getSpeechQueueDebugState().active, false);
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, []);
});

test("DetailScale TTS finishes uninterrupted across fallbackBeep / follow-up audio and interrupts stale ScalePrompt speech", async (t) => {
  const g = globalThis as any;
  const origSynth = g.window.speechSynthesis;
  const origUtter = g.SpeechSynthesisUtterance;
  const origAudio = g.Audio;

  class MockUtterance {
    text: string;
    lang = "";
    volume = 1;
    rate = 1;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text = "") {
      this.text = text;
    }
  }

  let cancelCount = 0;
  const spoken: MockUtterance[] = [];
  const playedUrls: string[] = [];

  class MockAudio {
    src: string;
    volume = 1;
    ended = false;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    constructor(url = "") {
      this.src = url;
    }
    play() {
      playedUrls.push(this.src);
      return Promise.resolve();
    }
    pause() {}
    removeAttribute() {}
    load() {}
  }

  const mockSynth = {
    paused: false,
    resume: () => {},
    cancel: () => {
      cancelCount += 1;
    },
    speak: (u: MockUtterance) => {
      spoken.push(u);
    },
  };

  g.window.speechSynthesis = mockSynth;
  g.speechSynthesis = mockSynth;
  g.SpeechSynthesisUtterance = MockUtterance;
  g.window.SpeechSynthesisUtterance = MockUtterance;
  g.Audio = MockAudio;
  g.window.Audio = MockAudio;

  t.after(() => {
    cancelSpeechQueue({ clearTsunami: true });
    g.window.speechSynthesis = origSynth;
    g.speechSynthesis = origSynth;
    g.SpeechSynthesisUtterance = origUtter;
    if (origUtter === undefined) {
      delete g.SpeechSynthesisUtterance;
      delete g.window.SpeechSynthesisUtterance;
    }
    if (origAudio === undefined) {
      delete g.Audio;
      delete g.window.Audio;
    } else {
      g.Audio = origAudio;
      g.window.Audio = origAudio;
    }
  });

  cancelSpeechQueue({ clearTsunami: true });
  resetTsunamiSoundCache();
  cancelCount = 0;

  const prefs: SoundPrefs = {
    enabled: true,
    volume: 0.8,
    fallbackBeep: false,
    ttsUnset: true,
  };
  const ctrl = new SoundController();

  // 1. ScalePrompt starts speaking
  playScalePromptNotification({
    maxScale: 60,
    tsunamiText: "",
    prefs,
    files: {},
    soundCtrl: ctrl,
    interrupt: false,
  });
  assert.equal(spoken[spoken.length - 1]?.text, "最大震度6強の地震が発表されました");

  // 2. DetailScale arrives with interrupt=true and custom scale7 follow-up file:
  // must clear stale ScalePrompt speech once, then speak ONLY "各地の震度情報が発表されました",
  // and follow-up audio must NOT cancel it mid-sentence.
  playDetailedNotification({
    slotKey: "detailScale",
    maxScale: 70,
    tsunamiText: "",
    defaultTtsText: "各地の震度情報が発表されました",
    prefs,
    files: { scale7: { name: "s7.wav", url: "blob:scale7" } },
    soundCtrl: ctrl,
    interrupt: true,
  });

  assert.equal(cancelCount, 1);
  assert.equal(spoken[spoken.length - 1]?.text, "各地の震度情報が発表されました");
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, []);

  // Wait >250ms for scheduled scale7 follow-up sound effect to fire via SoundController.play
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.ok(!playedUrls.includes("blob:scale7"));
  // Follow-up sound effect must NOT have incremented cancelCount!
  assert.equal(cancelCount, 1);
  assert.equal(getSpeechQueueDebugState().activeText, "各地の震度情報が発表されました");
  ctrl.stop();
  assert.equal(cancelCount, 2);

  // Trigger SoundController.play directly (with fallbackBeep=true too) while DetailScale TTS is speaking: must preserve speech
  cancelCount = 0;
  spoken.length = 0;
  playDetailedNotification({
    slotKey: "detailScale",
    maxScale: 50,
    tsunamiText: "",
    defaultTtsText: "各地の震度情報が発表されました",
    prefs: { ...prefs, fallbackBeep: true },
    files: {},
    soundCtrl: ctrl,
    interrupt: false,
  });
  ctrl.play("scale5upper", { ...prefs, fallbackBeep: true }, { scale5upper: { name: "s5.wav", url: "blob:s5" } });
  assert.equal(cancelCount, 0, "SoundController.play must use preserveSpeech=true and never kill TTS");
  assert.equal(getSpeechQueueDebugState().activeText, "各地の震度情報が発表されました");
  ctrl.stop();
});

test("ScalePrompt suppresses 2nd+ speech unless maxScale updates, and suppresses late ScalePrompt after DetailScale", () => {
  const tracker: ConfirmedSoundStateEntry[] = [];

  const sp1: QuakeEvent = {
    id: "p2p_sp_1",
    source: "P2P",
    time: "2026/05/01 12:00:05",
    issue: { type: "ScalePrompt", time: "2026/05/01 12:00:25", eventId: "20260501120005" },
    earthquake: { time: "2026/05/01 12:00:05", maxScale: 45 },
    points: [{ addr: "東京都２３区", scale: 45, isArea: true }],
  };

  // Report #1 -> announces maxScale 45
  const m1 = mergeConfirmedEvents([], [sp1]);
  const d1 = evaluateConfirmedSoundDecision(tracker, m1.newlyAdded[0], m1.merged, {
    skipRecentCheck: true,
  });
  assert.equal(d1.action, "scalePrompt");
  if (d1.action === "scalePrompt") {
    assert.equal(d1.maxScale, 45);
  }

  // Report #2 -> new area added, same maxScale 45 -> merged into updatedEvents, MUST suppress TTS
  const sp2SameScale: QuakeEvent = {
    id: "p2p_sp_2",
    source: "P2P",
    time: "2026/05/01 12:00:05",
    issue: { type: "ScalePrompt", time: "2026/05/01 12:00:45", eventId: "20260501120005" },
    earthquake: { time: "2026/05/01 12:00:05", maxScale: 45, domesticTsunami: "Checking" },
    points: [
      { addr: "東京都２３区", scale: 45, isArea: true },
      { addr: "埼玉県南部", scale: 40, isArea: true },
    ],
  };
  const m2 = mergeConfirmedEvents(m1.merged, [sp2SameScale]);
  assert.equal(m2.updatedEvents.length, 1);
  const d2 = evaluateConfirmedSoundDecision(tracker, m2.updatedEvents[0], m2.merged, {
    skipRecentCheck: true,
  });
  assert.equal(d2.action, "none");

  // Report #3 -> maxScale escalates 45 -> 55 -> MUST announce!
  const sp3Escalated: QuakeEvent = {
    id: "p2p_sp_3",
    source: "P2P",
    time: "2026/05/01 12:00:05",
    issue: { type: "ScalePrompt", time: "2026/05/01 12:01:05", eventId: "20260501120005" },
    earthquake: { time: "2026/05/01 12:00:05", maxScale: 55 },
    points: [
      { addr: "東京都２３区", scale: 55, isArea: true },
      { addr: "埼玉県南部", scale: 45, isArea: true },
    ],
  };
  const m3 = mergeConfirmedEvents(m2.merged, [sp3Escalated]);
  assert.equal(m3.updatedEvents.length, 1);
  const d3 = evaluateConfirmedSoundDecision(tracker, m3.updatedEvents[0], m3.merged, {
    skipRecentCheck: true,
  });
  assert.equal(d3.action, "scalePrompt");
  if (d3.action === "scalePrompt") {
    assert.equal(d3.maxScale, 55);
  }

  // DetailScale arrives -> interrupts stale prompt/dest speech and plays ONLY DetailScale TTS
  const ds1: QuakeEvent = {
    id: "jma_ds_1",
    source: "JMA",
    time: "2026/05/01 12:00:05",
    issue: { type: "DetailScale", time: "2026/05/01 12:02:10", eventId: "20260501120005" },
    earthquake: {
      time: "2026/05/01 12:00:05",
      maxScale: 55,
      hypocenter: { name: "東京湾", latitude: 35.5, longitude: 139.8, depth: 57, magnitude: 5.2 },
    },
    points: [{ addr: "調布市西つつじヶ丘", scale: 55, latitude: 35.65, longitude: 139.57 }],
  };
  const m4 = mergeConfirmedEvents(m3.merged, [ds1]);
  const d4 = evaluateConfirmedSoundDecision(tracker, m4.newlyAdded[0], m4.merged, {
    skipRecentCheck: true,
  });
  assert.equal(d4.action, "detailScale");
  if (d4.action === "detailScale") {
    assert.equal(d4.defaultTtsText, "各地の震度情報が発表されました");
    assert.equal(d4.interruptSpeech, true);
  }

  // Late ScalePrompt update arriving after DetailScale (even with higher scale) MUST be suppressed
  const sp4Late: QuakeEvent = {
    id: "p2p_sp_late",
    source: "P2P",
    time: "2026/05/01 12:00:05",
    issue: { type: "ScalePrompt", time: "2026/05/01 12:02:20", eventId: "20260501120005" },
    earthquake: { time: "2026/05/01 12:00:05", maxScale: 60 },
    points: [{ addr: "東京都２３区", scale: 60, isArea: true }],
  };
  const m5 = mergeConfirmedEvents(m4.merged, [sp4Late]);
  const lateTarget = m5.newlyAdded[0] || m5.updatedEvents[0];
  const d5 = evaluateConfirmedSoundDecision(tracker, lateTarget, m5.merged, {
    skipRecentCheck: true,
  });
  assert.equal(d5.action, "none");

  // Duplicate DetailScale from another source MUST not re-trigger DetailScale TTS
  const ds1Dup: QuakeEvent = { ...ds1, id: "p2p_ds_dup", source: "P2P" };
  const m6 = mergeConfirmedEvents(m5.merged, [ds1Dup]);
  const dupTarget = m6.newlyAdded[0] || m6.updatedEvents[0];
  if (dupTarget) {
    const d6 = evaluateConfirmedSoundDecision(tracker, dupTarget, m6.merged, {
      skipRecentCheck: true,
    });
    assert.equal(d6.action, "none");
  }

  // Seeding on initial boot skips announcing pre-existing ScalePrompt but allows later maxScale escalation or DetailScale
  const bootTracker: ConfirmedSoundStateEntry[] = [];
  seedConfirmedSoundTracker(bootTracker, [sp1]);
  const dBootSame = evaluateConfirmedSoundDecision(bootTracker, sp1, [sp1], {
    skipRecentCheck: true,
  });
  assert.equal(dBootSame.action, "none");
  const dBootDetail = evaluateConfirmedSoundDecision(bootTracker, ds1, [ds1, sp1], {
    skipRecentCheck: true,
  });
  assert.equal(dBootDetail.action, "detailScale");
});

test("evaluatePromptViewportFollowup fits Report #1 (single-area capped at 7.0) and expands Report #2+ only on overflow", () => {
  const viewportSize = { x: 1280, y: 800 };
  const responsivePadding = {
    topLeft: [280, 76] as [number, number],
    bottomRight: [110, 128] as [number, number],
  };

  // Report #1: single area -> moves and caps maxZoom at 7.0
  const r1Single = evaluatePromptViewportFollowup({
    allCoords: [{ lat: 37.35, lng: 137.05 }],
    addedCoords: [{ lat: 37.35, lng: 137.05 }],
    isFollowup: false,
    viewportSize,
    responsivePadding,
  });
  assert.equal(r1Single.shouldMove, true);
  assert.equal(r1Single.reason, "initial");
  assert.equal(r1Single.maxZoom, 7.0);

  // Report #1: spread areas -> moves and caps maxZoom at 7.4
  const r1Multi = evaluatePromptViewportFollowup({
    allCoords: [
      { lat: 37.35, lng: 137.05 },
      { lat: 36.75, lng: 137.25 },
    ],
    addedCoords: [
      { lat: 37.35, lng: 137.05 },
      { lat: 36.75, lng: 137.25 },
    ],
    isFollowup: false,
    viewportSize,
    responsivePadding,
  });
  assert.equal(r1Multi.shouldMove, true);
  assert.equal(r1Multi.reason, "initial");
  assert.equal(r1Multi.maxZoom, 7.4);

  // Report #2 with 0 newly added areas -> no camera move
  const r2NoNew = evaluatePromptViewportFollowup({
    allCoords: [
      { lat: 37.35, lng: 137.05 },
      { lat: 36.75, lng: 137.25 },
    ],
    addedCoords: [],
    isFollowup: true,
    viewportSize,
    responsivePadding,
  });
  assert.equal(r2NoNew.shouldMove, false);
  assert.equal(r2NoNew.reason, "no_new_coords");

  // Report #2 where newly added area is comfortably inside visible unoccluded bounds -> no camera move
  const curGeoBounds = { south: 35.0, west: 135.5, north: 38.5, east: 139.0 };
  const r2Inside = evaluatePromptViewportFollowup({
    allCoords: [
      { lat: 37.35, lng: 137.05 },
      { lat: 36.75, lng: 137.25 },
      { lat: 36.9, lng: 137.1 },
    ],
    addedCoords: [{ lat: 36.9, lng: 137.1 }],
    addedScreenPoints: [{ x: 640, y: 380 }],
    currentGeoBounds: curGeoBounds,
    isFollowup: true,
    viewportSize,
    responsivePadding,
  });
  assert.equal(r2Inside.shouldMove, false);
  assert.equal(r2Inside.reason, "already_visible");

  // Report #2 where newly added area is outside screen/geo bounds -> expands to cover all areas
  const r2OverflowGeo = evaluatePromptViewportFollowup({
    allCoords: [
      { lat: 37.35, lng: 137.05 },
      { lat: 36.75, lng: 137.25 },
      { lat: 35.68, lng: 139.76 },
    ],
    addedCoords: [{ lat: 35.68, lng: 139.76 }],
    addedScreenPoints: [{ x: 1320, y: 600 }],
    currentGeoBounds: curGeoBounds,
    isFollowup: true,
    viewportSize,
    responsivePadding,
  });
  assert.equal(r2OverflowGeo.shouldMove, true);
  assert.equal(r2OverflowGeo.reason, "overflow");
  assert.equal(r2OverflowGeo.bounds?.east, 139.76);

  // Report #2 where newly added area sits behind left drawer occlusion zone -> expands
  const r2OccludedLeft = evaluatePromptViewportFollowup({
    allCoords: [
      { lat: 37.35, lng: 137.05 },
      { lat: 36.8, lng: 136.2 },
    ],
    addedCoords: [{ lat: 36.8, lng: 136.2 }],
    addedScreenPoints: [{ x: 120, y: 360 }],
    currentGeoBounds: curGeoBounds,
    isFollowup: true,
    viewportSize,
    responsivePadding,
  });
  assert.equal(r2OccludedLeft.shouldMove, true);
  assert.equal(r2OccludedLeft.reason, "overflow");
});

test("Multi-report real historical scenarios (noto2024, tohoku2011, iburi2018, osaka2018) expand ScalePrompt regions across reports", () => {
  for (const id of ["noto2024", "tohoku2011", "iburi2018", "osaka2018"] as const) {
    const ev = PAST_EVENTS[id];
    const prompts = ev.scalePromptReports || [];
    assert.ok(prompts.length >= 2, `${id} expected >= 2 ScalePrompt reports`);
    assert.ok(
      prompts[prompts.length - 1].points.length > prompts[0].points.length,
      `${id} should expand area count from Report #1 (${prompts[0].points.length}) to final Report (${prompts[prompts.length - 1].points.length})`
    );
    assert.ok(computeHistoricalPhaseDelayMs(ev, "prompt", 0) > 0);
  }
});

test("All 6 real scenarios preserve JMA real-time M/depth and strictly ordered prompt/dest/detail intervals", () => {
  const expectedParams: Record<
    "osaka2018" | "iburi2018" | "tohoku2011" | "tokyoBay2015" | "noto2024" | "kumamoto2016",
    { magnitude: number; depth: number }
  > = {
    osaka2018: { magnitude: 6.1, depth: 13 },
    iburi2018: { magnitude: 6.7, depth: 37 },
    tohoku2011: { magnitude: 9.0, depth: 24 },
    tokyoBay2015: { magnitude: 5.2, depth: 57 },
    noto2024: { magnitude: 7.6, depth: 16 },
    kumamoto2016: { magnitude: 7.1, depth: 10 },
  };

  for (const [id, expected] of Object.entries(expectedParams)) {
    const ev = PAST_EVENTS[id];
    assert.equal(ev.magnitude, expected.magnitude, `${id} magnitude mismatch`);
    assert.equal(ev.depth, expected.depth, `${id} depth mismatch`);

    const originMs = parseJstTimeMs(ev.originTime);
    const prompts = ev.scalePromptReports || [];
    const details = ev.detailScaleReports || [];
    assert.ok(prompts.length >= 2, `${id} must have >= 2 scalePromptReports`);
    assert.ok(details.length >= 1, `${id} must have >= 1 detailScaleReports`);

    const firstPromptDelaySec = (parseJstTimeMs(prompts[0].time) - originMs) / 1000;
    assert.ok(
      firstPromptDelaySec >= 55 && firstPromptDelaySec <= 115,
      `${id} origin->prompt[0] expected 55..115s, got ${firstPromptDelaySec}s`
    );

    for (let i = 0; i < prompts.length - 1; i += 1) {
      const curMs = parseJstTimeMs(prompts[i].time);
      const nextMs = parseJstTimeMs(prompts[i + 1].time);
      const diffMs = nextMs - curMs;
      assert.ok(
        diffMs >= 10_000 && diffMs <= 125_000,
        `${id} prompt[${i}]->[${i + 1}] expected 10..125s, got ${diffMs}ms`
      );
      const phaseDelay = computeHistoricalPhaseDelayMs(ev, "prompt", i);
      assert.ok(phaseDelay >= 3_000 && phaseDelay <= 90_000);
    }

const firstPromptMs = parseJstTimeMs(prompts[0].time);
 const destMs = parseJstTimeMs(ev.destinationTime);
 const detail0Ms = parseJstTimeMs(details[0].time);
 assert.ok(destMs >= firstPromptMs, `${id} destinationTime must be after first prompt`);
 assert.ok(detail0Ms >= destMs, `${id} detailScaleReports[0] must be after destinationTime`);


　　 
    assert.ok(detail0Ms >= destMs, `${id} detailScaleReports[0] must be after destinationTime`);

    const promptToDestDelay = computeHistoricalPhaseDelayMs(ev, "prompt", prompts.length - 1);
    const destToDetailDelay = computeHistoricalPhaseDelayMs(ev, "dest", 0);
    assert.ok(promptToDestDelay >= 3_000 && promptToDestDelay <= 90_000, `${id} prompt->dest=${promptToDestDelay}`);
    assert.ok(destToDetailDelay >= 3_000 && destToDetailDelay <= 150_000, `${id} dest->detail=${destToDetailDelay}`);

    for (let i = 0; i < details.length - 1; i += 1) {
      const detailDelay = computeHistoricalPhaseDelayMs(ev, "detail", i);
      assert.ok(detailDelay >= 3_000 && detailDelay <= 90_000, `${id} detail[${i}] delay=${detailDelay}`);
    }
  }
});

test("computeHistoricalPhaseDelayMs & computePastEewTimeline enforce min/max guards and detectPastEventAnomalies flags prompt inversions", () => {
  const iburi = PAST_EVENTS.iburi2018;
  assert.equal(computeHistoricalPhaseDelayMs(iburi, "detail", 0), 60_000);

  const synthetic: PastEvent = {
    ...PAST_EVENTS.osaka2018,
    id: "synthetic_guard_test",
    destinationTime: "2026/05/01 12:10:00",
    scalePromptReports: [
      { serial: 1, time: "2026/05/01 12:01:30", maxScale: 40, points: [] },
      { serial: 2, time: "2026/05/01 12:01:31", maxScale: 40, points: [] },
      { serial: 3, time: "2026/05/01 12:01:31", maxScale: 40, points: [] },
      { serial: 4, time: "2026/05/01 12:08:00", maxScale: 40, points: [] },
    ],
    detailScaleReports: [
      { serial: 1, time: "2026/05/01 12:15:00", maxScale: 40, points: [] },
      { serial: 2, time: "2026/05/01 14:00:00", maxScale: 40, points: [] },
    ],
  };

  assert.equal(computeHistoricalPhaseDelayMs(synthetic, "prompt", 0), 3_000);
  assert.equal(computeHistoricalPhaseDelayMs(synthetic, "prompt", 1), 15_000);
  assert.equal(computeHistoricalPhaseDelayMs(synthetic, "prompt", 2), 90_000);
  assert.equal(computeHistoricalPhaseDelayMs(synthetic, "prompt", 3), 90_000);
  assert.equal(computeHistoricalPhaseDelayMs(synthetic, "dest", 0), 150_000);
  assert.equal(computeHistoricalPhaseDelayMs(synthetic, "detail", 0), 90_000);

  const anomaliesDup = detectPastEventAnomalies(synthetic);
  assert.ok(anomaliesDup.some((a) => a.code === "replay_backward"));

  const syntheticBadTime: PastEvent = {
    ...synthetic,
    scalePromptReports: [{ serial: 1, time: "not-a-timestamp", maxScale: 40, points: [] }],
  };
  assert.ok(detectPastEventAnomalies(syntheticBadTime).some((a) => a.code === "invalid_time"));

  const eew: QuakeEvent = {
    id: "eew_clamp",
    source: "P2P",
    time: "2026/05/01 12:00:00",
    earthquake: { time: "2026/05/01 12:00:00", maxScale: 50, hypocenter: { name: "テスト", latitude: 35, longitude: 140, depth: 20, magnitude: 6.0 } },
  };
  const promptSlow: QuakeEvent = {
    id: "prompt_slow",
    source: "JMA",
    time: "2026/05/01 12:01:30",
    issue: { type: "ScalePrompt", time: "2026/05/01 12:01:30" },
    earthquake: { time: "2026/05/01 12:00:00", maxScale: 50 },
    points: [{ addr: "テスト地域", scale: 50, latitude: 35.1, longitude: 140.1 }],
  };
  const destSlow: QuakeEvent = {
    id: "dest_slow",
    source: "JMA",
    time: "2026/05/01 12:03:45",
    issue: { type: "Destination", time: "2026/05/01 12:03:45" },
    earthquake: { time: "2026/05/01 12:00:00", maxScale: 50, hypocenter: { name: "テスト", latitude: 35, longitude: 140, depth: 20, magnitude: 6.0 } },
  };
  const detailSlow: QuakeEvent = {
    id: "detail_slow",
    source: "JMA",
    time: "2026/05/01 12:09:30",
    issue: { type: "DetailScale", time: "2026/05/01 12:09:30" },
    earthquake: { time: "2026/05/01 12:00:00", maxScale: 50, hypocenter: { name: "テスト", latitude: 35, longitude: 140, depth: 20, magnitude: 6.0 } },
    points: [{ addr: "テスト市", scale: 50, latitude: 35.1, longitude: 140.1 }],
  };
  const targets = resolvePastEewReplayTargets(eew, [promptSlow, destSlow, detailSlow]);
  const eewEntry = {
    key: "eew_clamp_1",
    groupKey: "EEW_CLAMP_1",
    serial: "1",
    serialNum: 1,
    source: "P2P" as const,
    receivedAt: 1,
    announcedAtMs: parseJstTimeMs("2026/05/01 12:00:08"),
    isWarn: true,
    isFinal: true,
    time: "2026/05/01 12:00:08",
    label: "テスト",
    scale: 50,
    data: eew,
  };
  const steps = buildPastEewTimelineSteps(eewEntry, [eewEntry]);
  const plan = computePastEewTimeline({
    eewData: eew,
    steps,
    targets,
    depthKm: 20,
    hypoLat: 35,
    hypoLon: 140,
    userLoc: null,
  });
  assert.equal(plan.promptToDetailDelaySec, 180);
  assert.equal(plan.promptToDestDelaySec, 90);
  assert.equal(plan.destToDetailDelaySec, 90);
});

test("All 6 real-interval training scenarios switch EEW -> ScalePrompt #1 at exact scalePromptReports[0].time - originTime even with distant userLoc (>300s S-wave) or late EEW serials", () => {
  const sapporoUserLoc = {
    enabled: true,
    query: "札幌市",
    label: "札幌市",
    lat: 43.0621,
    lon: 141.3544,
  };
  const nahaUserLoc = {
    enabled: true,
    query: "那覇市",
    label: "那覇市",
    lat: 26.2124,
    lon: 127.6809,
  };

  for (const id of [
    "kumamoto2016",
    "iburi2018",
    "osaka2018",
    "noto2024",
    "tokyoBay2015",
    "tohoku2011",
  ] as const) {
    const ev = PAST_EVENTS[id];
    const expectedSec =
      (parseJstTimeMs(ev.scalePromptReports![0].time) - parseJstTimeMs(ev.originTime)) / 1000;
    assert.ok(expectedSec > 0 && expectedSec < 180, `${id} expectedSec=${expectedSec}`);

    const noUser = computeReplayTargetElapsed(ev, null);
    assert.equal(noUser.targetSec, expectedSec, `${id} targetSec without userLoc`);

    const sapporo = computeReplayTargetElapsed(ev, sapporoUserLoc);
    assert.equal(sapporo.targetSec, expectedSec, `${id} targetSec with Sapporo userLoc`);

    const naha = computeReplayTargetElapsed(ev, nahaUserLoc);
    assert.equal(naha.targetSec, expectedSec, `${id} targetSec with Naha userLoc`);

    // Verify 30x speed scales EEW->ScalePrompt #1 duration cleanly to ~1/30 of 1x
    const ms1x = computeScaledPhaseDelayMs(expectedSec * 1000, 1);
    const ms30x = computeScaledPhaseDelayMs(expectedSec * 1000, 30);
    assert.equal(ms1x, Math.round(expectedSec * 1000));
    assert.equal(ms30x, Math.round((expectedSec * 1000) / 30));
  }

  // Explicitly verify Kumamoto -> Sapporo has >300s S-wave travel time yet targetSec stays pinned to prompt[0] offset
  const kumamotoSapporo = computeReplayTargetElapsed(PAST_EVENTS.kumamoto2016, sapporoUserLoc);
  assert.ok(
    kumamotoSapporo.userSTravelSec !== null && kumamotoSapporo.userSTravelSec > 300,
    `Expected Kumamoto->Sapporo S-wave > 300s, got ${kumamotoSapporo.userSTravelSec}`
  );
  assert.equal(kumamotoSapporo.targetSec, 55);

  // Explicitly verify scenarios where final EEW serial elapsed > prompt[0] offset still target prompt[0] offset
   const iburi = computeReplayTargetElapsed(PAST_EVENTS.iburi2018, nahaUserLoc);
  assert.equal(iburi.targetSec, 61);

  const tohoku = computeReplayTargetElapsed(PAST_EVENTS.tohoku2011, nahaUserLoc);
  assert.ok(tohoku.lastReportElapsed > tohoku.targetSec);
  assert.equal(tohoku.targetSec, 108);
});



