import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildPacketKey,
  canonicalEventKey,
  cleanExplicitEventId,
  createEventStore,
  detectFieldConflicts,
  extractExplicitEventId,
  ingestIntoEventStore,
  isValidLifecycleTransition,
  normalizeIncomingEvent,
  normalizeJmaEvent,
  normalizeP2pEvent,
  resolveSameEarthquake,
} from "../src/utils/eventManager.ts";
import {
  areSameEarthquake,
  buildEewGroups,
  findMatchingEewGroupKey,
  findRelatedQuakeInfo,
  ingestEewEntry,
  mergeConfirmedEvents,
  normalizeWolfxEEW,
} from "../src/utils/quakeUtils.ts";
import type { EewEntry, QuakeEvent } from "../src/types/quake.ts";

function makeWolfx(overrides: Record<string, any> = {}): QuakeEvent {
  const res = normalizeWolfxEEW({
    EventID: "20261126010000",
    Serial: 1,
    OriginTime: "2026/11/26 01:00:00",
    AnnouncedTime: "2026/11/26 01:00:05",
    Hypocenter: "熊本県天草・芦北地方",
    Latitude: 32.3,
    Longitude: 130.5,
    Depth: 10,
    Magnitude: 4.5,
    MaxIntensity: "4",
    isWarn: false,
    isFinal: false,
    ...overrides,
  });
  assert.ok(res, "normalizeWolfxEEW should return QuakeEvent");
  return res;
}

function makeP2pEew(overrides: Record<string, any> = {}): QuakeEvent {
  const baseIssue = {
    type: "EEW",
    eventId: "20261126010000",
    serial: "1",
    time: "2026/11/26 01:00:06",
    isFinal: false,
    ...(overrides.issue || {}),
  };
  const baseEq = {
    originTime: "2026/11/26 01:00:00",
    maxScale: 40,
    hypocenter: {
      name: "熊本県天草・芦北地方",
      latitude: 32.3,
      longitude: 130.5,
      depth: 10,
      magnitude: 4.5,
      ...(overrides.earthquake?.hypocenter || {}),
    },
    ...(overrides.earthquake || {}),
  };
  return normalizeP2pEvent({
    ...overrides,
    id: overrides.id || `P2P_EEW_${baseIssue.eventId}_${baseIssue.serial}`,
    code: 556,
    time: baseIssue.time,
    isWarn: overrides.isWarn ?? false,
    isFinal: overrides.isFinal ?? baseIssue.isFinal ?? false,
    cancelled: overrides.cancelled ?? false,
    isAssumption: overrides.isAssumption ?? false,
    issue: baseIssue,
    earthquake: baseEq,
    areas: overrides.areas || [{ name: "熊本県天草・芦北", scaleFrom: 40, scaleTo: 40 }],
  });
}

function makeConfirmed(overrides: Partial<QuakeEvent> = {}): QuakeEvent {
  return {
    ...overrides,
    id: overrides.id || "CONF_1",
    code: 551,
    source: overrides.source || "P2P",
    time: overrides.time || "2026/11/26 01:02:00",
    issue: {
      type: "DetailScale",
      time: overrides.time || "2026/11/26 01:02:00",
      eventId: "20261126010000",
      ...(overrides.issue || {}),
    },
    earthquake: {
      time: "2026/11/26 01:00:00",
      originTime: "2026/11/26 01:00:00",
      maxScale: 40,
      domesticTsunami: "None",
      ...(overrides.earthquake || {}),
      hypocenter: {
        name: "熊本県天草・芦北地方",
        latitude: 32.3,
        longitude: 130.5,
        depth: 10,
        magnitude: 4.6,
        ...(overrides.earthquake?.hypocenter || {}),
      },
    },
    points: overrides.points || [
      { pref: "熊本県", addr: "天草市牛深町", scale: 40, latitude: 32.2, longitude: 130.03 },
    ],
  };
}

