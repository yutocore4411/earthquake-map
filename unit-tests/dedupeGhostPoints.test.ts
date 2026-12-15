import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";

import {
  detailStationIdentityKey,
  ingestEewEntry,
  mergeConfirmedEvents,
  mergeEewAreas,
  mergeQuakePoints,
  mergeRenderedStationPoints,
  subdivisionAreaIdentityKey,
} from "../src/utils/quakeUtils.ts";
import type { EewEntry, QuakeEvent, QuakePoint, RenderedStationPoint } from "../src/types/quake.ts";

test("detailStationIdentityKey uses pref + addr + 4dp coords (or pref + addr without coords) and excludes scale", () => {
  const k1 = detailStationIdentityKey({
    pref: "栃木県",
    addr: "宇都宮市明保野町",
    latitude: 36.54861,
    longitude: 139.86862,
    scale: 30,
  } as QuakePoint);
  const k2 = detailStationIdentityKey({
    pref: "栃木県",
    addr: "宇都宮市明保野町",
    latitude: 36.54864,
    longitude: 139.86859,
    scale: 50,
  } as QuakePoint);
  assert.equal(k1, k2);
  assert.equal(k1, "ST:栃木県|宇都宮市明保野町|36.5486,139.8686");

  // Nearby distinct station (< 0.001 deg apart, differs at 4th decimal place) must NOT collide
  const nearby = detailStationIdentityKey({
    pref: "栃木県",
    addr: "宇都宮市明保野町南",
    latitude: 36.5488,
    longitude: 139.8689,
    scale: 30,
  } as QuakePoint);
  const sameAddrDifferent4dp = detailStationIdentityKey({
    pref: "栃木県",
    addr: "宇都宮市明保野町",
    latitude: 36.5489,
    longitude: 139.8689,
    scale: 30,
  } as QuakePoint);
  assert.notEqual(k1, nearby);
  assert.notEqual(k1, sameAddrDifferent4dp);

  // Without coordinates: pref + addr only, still scale-free and normalized across pref aliases
  const noCoordLow = detailStationIdentityKey({
    pref: "東京都",
    addr: "千代田区大手町",
    scale: 20,
  } as QuakePoint);
  const noCoordHigh = detailStationIdentityKey({
    pref: "東京",
    addr: "千代田区大手町",
    scale: 45,
  } as QuakePoint);
  assert.equal(noCoordLow, noCoordHigh);
  assert.equal(noCoordLow, "ST:東京都|千代田区大手町");

  // Same station name in different prefectures must remain distinct
  const prefA = detailStationIdentityKey({ pref: "東京都", addr: "府中市寿町" });
  const prefB = detailStationIdentityKey({ pref: "広島県", addr: "府中市府川町" });
  assert.notEqual(prefA, prefB);
});

