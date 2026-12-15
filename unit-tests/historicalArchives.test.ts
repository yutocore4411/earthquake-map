import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { feature } from "topojson-client";
import type { Topology } from "topojson-specification";

import {
  JMA_SUBDIVISION_AREAS,
  resolveJmaAreaCentroid,
} from "../src/data/jmaAreas.ts";
import { PAST_EVENTS } from "../src/data/pastEvents.ts";
import {
  buildStationRegistry,
  buildTestDetailPoints,
  computeFeatureCentroid,
  detectPastEventAnomalies,
  evaluatePromptViewportFollowup,
  featCode,
  findRelatedQuakeInfo,
  pointInFeature,
  resolvePointPosition,
} from "../src/utils/quakeUtils.ts";

function loadJmaFeatures(): GeoJSON.Feature[] {
  const topoPath = path.resolve(process.cwd(), "public/assets/aistudio/jma_areas.topojson");
  const raw = JSON.parse(fs.readFileSync(topoPath, "utf-8")) as Topology;
  const objKey = Object.keys(raw.objects)[0];
  const fc = feature(raw, raw.objects[objKey]) as GeoJSON.FeatureCollection;
  return fc.features || [];
}

test("Historical archives: all 4 scenarios load real telegram sequences without anomalies", () => {
  const expectedIds = ["osaka2018", "iburi2018", "tohoku2011", "tokyo91"];
  for (const id of expectedIds) {
    const ev = PAST_EVENTS[id];
    assert.ok(ev, `Missing PAST_EVENTS.${id}`);
    const anomalies = detectPastEventAnomalies(ev);
    assert.deepEqual(anomalies, [], `Unexpected anomalies for ${id}: ${JSON.stringify(anomalies)}`);
    assert.ok(ev.reports.length >= 1, `${id} should have EEW reports`);
  }

  // Osaka 2018: 5 EEW milestones w/ areas, 2 ScalePrompt reports (15 -> 35 areas), DetailScale (1464 -> 1489)
  const osaka = PAST_EVENTS.osaka2018;
  assert.equal(osaka.reports.length, 5);
  assert.ok((osaka.reports[0].areas?.length || 0) >= 10);
  assert.equal(osaka.scalePromptReports?.length, 2);
  assert.equal(osaka.scalePromptReports?.[0].points.length, 15);
  assert.equal(osaka.scalePromptReports?.[1].points.length, 35);
  assert.equal(osaka.detailScaleReports?.[0].points.length, 1464);
  assert.equal(osaka.detailScaleReports?.[1].points.length, 1489);

  // Iburi 2018: 7 EEW milestones, 4 ScalePrompt reports (23 -> 42 areas), 651 confirmed DetailScale stations w/ 厚真町鹿沼 Shindo 7 and no lingering 46 placeholders
  const iburi = PAST_EVENTS.iburi2018;
  assert.equal(iburi.reports.length, 7);
  assert.equal(iburi.scalePromptReports?.length, 4);
  assert.equal(iburi.detailScaleReports?.[0].points.length, 651);
  assert.equal(
    iburi.detailScaleReports?.[0].points.some((p) => p[2] === 46),
    true,
    "All initial unreceived-intensity (46) stations must resolve in final Iburi DetailScale"
  );
  const atsuma = iburi.detailScaleReports?.[1].points.find((p) => p[3].includes("厚真町鹿沼"));
  assert.ok(atsuma, "Expected 厚真町鹿沼 in Iburi final DetailScale");
  assert.equal(atsuma?.[2], 46);

  // Tohoku 2011: 10 EEW milestones (M4.3 -> M8.1), 2 ScalePrompt reports (17 -> 48 areas) w/ 大津波警報, 2901 real JMA DetailScale stations
  const tohoku = PAST_EVENTS.tohoku2011;
  assert.equal(tohoku.reports.length, 10);
  assert.equal(tohoku.scalePromptReports?.length, 2);
  assert.equal(tohoku.scalePromptReports?.[0].points.length, 17);
  assert.equal(tohoku.scalePromptReports?.[1].points.length, 48);
  assert.equal(tohoku.scalePromptReports?.[1].tsunamiNotice, "大津波警報を発表中");
  assert.equal(tohoku.detailScaleReports?.[0].points.length, 2901);

  // Tokyo Bay M9.1 cancel scenario: official JMA 2016/08/01 3-report timeline (1 -> 88 -> 91 areas, M--- -> M9.0 -> M9.1) + cancelElapsed = 17s
  const tokyo = PAST_EVENTS.tokyo91;
  assert.equal(tokyo.cancelTest, true);
  assert.equal(tokyo.cancelElapsed, 17);
  assert.equal(tokyo.reports.length, 3);
  assert.equal(tokyo.reports[0].areas?.length, 1);
  assert.equal(tokyo.reports[1].magnitude, 9.0);
  assert.equal(tokyo.reports[1].areas?.length, 88);
  assert.equal(tokyo.reports[2].magnitude, 9.1);
  assert.equal(tokyo.reports[2].isFinal, true);
  assert.equal(tokyo.reports[2].areas?.length, 91);
});