test("Scenario 1: EEW #1 + follow-up merge across Wolfx and P2P into single group", () => {
  const wolfx1 = makeWolfx({ Serial: 1, MaxIntensity: "3", isWarn: false });
  const r1 = ingestEewEntry([], wolfx1, "WOLFX");
  assert.equal(r1.decision, "activate");
  assert.equal(r1.nextList.length, 1);

  // Same serial arrives via P2P -> cross-source merge (HYBRID), same groupKey
  const p2p1 = makeP2pEew({
    issue: { serial: "1", time: "2026/11/26 01:00:06" },
    earthquake: { maxScale: 40 },
  });
  const r2 = ingestEewEntry(r1.nextList, p2p1, "P2P");
  assert.equal(r2.decision, "merge");
  assert.equal(r2.nextList.length, 1);
  assert.equal(r2.entry.source, "HYBRID");
  assert.equal(r2.entry.scale, 40);

  // Follow-up Serial 2 with warning upgrade
  const wolfx2 = makeWolfx({
    Serial: 2,
    AnnouncedTime: "2026/11/26 01:00:10",
    MaxIntensity: "5-",
    Magnitude: 5.4,
    isWarn: true,
    isFinal: true,
  });
  const r3 = ingestEewEntry(r2.nextList, wolfx2, "WOLFX");
  assert.equal(r3.decision, "activate");
  assert.equal(r3.shouldUpgradeWarnSound, true);
  assert.equal(r3.nextList.length, 2);

  const groups = buildEewGroups(r3.nextList);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].maxSerial, 2);
  assert.equal(groups[0].isWarn, true);
  assert.equal(groups[0].isFinal, true);
});

test("Scenario 2: Exact duplicate delivery is ignored in both ingestEewEntry and QuakeEventStore", () => {
  const store = createEventStore();
  const wolfx1 = makeWolfx({ Serial: 1 });

  const s1 = ingestIntoEventStore(store, wolfx1, "WOLFX", 1000);
  const s2 = ingestIntoEventStore(store, { ...wolfx1 }, "WOLFX", 2000);
  assert.equal(s1.status, "accepted");
  assert.equal(s2.status, "duplicate");
  assert.equal(store.records.size, 1);

  const e1 = ingestEewEntry([], wolfx1, "WOLFX");
  const e2 = ingestEewEntry(e1.nextList, { ...wolfx1 }, "WOLFX");
  assert.equal(e2.decision, "ignore");
  assert.equal(e2.nextList.length, 1);

  // Confirmed report exact duplicate in mergeConfirmedEvents
  const conf = makeConfirmed({ id: "JMA_DUP_1", source: "JMA" });
  const m1 = mergeConfirmedEvents([], [conf]);
  const m2 = mergeConfirmedEvents(m1.merged, [{ ...conf }]);
  assert.equal(m1.newlyAdded.length, 1);
  assert.equal(m2.newlyAdded.length, 0);
  assert.equal(m2.merged.length, 1);
});

test("Scenario 3: Simultaneous distinct earthquakes (same second, far regions / differing IDs) never merge", () => {
  const hokkaido = makeWolfx({
    EventID: "20261126020000",
    OriginTime: "2026/11/26 02:00:00",
    AnnouncedTime: "2026/11/26 02:00:04",
    Hypocenter: "十勝地方南部",
    Latitude: 42.5,
    Longitude: 143.3,
    Magnitude: 5.0,
    MaxIntensity: "4",
  });
  const okinawa = makeWolfx({
    EventID: "20261126020001",
    OriginTime: "2026/11/26 02:00:00",
    AnnouncedTime: "2026/11/26 02:00:04",
    Hypocenter: "沖縄本島近海",
    Latitude: 26.3,
    Longitude: 127.8,
    Magnitude: 4.8,
    MaxIntensity: "3",
  });

  assert.equal(resolveSameEarthquake(hokkaido, okinawa), false);

  const r1 = ingestEewEntry([], hokkaido, "WOLFX");
  const r2 = ingestEewEntry(r1.nextList, okinawa, "WOLFX");
  const groups = buildEewGroups(r2.nextList);
  assert.equal(groups.length, 2);

  // Even WITHOUT eventId, simultaneous ScalePrompts in disjoint prefectures MUST NOT merge!
  const promptA: QuakeEvent = {
    id: "PROMPT_A",
    code: 551,
    source: "P2P",
    time: "2026/11/26 02:01:30",
    issue: { type: "ScalePrompt", time: "2026/11/26 02:01:30" },
    earthquake: { time: "2026/11/26 02:00:00", maxScale: 40, hypocenter: { name: "震度速報（震源調査中）" } },
    points: [{ pref: "北海道", addr: "十勝地方南部", scale: 40, isArea: true }],
  };
  const promptB: QuakeEvent = {
    id: "PROMPT_B",
    code: 551,
    source: "P2P",
    time: "2026/11/26 02:01:32",
    issue: { type: "ScalePrompt", time: "2026/11/26 02:01:32" },
    earthquake: { time: "2026/11/26 02:00:00", maxScale: 30, hypocenter: { name: "震度速報（震源調査中）" } },
    points: [{ pref: "沖縄県", addr: "沖縄本島北部", scale: 30, isArea: true }],
  };
  assert.equal(resolveSameEarthquake(promptA, promptB), false);

  const mergedPrompts = mergeConfirmedEvents([promptA], [promptB]);
  assert.equal(mergedPrompts.merged.length, 2);
});