test("DetailScale follow-up overwrites intensity without ghost points and preserves all distinct stations in same municipality", () => {
  const prevPoints: QuakePoint[] = [
    { pref: "栃木県", addr: "宇都宮市明保野町", scale: 50, latitude: 36.5486, longitude: 139.8686, isArea: false },
    { pref: "栃木県", addr: "宇都宮市旭", scale: 40, latitude: 36.5551, longitude: 139.8825, isArea: false },
    { pref: "栃木県", addr: "宇都宮市塙田", scale: 30, latitude: 36.5658, longitude: 139.8836, isArea: false },
    // Two stations < 0.001 deg apart in the same city
    { pref: "栃木県", addr: "宇都宮市中里町分署", scale: 30, latitude: 36.6811, longitude: 139.9111, isArea: false },
  ];

  const followUpPoints: QuakePoint[] = [
    // Downward intensity change (50 -> 40): must overwrite, never leave old 50 ghost
    { pref: "栃木県", addr: "宇都宮市明保野町", scale: 40, latitude: 36.54861, longitude: 139.86862, isArea: false },
    // Upward intensity change (40 -> 45): must overwrite, never leave old 40 ghost
    { pref: "栃木県", addr: "宇都宮市旭", scale: 45, latitude: 36.55512, longitude: 139.88251, isArea: false },
    // Distinct station within 0.0004 deg of 宇都宮市中里町分署
    { pref: "栃木県", addr: "宇都宮市中里町支所", scale: 35, latitude: 36.6814, longitude: 139.9114, isArea: false },
  ];

  const mergedPts = mergeQuakePoints(prevPoints, followUpPoints, "DetailScale", false, true);
  assert.equal(mergedPts.length, 5);
  assert.equal(mergedPts.find((p) => p.addr === "宇都宮市明保野町")?.scale, 40);
  assert.equal(mergedPts.find((p) => p.addr === "宇都宮市旭")?.scale, 45);
  assert.equal(mergedPts.find((p) => p.addr === "宇都宮市塙田")?.scale, 30);
  assert.equal(mergedPts.find((p) => p.addr === "宇都宮市中里町分署")?.scale, 30);
  assert.equal(mergedPts.find((p) => p.addr === "宇都宮市中里町支所")?.scale, 35);

  // Full mergeConfirmedEvents follow-up with newer announced time
  const ev1: QuakeEvent = {
    id: "jma_detail_ev1",
    source: "JMA",
    time: "2026-12-10T10:02:00+09:00",
    issue: { type: "DetailScale", time: "2026-12-10T10:02:00+09:00", eventId: "20261210100000" },
    earthquake: {
      time: "2026-12-10T10:00:00+09:00",
      originTime: "2026-12-10T10:00:00+09:00",
      maxScale: 50,
      hypocenter: { name: "栃木県南部", latitude: 36.5, longitude: 139.8, depth: 10, magnitude: 5.2 },
    },
    points: prevPoints,
  };
  const ev2: QuakeEvent = {
    id: "jma_detail_ev2",
    source: "JMA",
    time: "2026-12-10T10:04:00+09:00",
    issue: { type: "DetailScale", time: "2026-12-10T10:04:00+09:00", eventId: "20261210100000" },
    earthquake: {
      time: "2026-12-10T10:00:00+09:00",
      originTime: "2026-12-10T10:00:00+09:00",
      maxScale: 45,
      hypocenter: { name: "栃木県南部", latitude: 36.5, longitude: 139.8, depth: 10, magnitude: 5.2 },
    },
    points: followUpPoints,
  };

  const res = mergeConfirmedEvents([ev1], [ev2]);
  assert.equal(res.merged.length, 1);
  const pts = res.merged[0].points || [];
  assert.equal(pts.length, 5);
  assert.equal(pts.filter((p) => p.addr === "宇都宮市明保野町").length, 1);
  assert.equal(pts.find((p) => p.addr === "宇都宮市明保野町")?.scale, 40);
  assert.equal(pts.filter((p) => p.addr === "宇都宮市旭").length, 1);
  assert.equal(pts.find((p) => p.addr === "宇都宮市旭")?.scale, 45);
});

test("mergeRenderedStationPoints deduplicates by pref+addr+4dp coords, overwrites downward/upward intensity, and keeps nearby city stations", () => {
  const prevRendered: RenderedStationPoint[] = [
    {
      lat: 34.8481,
      lng: 135.6171,
      scale: 50,
      addr: "高槻市桃園町",
      pref: "大阪府",
      kind: "observed",
    },
    {
      lat: 34.8484,
      lng: 135.6174,
      scale: 40,
      addr: "高槻市消防本部",
      pref: "大阪府",
      kind: "observed",
    },
    {
      lat: 35.6721,
      lng: 139.4801,
      scale: 30,
      addr: "府中市宮西町",
      pref: "東京都",
      kind: "observed",
    },
  ];

  const nextRendered: RenderedStationPoint[] = [
    // Intensity revised downward (50 -> 35) for same station within 4dp rounding
    {
      lat: 34.84812,
      lng: 135.61714,
      scale: 35,
      addr: "高槻市桃園町",
      pref: "大阪府",
      kind: "observed",
    },
    // Same addr in different prefecture must NOT collide
    {
      lat: 34.5712,
      lng: 133.2369,
      scale: 20,
      addr: "府中市宮西町",
      pref: "広島県",
      kind: "observed",
    },
  ];

  const merged = mergeRenderedStationPoints(prevRendered, nextRendered, true);
  // Stations absent from the follow-up report are removed, not kept as ghosts.
  assert.equal(merged.length, 2);
  const takatsukiMain = merged.filter((p) => p.addr === "高槻市桃園町");
  assert.equal(takatsukiMain.length, 1);
  assert.equal(takatsukiMain[0].scale, 35);
  assert.equal(merged.find((p) => p.addr === "高槻市消防本部"), undefined);
  assert.equal(merged.filter((p) => p.addr === "府中市宮西町").length, 1);
});