test("buildTestDetailPoints uses archived DetailScale reports directly instead of synthetic grid", () => {
  const step0 = buildTestDetailPoints(PAST_EVENTS.osaka2018, [], [], 0);
  const step1 = buildTestDetailPoints(PAST_EVENTS.osaka2018, [], [], 1);
  assert.equal(step0.points.length, 1464);
  assert.equal(step1.points.length, 1489);
  assert.ok(step1.points.every((p) => p.isArea === false));
  assert.ok(step1.panelPoints.length === 1489);
  assert.ok((step1.panelPoints[0].scale || 0) >= (step1.panelPoints[1].scale || 0));
});

test("computeFeatureCentroid & resolvePointPosition place isArea points deterministically inside JMA subdivision polygons", () => {
  const features = loadJmaFeatures();
  const emptyReg = buildStationRegistry({});
  const boundsCache = new Map();
  const pointCache = new Map();
  const layerMap = new Map();

  // Check Tokyo 23 wards (350), Osaka North (520), Iburi Mid-East (146)
  for (const [code, addr, pref] of [
    ["350", "東京都２３区", "東京都"],
    ["520", "大阪府北部", "大阪府"],
    ["146", "胆振地方中東部", "北海道"],
  ] as const) {
    const feat = features.find((f) => featCode(f) === code);
    assert.ok(feat, `Missing TopoJSON feature for area ${code}`);
    const centroid = computeFeatureCentroid(feat);
    assert.ok(centroid, `Failed to compute centroid for ${code}`);
    assert.equal(pointInFeature(feat, centroid.lng, centroid.lat), true, `Centroid for ${code} must lie inside polygon`);

    const resolved1 = resolvePointPosition(
      { areaCode: code, addr, pref, isArea: true },
      0,
      emptyReg,
      features,
      boundsCache,
      pointCache,
      layerMap
    );
    const resolved2 = resolvePointPosition(
      { areaCode: code, addr, pref, isArea: true },
      5,
      emptyReg,
      features,
      boundsCache,
      pointCache,
      layerMap
    );
    assert.ok(resolved1 && resolved2);
    assert.equal(resolved1.precision, "area");
    assert.equal(resolved1.lat, resolved2.lat);
    assert.equal(resolved1.lon, resolved2.lon);
    assert.equal(resolved1.lat, centroid.lat);
    assert.equal(resolved1.lon, centroid.lng);
  }
});