test("Scenario 4: Short-interval nearby earthquakes (different IDs or >20s apart / distinct depth) stay separate", () => {
  const q1 = makeConfirmed({
    id: "Q_NEAR_1",
    issue: { type: "DetailScale", time: "2026/11/26 03:01:30", eventId: "20261126030000" },
    earthquake: {
      time: "2026/11/26 03:00:00",
      originTime: "2026/11/26 03:00:00",
      maxScale: 30,
      hypocenter: { name: "茨城県南部", latitude: 36.1, longitude: 140.0, depth: 40, magnitude: 4.0 },
    },
  });
  const q2DiffId = makeConfirmed({
    id: "Q_NEAR_2",
    issue: { type: "DetailScale", time: "2026/11/26 03:02:00", eventId: "20261126030025" },
    earthquake: {
      time: "2026/11/26 03:00:25",
      originTime: "2026/11/26 03:00:25",
      maxScale: 30,
      hypocenter: { name: "茨城県南部", latitude: 36.1, longitude: 140.0, depth: 40, magnitude: 4.1 },
    },
  });
  assert.equal(resolveSameEarthquake(q1, q2DiffId), false);

  // Same minute WITHOUT explicit eventId, but 25s apart -> MUST NOT merge (previous bug used 60s window!)
  const q1NoId: QuakeEvent = { ...q1, eventId: undefined, issue: { type: "DetailScale", time: q1.issue!.time } };
  const q2NoId: QuakeEvent = { ...q2DiffId, eventId: undefined, issue: { type: "DetailScale", time: q2DiffId.issue!.time } };
  assert.equal(resolveSameEarthquake(q1NoId, q2NoId), false);

  // Even identical second without eventId, if depth differs sharply (10km vs 80km) -> distinct
  const qDeepNoId: QuakeEvent = {
    ...q1NoId,
    id: "Q_DEEP",
    earthquake: {
      ...q1NoId.earthquake!,
      hypocenter: { ...q1NoId.earthquake!.hypocenter!, depth: 85 },
    },
  };
  assert.equal(resolveSameEarthquake(q1NoId, qDeepNoId), false);

  const m = mergeConfirmedEvents([q1NoId], [q2NoId, qDeepNoId]);
  assert.equal(m.merged.length, 3);
});