test("subdivisionAreaIdentityKey and ScalePrompt follow-ups overwrite intensities without ghost entries", () => {
  // Explicit areaCode vs resolved areaCode match, excluding scale
  const keyExplicit = subdivisionAreaIdentityKey({
    areaCode: "350",
    pref: "東京都",
    addr: "東京都２３区",
    scale: 30,
  } as QuakePoint);
  const keyResolved = subdivisionAreaIdentityKey({
    pref: "東京都",
    addr: "東京都２３区",
    scale: 50,
  } as QuakePoint);
  assert.equal(keyExplicit, "AREA:350");
  assert.equal(keyResolved, "AREA:350");

  // Unknown area fallback uses pref + name (distinguishing same local name across prefs)
  const fallbackTokyo = subdivisionAreaIdentityKey({ pref: "東京都", addr: "北部", scale: 20 } as QuakePoint);
  const fallbackOsaka = subdivisionAreaIdentityKey({ pref: "大阪府", addr: "北部", scale: 40 } as QuakePoint);
  assert.notEqual(fallbackTokyo, fallbackOsaka);
  assert.equal(
    subdivisionAreaIdentityKey({ pref: "東京都", addr: "北部", scale: 20 } as QuakePoint),
    subdivisionAreaIdentityKey({ pref: "東京都", addr: "北部", scale: 50 } as QuakePoint)
  );

  // ScalePrompt follow-up changing intensity both upward & downward
  const prompt1: QuakeEvent = {
    id: "prompt_ev_1",
    source: "P2P",
    time: "2026/12/10 11:01:00",
    issue: { type: "ScalePrompt", time: "2026/12/10 11:01:00", eventId: "20261210110000" },
    earthquake: { time: "2026/12/10 11:00:00", maxScale: 45, hypocenter: { name: "震源調査中" } },
    points: [
      { pref: "東京都", addr: "東京都２３区", scale: 45, isArea: true },
      { pref: "神奈川県", addr: "神奈川県東部", scale: 30, isArea: true },
      { pref: "東京都", addr: "北部", scale: 40, isArea: true },
    ],
  };

  const prompt2: QuakeEvent = {
    id: "prompt_ev_2",
    source: "P2P",
    time: "2026/12/10 11:02:30",
    issue: { type: "ScalePrompt", time: "2026/12/10 11:02:30", eventId: "20261210110000" },
    earthquake: { time: "2026/12/10 11:00:00", maxScale: 40, hypocenter: { name: "震源調査中" } },
    points: [
      // Revised downward 45 -> 35 with explicit areaCode
      { pref: "東京都", addr: "東京都２３区", areaCode: "350", scale: 35, isArea: true },
      // Revised upward 30 -> 40
      { pref: "神奈川県", addr: "神奈川県東部", areaCode: "360", scale: 40, isArea: true },
      // Revised downward 40 -> 20 using pref + name fallback
      { pref: "東京都", addr: "北部", scale: 20, isArea: true },
    ],
  };

  const mergedRes = mergeConfirmedEvents([prompt1], [prompt2]);
  assert.equal(mergedRes.merged.length, 1);
  const mergedPoints = mergedRes.merged[0].points || [];
  assert.equal(mergedPoints.length, 3);
  assert.equal(mergedPoints.find((p) => p.addr === "東京都２３区")?.scale, 35);
  assert.equal(mergedPoints.find((p) => p.addr === "神奈川県東部")?.scale, 40);
  assert.equal(mergedPoints.find((p) => p.addr === "北部")?.scale, 20);
});