test("historicalArchives.json has zero mojibake (???/FFFD) and zero null/invalid coordinates across all scenarios", () => {
  const archivePath = path.resolve(process.cwd(), "src/data/historicalArchives.json");
  const rawArchives = JSON.parse(fs.readFileSync(archivePath, "utf-8")) as Record<string, any>;

  const garbledStrings: Array<{ path: string; value: string }> = [];
  const walkStrings = (node: unknown, nodePath: string) => {
    if (typeof node === "string") {
      if (/[?？\uFFFD]/.test(node)) {
        garbledStrings.push({ path: nodePath, value: node });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walkStrings(item, `${nodePath}[${idx}]`));
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        walkStrings(v, `${nodePath}.${k}`);
      }
    }
  };
  walkStrings(rawArchives, "historicalArchives");
  assert.deepEqual(garbledStrings, [], `Unexpected garbled strings: ${JSON.stringify(garbledStrings)}`);

    for (const sc of ["osaka2018", "iburi2018", "tohoku2011", "tokyoBay2015", "noto2024", "kumamoto2016"] as const) {
    const obj = rawArchives[sc];
    assert.ok(obj, `Missing archive ${sc}`);
    for (const rep of obj.scalePromptReports || []) {
      assert.ok(Array.isArray(rep.points) && rep.points.length > 0, `${sc} ScalePrompt ${rep.serial} missing points`);
      for (const pt of rep.points) {
        if (pt.latitude !== undefined && pt.latitude !== null && pt.longitude !== undefined && pt.longitude !== null) {
          assert.equal(typeof pt.latitude, "number", `${sc} ScalePrompt ${pt.addr} latitude must be number`);
          assert.equal(typeof pt.longitude, "number", `${sc} ScalePrompt ${pt.addr} longitude must be number`);
          assert.ok(Number.isFinite(pt.latitude) && Math.abs(pt.latitude) <= 90);
          assert.ok(Number.isFinite(pt.longitude) && Math.abs(pt.longitude) <= 180);
        } else {
          const centroid = resolveJmaAreaCentroid(pt.areaCode, pt.addr, pt.pref);
          assert.ok(centroid, `${sc} ScalePrompt ${pt.pref} ${pt.addr} must resolve via resolveJmaAreaCentroid`);
        }
      }
    }
    for (const pt of obj.detailScaleBase?.points || []) {
      assert.equal(typeof pt[0], "number", `${sc} detailScaleBase lat must be number`);
      assert.equal(typeof pt[1], "number", `${sc} detailScaleBase lon must be number`);
      assert.ok(Number.isFinite(pt[0]) && Math.abs(pt[0]) <= 90);
      assert.ok(Number.isFinite(pt[1]) && Math.abs(pt[1]) <= 180);
    }
    for (const rawPt of obj.detailScaleDelta?.deltaPoints || []) {
      const pt = Array.isArray(rawPt[0]) ? rawPt[0] : Array.isArray(rawPt[1]) ? rawPt[1] : rawPt;
      if (typeof pt[0] === "number" && typeof pt[1] === "number") {
        assert.ok(Number.isFinite(pt[0]) && Math.abs(pt[0]) <= 90);
        assert.ok(Number.isFinite(pt[1]) && Math.abs(pt[1]) <= 180);
      }
    }
  }
});

    

test("All 6 scenarios expose valid Japanese tsunamiNotice and findRelatedQuakeInfo classifies safe/warning texts", () => {
  const expectedTsunami: Record<string, { text: string; warning: boolean; safe: boolean }> = {
    noto2024: { text: "大津波警報を発表中", warning: true, safe: false },
    kumamoto2016: { text: "津波注意報を発表中", warning: true, safe: false },
    tohoku2011: { text: "大津波警報を発表中", warning: true, safe: false },
    iburi2018: { text: "津波の心配なし", warning: false, safe: true },
    osaka2018: { text: "津波の心配なし", warning: false, safe: true },
    tokyoBay2015: { text: "津波の心配なし", warning: false, safe: true },
  };

  for (const [id, exp] of Object.entries(expectedTsunami)) {
    const ev = PAST_EVENTS[id];
    assert.equal(ev.tsunamiNotice, exp.text);
    const details = findRelatedQuakeInfo(
      {
        id: `TEST_${id}`,
        time: ev.originTime,
        issue: { type: "DetailScale", time: ev.originTime },
        earthquake: {
          time: ev.originTime,
          maxScale: ev.maxScale,
          tsunamiNotice: ev.tsunamiNotice,
          hypocenter: {
            name: ev.name,
            latitude: ev.latitude,
            longitude: ev.longitude,
            depth: ev.depth,
            magnitude: ev.magnitude,
          },
        },
      },
      [],
      []
    );
    assert.equal(details.tsunamiText, exp.text);
    assert.equal(details.isTsunamiWarning, exp.warning);
    assert.equal(details.isTsunamiSafe, exp.safe);
  }

  // Also verify full-phrase JMA notice "この地震による津波の心配はありません" normalizes to "津波の心配なし"
  const fullPhrase = findRelatedQuakeInfo(
    {
      id: "TEST_FULL_SAFE",
      time: "2018/06/18 07:58:34",
      issue: { type: "DetailScale", time: "2018/06/18 08:03:00" },
      earthquake: {
        time: "2018/06/18 07:58:34",
        maxScale: 55,
        tsunamiNotice: "この地震による津波の心配はありません",
        hypocenter: { name: "大阪府北部", latitude: 34.8, longitude: 135.6, depth: 13, magnitude: 6.1 },
      },
    },
    [],
    []
  );
  assert.equal(fullPhrase.tsunamiText, "津波の心配なし");
  assert.equal(fullPhrase.isTsunamiSafe, true);
  assert.equal(fullPhrase.isTsunamiWarning, false);

  // Verify JMA notice with trailing period and P2P domesticTsunami="None" also yield "津波の心配なし"
  const fullPhraseWithPeriod = findRelatedQuakeInfo(
    {
      id: "TEST_FULL_SAFE_PERIOD",
      time: "2018/06/18 07:58:34",
      issue: { type: "DetailScale", time: "2018/06/18 08:03:00" },
      earthquake: {
        time: "2018/06/18 07:58:34",
        maxScale: 55,
        domesticTsunami: "None",
        tsunamiNotice: "この地震による津波の心配はありません。",
        hypocenter: { name: "大阪府北部", latitude: 34.8, longitude: 135.6, depth: 13, magnitude: 6.1 },
      },
    },
    [],
    []
  );
  assert.equal(fullPhraseWithPeriod.tsunamiText, "津波の心配なし");
  assert.equal(fullPhraseWithPeriod.isTsunamiSafe, true);

  const p2pNone = findRelatedQuakeInfo(
    {
      id: "TEST_P2P_NONE",
      time: "2018/06/18 07:58:34",
      issue: { type: "DetailScale", time: "2018/06/18 08:03:00" },
      earthquake: {
        time: "2018/06/18 07:58:34",
        maxScale: 55,
        domesticTsunami: "None",
        hypocenter: { name: "大阪府北部", latitude: 34.8, longitude: 135.6, depth: 13, magnitude: 6.1 },
      },
    },
    [],
    []
  );
  assert.equal(p2pNone.tsunamiText, "津波の心配なし");
  assert.equal(p2pNone.isTsunamiSafe, true);
});