test("Scenario 5: Out-of-order receipt (EEW #3 -> #2 rejected; DetailScale -> ScalePrompt enriched cleanly)", () => {
  // EEW #3 arrives before EEW #2
  const eew3 = makeWolfx({
    EventID: "20261126040000",
    Serial: 3,
    AnnouncedTime: "2026/11/26 04:00:12",
    MaxIntensity: "5-",
    isWarn: true,
    isFinal: true,
  });
  const eew2 = makeWolfx({
    EventID: "20261126040000",
    Serial: 2,
    AnnouncedTime: "2026/11/26 04:00:08",
    MaxIntensity: "4",
    isWarn: false,
    isFinal: false,
  });

  const a1 = ingestEewEntry([], eew3, "WOLFX");
  const a2 = ingestEewEntry(a1.nextList, eew2, "WOLFX");
  assert.equal(a1.decision, "activate");
  assert.equal(a2.decision, "ignore");
  assert.equal(a2.nextList.length, 1);

  const store = createEventStore();
  assert.equal(ingestIntoEventStore(store, eew3, "WOLFX").status, "accepted");
  assert.equal(ingestIntoEventStore(store, eew2, "WOLFX").status, "ignored_stale");

  // Confirmed out-of-order: DetailScale arrives BEFORE late ScalePrompt
  const detail = makeConfirmed({
    id: "OOO_DETAIL",
    issue: { type: "DetailScale", time: "2026/11/26 04:03:00", eventId: "20261126040000" },
    earthquake: {
      time: "2026/11/26 04:00:00",
      originTime: "2026/11/26 04:00:00",
      maxScale: 50,
      domesticTsunami: "None",
      hypocenter: { name: "熊本県天草・芦北地方", latitude: 32.3, longitude: 130.5, depth: 10, magnitude: 5.1 },
    },
  });
  const latePrompt: QuakeEvent = {
    id: "OOO_PROMPT",
    code: 551,
    source: "P2P",
    time: "2026/11/26 04:01:30",
    issue: { type: "ScalePrompt", time: "2026/11/26 04:01:30", eventId: "20261126040000" },
    earthquake: {
      time: "2026/11/26 04:00:00",
      maxScale: 45,
      hypocenter: { name: "震源調査中", latitude: null, longitude: null },
    },
    points: [{ pref: "熊本県", addr: "熊本県天草・芦北", scale: 45, isArea: true }],
  };

  const sDetail = ingestIntoEventStore(store, detail, "JMA");
  assert.equal(sDetail.record.lifecycleState, "confirmed_received");
  const sLatePrompt = ingestIntoEventStore(store, latePrompt, "P2P");
  // Must remain confirmed_received (not downgrade back to intensity_received)
  assert.equal(sLatePrompt.record.lifecycleState, "confirmed_received");
  assert.equal(sLatePrompt.record.confirmed?.highestType, "DetailScale");

  const merged = mergeConfirmedEvents([detail], [latePrompt]);
  const promptStored = merged.merged.find((x) => x.issue?.type === "ScalePrompt");
  assert.ok(promptStored);
  // Out-of-order ScalePrompt inherits confirmed hypocenter from existing DetailScale
  assert.equal(promptStored.earthquake?.hypocenter?.name, "熊本県天草・芦北地方");
  assert.equal(promptStored.earthquake?.hypocenter?.magnitude, 5.1);
});

test("Scenario 6 & 7: EEW cancellation locks out stale resurrection & late EEW after confirmed is ignored", () => {
  const store = createEventStore();
  const eew1 = makeWolfx({ EventID: "20261126050000", Serial: 1, OriginTime: "2026/11/26 05:00:00" });
  const cancelP2p = makeP2pEew({
    id: "P2P_CANCEL_1",
    cancelled: true,
    issue: { type: "EEW", eventId: "20261126050000", serial: "2", time: "2026/11/26 05:00:12" },
    earthquake: { originTime: "2026/11/26 05:00:00" },
  });
  const staleResend = makeWolfx({
    EventID: "20261126050000",
    Serial: 2,
    OriginTime: "2026/11/26 05:00:00",
    AnnouncedTime: "2026/11/26 05:00:10",
    MaxIntensity: "5+",
    isWarn: true,
  });

  // Ingest into list
  const r1 = ingestEewEntry([], eew1, "WOLFX");
  const rCancel = ingestEewEntry(r1.nextList, cancelP2p, "P2P");
  assert.equal(rCancel.decision, "cancel");
  const rStale = ingestEewEntry(rCancel.nextList, staleResend, "WOLFX");
  assert.equal(rStale.decision, "ignore");

  // Store state machine
  assert.equal(ingestIntoEventStore(store, eew1, "WOLFX").status, "accepted");
  const cRes = ingestIntoEventStore(store, cancelP2p, "P2P");
  assert.equal(cRes.status, "cancelled");
  assert.equal(cRes.record.lifecycleState, "eew_cancelled");

  const staleStoreRes = ingestIntoEventStore(store, staleResend, "WOLFX");
  assert.equal(staleStoreRes.status, "ignored_stale");
  assert.equal(staleStoreRes.record.lifecycleState, "eew_cancelled");

  // Uncancelled quake receiving DetailScale rejects late EEW poll
  const store2 = createEventStore();
  const confirmed = makeConfirmed({
    issue: { type: "DetailScale", time: "2026/11/26 06:04:00", eventId: "20261126060000" },
    earthquake: { time: "2026/11/26 06:00:00", originTime: "2026/11/26 06:00:00", maxScale: 40 },
  });
  assert.equal(ingestIntoEventStore(store2, confirmed, "JMA").record.lifecycleState, "confirmed_received");
  const lateEew = makeWolfx({ EventID: "20261126060000", Serial: 5, OriginTime: "2026/11/26 06:00:00" });
  const lateRes = ingestIntoEventStore(store2, lateEew, "WOLFX");
  assert.equal(lateRes.status, "ignored_stale");
  assert.equal(lateRes.record.lifecycleState, "confirmed_received");
});