test("mergeEewAreas and ingestEewEntry overwrite area forecast intensity without ghost entries", () => {
  const oldAreas: NonNullable<QuakeEvent["areas"]> = [
    { name: "東京都２３区", pref: "東京都", scaleFrom: 45, scaleTo: 50, maxScale: 50 },
    { code: "360", name: "神奈川県東部", pref: "神奈川県", scaleFrom: 30, scaleTo: 40, maxScale: 40 },
    { name: "南部", pref: "千葉県", scaleFrom: 30, scaleTo: 30, maxScale: 30 },
  ];
  const newAreas: NonNullable<QuakeEvent["areas"]> = [
    // Explicit code matches resolved code "350" and revises intensity downward 50 -> 40
    { code: "350", name: "東京都２３区", pref: "東京都", scaleFrom: 30, scaleTo: 40, maxScale: 40 },
    // Upward revision 40 -> 50
    { areaCode: "360", name: "神奈川県東部", pref: "神奈川県", scaleFrom: 45, scaleTo: 50, maxScale: 50 },
    // Same local name in a different pref must remain separate
    { name: "南部", pref: "京都府", scaleFrom: 20, scaleTo: 20, maxScale: 20 },
  ];

  const mergedAreas = mergeEewAreas(oldAreas, newAreas, true) || [];
  // Areas absent from the newer report are removed, not kept as ghosts.
  assert.equal(mergedAreas.length, 3);
  const tokyo = mergedAreas.filter((a) => a.name === "東京都２３区");
  assert.equal(tokyo.length, 1);
  assert.equal(tokyo[0].scaleTo, 40);
  assert.equal(tokyo[0].maxScale, 40);

  const kanagawa = mergedAreas.filter((a) => a.name === "神奈川県東部");
  assert.equal(kanagawa.length, 1);
  assert.equal(kanagawa[0].scaleTo, 50);

  const southEntries = mergedAreas.filter((a) => a.name === "南部");
  assert.equal(southEntries.length, 1);
  assert.equal(southEntries[0].pref, "京都府");

  // Cross-source same-serial EEW ingest where newer report revises an area downward
  const eewFirst: QuakeEvent = {
    id: "eew_dm_1",
    eventId: "20261210120000",
    source: "DMDATA",
    time: "2026-12-10T12:00:05+09:00",
    issue: { type: "EEW", serial: "3", time: "2026-12-10T12:00:05+09:00", eventId: "20261210120000" },
    isWarn: true,
    earthquake: {
      originTime: "2026-12-10T12:00:00+09:00",
      maxScale: 50,
      hypocenter: { name: "東京湾", latitude: 35.55, longitude: 139.85, depth: 40, magnitude: 5.8 },
    },
    areas: [
      { code: "350", name: "東京都２３区", pref: "東京都", scaleFrom: 45, scaleTo: 50, maxScale: 50 },
    ],
  };
  const eewSecond: QuakeEvent = {
    id: "eew_wx_1",
    eventId: "20261210120000",
    source: "WOLFX",
    time: "2026-12-10T12:00:07+09:00",
    issue: { type: "EEW", serial: "3", time: "2026-12-10T12:00:07+09:00", eventId: "20261210120000" },
    isWarn: true,
    earthquake: {
      originTime: "2026-12-10T12:00:00+09:00",
      maxScale: 45,
      hypocenter: { name: "東京湾", latitude: 35.55, longitude: 139.85, depth: 40, magnitude: 5.6 },
    },
    areas: [
      { name: "東京都２３区", pref: "東京都", scaleFrom: 40, scaleTo: 45, maxScale: 45 },
    ],
  };

  let list: EewEntry[] = [];
  list = ingestEewEntry(list, eewFirst, "DMDATA").nextList;
  list = ingestEewEntry(list, eewSecond, "WOLFX").nextList;
  assert.equal(list.length, 1);
  const areas = list[0].data.areas || [];
  assert.equal(areas.length, 1);
  assert.equal(areas[0].scaleTo, 45);
  assert.equal(areas[0].maxScale, 45);
});