test("Runtime ScalePrompt fallback resolves null lat/lon for all 194 JMA areas and all 6 scenarios with valid camera bounds", () => {
  for (const [code, name, pref] of JMA_SUBDIVISION_AREAS) {
    const byCode = resolveJmaAreaCentroid(code, undefined, undefined);
    const byName = resolveJmaAreaCentroid(undefined, name, pref);
    assert.ok(byCode, `Missing centroid by code ${code}`);
    assert.ok(byName, `Missing centroid by name ${pref} ${name}`);
    assert.equal(byCode.code, code);
    assert.equal(byName.code, code);
    assert.ok(byName.lat >= 20 && byName.lat <= 48);
    assert.ok(byName.lon >= 120 && byName.lon <= 150);
  }

  const emptyReg = buildStationRegistry({});
  const boundsCache = new Map();
  const pointCache = new Map();
  const layerMap = new Map();

  for (const id of ["osaka2018", "iburi2018", "tohoku2011", "tokyoBay2015", "noto2024", "kumamoto2016"] as const) {
    const ev = PAST_EVENTS[id];
    const prompt0 = ev.scalePromptReports![0];
    const coords: Array<{ lat: number; lng: number }> = [];
    prompt0.points.forEach((pt, idx) => {
      // Simulate missing coordinates (latitude: null, longitude: null) and unloaded TopoJSON/station registry
      const pos = resolvePointPosition(
        {
          addr: pt.addr,
          pref: pt.pref,
          scale: pt.scale,
          latitude: null,
          longitude: null,
          isArea: true,
        },
        idx,
        emptyReg,
        [],
        boundsCache,
        pointCache,
        layerMap
      );
      assert.ok(pos, `${id} ScalePrompt point ${pt.pref} ${pt.addr} must resolve even with null coords`);
      assert.equal(pos.precision, "area");
      assert.ok(pos.lat >= 20 && pos.lat <= 48);
      assert.ok(pos.lon >= 120 && pos.lon <= 150);
      coords.push({ lat: pos.lat, lng: pos.lon });
    });

    const cam = evaluatePromptViewportFollowup({
      allCoords: coords,
      addedCoords: coords,
      isFollowup: false,
      viewportSize: { x: 1280, y: 800 },
      responsivePadding: { topLeft: [48, 80], bottomRight: [320, 120] },
    });
    assert.equal(cam.shouldMove, true, `${id} ScalePrompt should trigger initial camera follow`);
    assert.equal(cam.reason, "initial");
    assert.ok(cam.bounds && Number.isFinite(cam.bounds.south) && Number.isFinite(cam.bounds.north));
  }
});