test("Scenario 8: Forecast-to-confirmed transition & strict predicted vs confirmed data separation", () => {
  const store = createEventStore();
  const originTime = "2026/11/26 07:00:00";

  // 1. Assumption EEW (PLUM M1.0 dummy, estimated maxScale 50)
  const assumptionEew = makeP2pEew({
    isAssumption: true,
    isFinal: true,
    issue: { eventId: "20261126070000", serial: "1", time: "2026/11/26 07:00:08", isFinal: true },
    earthquake: {
      originTime,
      condition: "仮定震源要素",
      maxScale: 50,
      hypocenter: { name: "熊本県天草・芦北地方", latitude: 32.2, longitude: 130.2, depth: 10, magnitude: 1.0 },
    },
  });
  const s1 = ingestIntoEventStore(store, assumptionEew, "P2P");
  assert.equal(s1.record.lifecycleState, "awaiting_post_quake");
  assert.equal(s1.record.hypocenterSourceKind, "assumption");

  // 2. ScalePrompt arrives (no confirmed hypocenter yet, maxScale 40)
  const prompt: QuakeEvent = {
    id: "SEP_PROMPT",
    code: 551,
    source: "P2P",
    time: "2026/11/26 07:01:30",
    issue: { type: "ScalePrompt", time: "2026/11/26 07:01:30", eventId: "20261126070000" },
    earthquake: {
      time: originTime,
      maxScale: 40,
      hypocenter: { name: "震源調査中", latitude: null, longitude: null },
    },
    points: [{ pref: "熊本県", addr: "熊本県天草・芦北", scale: 40, isArea: true }],
  };
  const s2 = ingestIntoEventStore(store, prompt, "P2P");
  assert.equal(s2.record.lifecycleState, "intensity_received");
  assert.ok(s2.record.predicted);
  assert.ok(s2.record.confirmed);
  assert.equal(s2.record.predicted?.maxScale, 50);
  assert.equal(s2.record.confirmed?.maxScale, 40);

  // findRelatedQuakeInfo supplements ScalePrompt with EEW reference ONLY as "EEW推定・参考", suppressing M1.0 dummy
  const eewEntry: EewEntry = {
    key: "k1",
    groupKey: "20261126070000",
    serial: "1",
    serialNum: 1,
    source: "P2P",
    receivedAt: Date.now(),
    isWarn: true,
    isFinal: true,
    time: assumptionEew.time!,
    label: "熊本県天草・芦北地方",
    scale: 50,
    data: assumptionEew,
  };
  const rel = findRelatedQuakeInfo(prompt, [prompt], [eewEntry]);
  assert.equal(rel.supplementSource, "EEW推定・参考");
  assert.equal(rel.hypoSourceKind, "assumption");
  assert.equal(rel.magnitude, null); // Dummy M1.0 MUST be suppressed!
  assert.equal(rel.maxScale, 40); // Confirmed scale stays 40, NOT 50!

  // 3. Official Destination arrives with M4.1 -> confirmed overwrites EEW reference
  const dest = makeConfirmed({
    id: "SEP_DEST",
    source: "JMA",
    issue: { type: "Destination", time: "2026/11/26 07:02:10", eventId: "20261126070000" },
    earthquake: {
      time: originTime,
      originTime,
      maxScale: -1,
      domesticTsunami: "None",
      hypocenter: { name: "熊本県天草・芦北地方", latitude: 32.2, longitude: 130.2, depth: 0, magnitude: 4.1 },
    },
    points: [],
  });
  const relAfterDest = findRelatedQuakeInfo(prompt, [prompt, dest], [eewEntry]);
  assert.equal(relAfterDest.supplementSource, "震源情報");
  assert.equal(relAfterDest.hypoSourceKind, "confirmed");
  assert.equal(relAfterDest.magnitude, 4.1);
  assert.equal(relAfterDest.tsunamiText, "津波の心配なし");

  // 4. DetailScale transitions lifecycle to confirmed_received
  const detail = makeConfirmed({
    id: "SEP_DETAIL",
    source: "JMA",
    issue: { type: "DetailScale", time: "2026/11/26 07:03:00", eventId: "20261126070000" },
    earthquake: { time: originTime, originTime, maxScale: 40, domesticTsunami: "None" },
  });
  const s3 = ingestIntoEventStore(store, detail, "JMA");
  assert.equal(s3.record.lifecycleState, "confirmed_received");
});

test("Scenario 9: Conflicting multi-source data records explicit conflicts and applies deterministic source priority", () => {
  // P2P DetailScale arrives first with M5.0 and maxScale 45
  const p2pDetail = makeConfirmed({
    id: "P2P_CONF_1",
    source: "P2P",
    receivedVia: "P2P",
    issue: { type: "DetailScale", time: "2026/11/26 08:02:00", eventId: "20261126080000" },
    earthquake: {
      time: "2026/11/26 08:00:00",
      originTime: "2026/11/26 08:00:00",
      maxScale: 45,
      domesticTsunami: "None",
      hypocenter: { name: "日向灘", latitude: 32.0, longitude: 132.0, depth: 30, magnitude: 5.0 },
    },
  });

  // JMA official arrives with M5.5, depth 20, maxScale 50 (conflict!)
  const jmaDetail = normalizeJmaEvent({
    id: "JMA_CONF_1",
    time: "2026/11/26 08:02:30",
    issue: { type: "DetailScale", time: "2026/11/26 08:02:30", eventId: "20261126080000", infoType: "訂正", correct: true },
    earthquake: {
      time: "2026/11/26 08:00:00",
      originTime: "2026/11/26 08:00:00",
      maxScale: 50,
      domesticTsunami: "Checking",
      hypocenter: { name: "日向灘", latitude: 32.0, longitude: 132.0, depth: 20, magnitude: 5.5 },
    },
    points: [
      { pref: "宮崎県", addr: "宮崎市", scale: 50, latitude: 31.91, longitude: 131.42 },
      { pref: "大分県", addr: "佐伯市", scale: 40, latitude: 32.96, longitude: 131.9 },
    ],
  });

  const mergedRes = mergeConfirmedEvents([p2pDetail], [jmaDetail]);
  assert.equal(mergedRes.merged.length, 1);
  const item = mergedRes.merged[0];
  assert.equal(item.source, "HYBRID");
  assert.equal(item.earthquake?.hypocenter?.magnitude, 5.5);
  assert.equal(item.earthquake?.maxScale, 50);
  assert.ok(item.conflicts && item.conflicts.length >= 2, "Should record magnitude/maxScale/tsunami conflicts");
  const fields = item.conflicts!.map((c) => c.field);
  assert.ok(fields.includes("magnitude"));
  assert.ok(fields.includes("maxScale"));

  // Check store also records conflicts cleanly
  const store = createEventStore();
  ingestIntoEventStore(store, p2pDetail, "P2P");
  const s2 = ingestIntoEventStore(store, jmaDetail, "JMA");
  assert.ok(s2.conflictsAdded.length >= 2);
});

test("Scenario 10 & 11: Missing/synthetic eventId handling and strict anti-false-merge", () => {
  // Synthetic IDs must be rejected by cleanExplicitEventId
  assert.equal(cleanExplicitEventId("EEW_12345"), null);
  assert.equal(cleanExplicitEventId("JMA_2026_DetailScale"), null);
  assert.equal(cleanExplicitEventId("P2P_foo"), null);
  assert.equal(cleanExplicitEventId("20261126090000"), "20261126090000");

  // Event missing eventId with zero geographic signals cannot falsely merge
  const noGeoA: QuakeEvent = {
    id: "NOGEO_A",
    code: 551,
    time: "2026/11/26 09:01:00",
    issue: { type: "ScalePrompt", time: "2026/11/26 09:01:00" },
    earthquake: { time: "2026/11/26 09:00:00", maxScale: 30, hypocenter: { name: "震源調査中" } },
    points: [],
  };
  const noGeoB: QuakeEvent = {
    id: "NOGEO_B",
    code: 551,
    time: "2026/11/26 09:01:05",
    issue: { type: "ScalePrompt", time: "2026/11/26 09:01:05" },
    earthquake: { time: "2026/11/26 09:00:00", maxScale: 30, hypocenter: { name: "震源調査中" } },
    points: [],
  };
  assert.equal(resolveSameEarthquake(noGeoA, noGeoB), false);

  // Event missing eventId WITH matching origin & geographic corroboration (ScalePrompt Miyagi + Destination 宮城県沖) merges!
  const promptMiyagi: QuakeEvent = {
    id: "PROMPT_MIYAGI",
    code: 551,
    source: "P2P",
    time: "2026/11/26 09:01:20",
    issue: { type: "ScalePrompt", time: "2026/11/26 09:01:20" },
    earthquake: { time: "2026/11/26 09:00:00", maxScale: 40, hypocenter: { name: "震源調査中" } },
    points: [{ pref: "宮城県", addr: "宮城県中部", scale: 40, isArea: true }],
  };
  const destMiyagi: QuakeEvent = {
    id: "DEST_MIYAGI",
    code: 551,
    source: "JMA",
    time: "2026/11/26 09:02:00",
    issue: { type: "Destination", time: "2026/11/26 09:02:00" },
    earthquake: {
      time: "2026/11/26 09:00:00",
      maxScale: -1,
      hypocenter: { name: "宮城県沖", latitude: 38.3, longitude: 141.7, depth: 50, magnitude: 4.9 },
    },
    points: [],
  };
  assert.equal(resolveSameEarthquake(promptMiyagi, destMiyagi), true);
  assert.equal(areSameEarthquake(promptMiyagi, destMiyagi), true);

  // findMatchingEewGroupKey keeps unrelated missing-ID EEWs isolated
  const eewA = normalizeP2pEvent({
    id: "EEW_NOID_A",
    code: 556,
    time: "2026/11/26 09:05:05",
    issue: { type: "EEW", serial: "1", time: "2026/11/26 09:05:05" },
    earthquake: {
      originTime: "2026/11/26 09:05:00",
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.5, depth: 40, magnitude: 4.7 },
    },
    areas: [{ name: "福島県浜通り", scaleFrom: 30, scaleTo: 30 }],
  });
  const eewB = normalizeP2pEvent({
    id: "EEW_NOID_B",
    code: 556,
    time: "2026/11/26 09:05:06",
    issue: { type: "EEW", serial: "1", time: "2026/11/26 09:05:06" },
    earthquake: {
      originTime: "2026/11/26 09:05:00",
      hypocenter: { name: "鹿児島県薩摩地方", latitude: 31.6, longitude: 130.5, depth: 10, magnitude: 4.3 },
    },
    areas: [{ name: "鹿児島県薩摩", scaleFrom: 30, scaleTo: 30 }],
  });
  const rA = ingestEewEntry([], eewA, "P2P");
  const matchedKey = findMatchingEewGroupKey(eewB, rA.nextList);
  assert.notEqual(matchedKey, rA.entry.groupKey);
});

test("Scenario 12: Post-reconnect redelivery idempotency & lifecycle transition invariants", () => {
  // Lifecycle transition matrix checks
  assert.equal(isValidLifecycleTransition("eew_received", "eew_updating"), true);
  assert.equal(isValidLifecycleTransition("eew_updating", "eew_cancelled"), true);
  assert.equal(isValidLifecycleTransition("eew_cancelled", "eew_updating"), false);
  assert.equal(isValidLifecycleTransition("confirmed_received", "eew_received"), false);
  assert.equal(isValidLifecycleTransition("confirmed_received", "intensity_received"), false);
  assert.equal(isValidLifecycleTransition("intensity_received", "confirmed_received"), true);

  // Reconnect replays history packets in random order -> store stays clean and zero duplicates
  const store = createEventStore();
  const wolfx1 = makeWolfx({ EventID: "20261126100000", Serial: 1, OriginTime: "2026/11/26 10:00:00" });
  const wolfx2 = makeWolfx({
    EventID: "20261126100000",
    Serial: 2,
    OriginTime: "2026/11/26 10:00:00",
    AnnouncedTime: "2026/11/26 10:00:09",
    MaxIntensity: "4",
    isFinal: true,
  });
  const detail = makeConfirmed({
    id: "RECONN_DETAIL",
    source: "JMA",
    issue: { type: "DetailScale", time: "2026/11/26 10:03:00", eventId: "20261126100000" },
    earthquake: { time: "2026/11/26 10:00:00", originTime: "2026/11/26 10:00:00", maxScale: 40 },
  });

  ingestIntoEventStore(store, wolfx1, "WOLFX");
  ingestIntoEventStore(store, wolfx2, "WOLFX");
  ingestIntoEventStore(store, detail, "JMA");
  assert.equal(store.records.size, 1);

  // Replay everything after WS reconnect
  assert.equal(ingestIntoEventStore(store, { ...wolfx1 }, "WOLFX").status, "duplicate");
  assert.equal(ingestIntoEventStore(store, { ...wolfx2 }, "WOLFX").status, "duplicate");
  assert.equal(ingestIntoEventStore(store, { ...detail }, "JMA").status, "duplicate");
  const rec = [...store.records.values()][0];
  assert.equal(rec.lifecycleState, "confirmed_received");

  // Extra check: canonicalEventKey & buildPacketKey stability & detectFieldConflicts same-source no-op
  assert.equal(canonicalEventKey(wolfx1), "EV_20261126100000");
  assert.equal(extractExplicitEventId(wolfx1), "20261126100000");
  assert.equal(buildPacketKey(wolfx1), buildPacketKey({ ...wolfx1 }));
  assert.equal(normalizeIncomingEvent(detail, "JMA").metadata.reportKind, "detail_scale");
  assert.equal(
    detectFieldConflicts({
      existingSource: "JMA",
      incomingSource: "JMA",
      existingMaxScale: 30,
      incomingMaxScale: 40,
      resolutionForIncoming: "accepted_incoming",
      recordedAt: 1,
    }).length,
    0
  );
});

test("Scenario 13: Follow-up ScalePrompt and DetailScale cumulatively retain and add areas/stations", () => {
  const prompt1: QuakeEvent = {
    id: "CUMUL_PROMPT_1",
    code: 551,
    source: "P2P",
    time: "2026/11/26 11:01:00",
    issue: { type: "ScalePrompt", time: "2026/11/26 11:01:00", eventId: "20261126110000", serial: "1" },
    earthquake: {
      time: "2026/11/26 11:00:00",
      originTime: "2026/11/26 11:00:00",
      maxScale: 40,
      hypocenter: { name: "震源調査中" },
    },
    points: [
      { pref: "大阪府", addr: "大阪府北部", areaCode: "520", scale: 40, isArea: true },
      { pref: "京都府", addr: "京都府南部", areaCode: "511", scale: 30, isArea: true },
    ],
  };
  const prompt2Delta: QuakeEvent = {
    id: "CUMUL_PROMPT_2",
    code: 551,
    source: "P2P",
    time: "2026/11/26 11:01:40",
    issue: { type: "ScalePrompt", time: "2026/11/26 11:01:40", eventId: "20261126110000", serial: "2" },
    earthquake: {
      time: "2026/11/26 11:00:00",
      originTime: "2026/11/26 11:00:00",
      maxScale: 50,
      hypocenter: { name: "震源調査中" },
    },
    points: [
      { pref: "大阪府", addr: "大阪府北部", areaCode: "520", scale: 50, isArea: true },
      { pref: "兵庫県", addr: "兵庫県南東部", areaCode: "531", scale: 40, isArea: true },
    ],
  };

  const mergedPrompt = mergeConfirmedEvents([prompt1], [prompt2Delta]);
  assert.equal(mergedPrompt.merged.length, 1);
  const pPts = mergedPrompt.merged[0].points || [];
  assert.equal(pPts.length, 3);
  assert.equal(pPts.find((p) => p.areaCode === "520")?.scale, 50);
  assert.equal(pPts.find((p) => p.areaCode === "511")?.scale, 30);
  assert.equal(pPts.find((p) => p.areaCode === "531")?.scale, 40);

  const detail1 = makeConfirmed({
    id: "CUMUL_DETAIL_1",
    issue: { type: "DetailScale", time: "2026/11/26 11:03:00", eventId: "20261126110000", serial: "1" },
    earthquake: {
      time: "2026/11/26 11:00:00",
      originTime: "2026/11/26 11:00:00",
      maxScale: 40,
      hypocenter: { name: "大阪府北部", latitude: 34.84, longitude: 135.62, depth: 10, magnitude: 5.0 },
    },
    points: [{ pref: "大阪府", addr: "高槻市立第２中学校", scale: 40, latitude: 34.85, longitude: 135.62 }],
  });
  const detail2 = makeConfirmed({
    id: "CUMUL_DETAIL_2",
    issue: { type: "DetailScale", time: "2026/11/26 11:03:40", eventId: "20261126110000", serial: "2" },
    earthquake: {
      time: "2026/11/26 11:00:00",
      originTime: "2026/11/26 11:00:00",
      maxScale: 50,
      hypocenter: { name: "大阪府北部", latitude: 34.84, longitude: 135.62, depth: 10, magnitude: 5.2 },
    },
    points: [{ pref: "大阪府", addr: "茨木市東中条町", scale: 50, latitude: 34.81, longitude: 135.57 }],
  });

  const mergedDetail = mergeConfirmedEvents([detail1], [detail2]);
  assert.equal(mergedDetail.merged.length, 1);
  assert.equal(mergedDetail.merged[0].points?.length, 2);
});

