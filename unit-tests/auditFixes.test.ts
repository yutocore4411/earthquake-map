import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";

import {
  JMA2001_MAX_SURFACE_DIST_KM,
  lookupJma2001Times,
  lookupJma2001WaveFront,
} from "../src/data/jma2001.ts";
import {
  applyServerClockSample,
  getServerClockOffsetMs,
  syncedNowMs,
} from "../src/utils/clockSync.ts";
import {
  isTestOrTrainingTelegram,
  normalizeJmaEvent,
  normalizeP2pEvent,
} from "../src/utils/eventManager.ts";
import { PAST_EVENTS } from "../src/data/pastEvents.ts";
import {
  classifyEewAnnouncement,
  detectEewStationCount,
  estimateInstrumentalIntensityAt,
  estimateScaleAt,
  estimateWaveArrivalTimes,
  extractEewWarningAreas,
  normalizeWolfxEEW,
  resolveEewIntensityHypo,
} from "../src/utils/quakeUtils.ts";

test("Fix 1: P2P 556 respects forecast vs warning (never forces isWarn=true) and filters test/training telegrams", () => {
  // Forecast EEW without explicit isWarn and low scale must NOT become isWarn: true
  const forecast = normalizeP2pEvent({
    id: "P2P_FORECAST_1",
    code: 556,
    time: "2026/12/01 10:00:05",
    issue: { type: "EEW", eventId: "20261201100000", serial: "1" },
    earthquake: {
      originTime: "2026/12/01 10:00:00",
      maxScale: 30,
      hypocenter: { name: "福島県沖", latitude: 37.5, longitude: 141.5, depth: 40, magnitude: 4.5 },
    },
    areas: [{ name: "福島県浜通り", scaleFrom: 30, scaleTo: 30 }],
  });
  assert.equal(forecast.isWarn, false);
  assert.equal(forecast.test, undefined);

  // Explicit isWarn: false even with empty areas preserves forecast state
  const explicitForecast = normalizeP2pEvent({
    id: "P2P_FORECAST_2",
    code: 556,
    time: "2026/12/01 10:00:06",
    isWarn: false,
    issue: { type: "EEW", eventId: "20261201100000", serial: "1" },
    earthquake: { originTime: "2026/12/01 10:00:00", maxScale: 50 },
    areas: [{ name: "宮崎県南部", kindCode: "10", scaleFrom: 45, scaleTo: 50 }],
  });
  assert.equal(explicitForecast.isWarn, false);

  // Warning P2P 556 without explicit isWarn but kindCode "10" or scale >= 45 becomes isWarn: true
  const warnByKind = normalizeP2pEvent({
    id: "P2P_WARN_1",
    code: 556,
    time: "2026/12/01 10:00:08",
    issue: { type: "EEW", eventId: "20261201100001", serial: "2" },
    earthquake: { originTime: "2026/12/01 10:00:00", maxScale: 40 },
    areas: [{ name: "宮崎県南部", kindCode: "10", scaleFrom: 40, scaleTo: 45 }],
  });
  assert.equal(warnByKind.isWarn, true);

  // Cancelled P2P 556 forces isWarn: false even if raw.isWarn was true
  const cancelledWarn = normalizeP2pEvent({
    id: "P2P_CANCEL_1",
    code: 556,
    time: "2026/12/01 10:00:12",
    isWarn: true,
    cancelled: true,
    issue: { type: "EEW", eventId: "20261201100001", serial: "3" },
  });
  assert.equal(cancelledWarn.isWarn, false);

  // test: true / 訓練 / 試験 telegram detection across JMA, P2P, Wolfx
  assert.equal(isTestOrTrainingTelegram({ test: true }), true);
  assert.equal(isTestOrTrainingTelegram({ isTraining: true }), true);
  assert.equal(isTestOrTrainingTelegram({ Title: "緊急地震速報（訓練）" }), true);
  assert.equal(isTestOrTrainingTelegram({ issue: { type: "訓練" } }), true);
  assert.equal(isTestOrTrainingTelegram({ Title: "緊急地震速報（予報）" }), false);

  const p2pTest = normalizeP2pEvent({
    id: "P2P_TEST_1",
    code: 556,
    test: true,
    time: "2026/12/01 10:05:00",
  });
  assert.equal(p2pTest.test, true);

  const jmaTest = normalizeJmaEvent({
    id: "JMA_TEST_1",
    time: "2026/12/01 10:05:00",
    issue: { type: "DetailScale", infoType: "訓練", time: "2026/12/01 10:05:00" },
  });
  assert.equal(jmaTest.test, true);

  const wolfxTrain = normalizeWolfxEEW({
    EventID: "20261201100500",
    Serial: 1,
    OriginTime: "2026/12/01 10:05:00",
    AnnouncedTime: "2026/12/01 10:05:05",
    Hypocenter: "相模湾",
    Latitude: 35.1,
    Longitude: 139.3,
    Depth: 10,
    Magnitude: 6.0,
    MaxIntensity: "5+",
    isTraining: true,
  });
  assert.ok(wolfxTrain);
  assert.equal(wolfxTrain.test, true);
});

test("Fix 2: Assumption hypocenter & null Magnitude handling prevent false M1.0 / sub-1 intensity bug", () => {
  // Null Magnitude in Wolfx MUST NOT be coerced to 0 <= 1.0 as assumption EEW
  const wolfxNullMag = normalizeWolfxEEW({
    EventID: "20261201110000",
    Serial: 1,
    OriginTime: "2026/12/01 11:00:00",
    AnnouncedTime: "2026/12/01 11:00:05",
    Hypocenter: "熊本県天草・芦北地方",
    Latitude: 32.3,
    Longitude: 130.5,
    Depth: 10,
    Magnitude: null,
    MaxIntensity: "4",
    isWarn: false,
  });
  assert.ok(wolfxNullMag);
  assert.equal(wolfxNullMag.isAssumption, false);
  assert.equal(wolfxNullMag.earthquake?.hypocenter?.magnitude, null);

  // Explicit assumption PLUM EEW with M1.0 clears dummy magnitude and keeps maxScale
  const wolfxAssumption = normalizeWolfxEEW({
    EventID: "20261201110100",
    Serial: 1,
    OriginTime: "2026/12/01 11:01:00",
    AnnouncedTime: "2026/12/01 11:01:05",
    Title: "緊急地震速報（仮定震源要素）",
    Hypocenter: "熊本県熊本地方",
    Latitude: 32.8,
    Longitude: 130.7,
    Depth: 10,
    Magnitude: 1.0,
    MaxIntensity: "5-",
    isAssumption: true,
    WarnArea: [{ Chiiki: "熊本県熊本", Shindo1: "4", Shindo2: "over", Arrive: "11:01:05" }],
  });
  assert.ok(wolfxAssumption);
  assert.equal(wolfxAssumption.isAssumption, true);
  assert.equal(wolfxAssumption.earthquake?.hypocenter?.magnitude, null);
  assert.equal(wolfxAssumption.areas?.length, 1);
  assert.equal(wolfxAssumption.areas?.[0].scaleFrom, 40);
  assert.equal(wolfxAssumption.areas?.[0].scaleTo, 40);

  // resolveEewIntensityHypo infers representative magnitude for assumption EEW when maxScale >= 30
  const resolved = resolveEewIntensityHypo(
    { name: "熊本県熊本地方", latitude: 32.8, longitude: 130.7, depth: 10, magnitude: 1.0 },
    50,
    true
  );
  assert.ok(resolved);
  assert.ok(typeof resolved.magnitude === "number" && resolved.magnitude > 4.5);

  // Near epicenter should estimate realistic high scale, NEVER "震度1未満" (null)
  const nearScale = estimateScaleAt(resolved, 32.85, 130.72, 50);
  assert.ok(nearScale !== null && nearScale >= 45);

  // Missing magnitude AND missing/low maxScale (<30) stays null instead of using dummy M1.0
  const unknownMag = resolveEewIntensityHypo(
    { name: "不明", latitude: 35.0, longitude: 139.0, depth: 10, magnitude: null },
    -1,
    true
  );
  assert.equal(unknownMag?.magnitude, null);
  assert.equal(estimateScaleAt(unknownMag, 35.0, 139.0, -1), null);
});

test("Fix 3: Server clock offset correction handles skew, jitter deadband, and high RTT", () => {
  const baseClient = Date.now();
  try {
    // Sub-1.5s jitter is snapped to 0 (deadband)
    applyServerClockSample(baseClient + 800, baseClient, 20);
    assert.equal(getServerClockOffsetMs(), 0);

    // +30s server offset applies cleanly
    applyServerClockSample(baseClient + 30_000, baseClient, 40);
    assert.equal(getServerClockOffsetMs(), 30_000);
    const delta = syncedNowMs() - Date.now();
    assert.ok(Math.abs(delta - 30_000) < 200);

    // High RTT (>3000ms) sample is ignored
    applyServerClockSample(baseClient + 90_000, baseClient, 3500);
    assert.equal(getServerClockOffsetMs(), 30_000);
  } finally {
    // Reset shared clock offset so other tests stay deterministic
    applyServerClockSample(baseClient, baseClient, 0);
  }
});

test("Fix 4: JMA2001 deep-earthquake sqrt(t - T0) inverse wavefront & spherical/far bounds", () => {
  // Deep earthquake (depth 400km): check smooth near-epicenter expansion with NO giant initial jump
  const t0 = lookupJma2001Times(400, 0);
  assert.ok(t0.p > 40 && t0.s > 75);
  assert.equal(lookupJma2001WaveFront(400, t0.p, "P"), null);
  assert.equal(lookupJma2001WaveFront(400, t0.s, "S"), null);

  const justAfterP = lookupJma2001WaveFront(400, t0.p + 0.05, "P");
  const laterP = lookupJma2001WaveFront(400, t0.p + 1.0, "P");
  assert.ok(justAfterP && laterP);
  assert.ok(
    justAfterP.radiusKm > 0 && justAfterP.radiusKm < 30,
    `expected smooth small initial P radius at 400km depth, got ${justAfterP.radiusKm}`
  );
  assert.ok(laterP.radiusKm > justAfterP.radiusKm);

  // Forward <-> Inverse exact consistency across shallow & deep events, near-field & far-field
  for (const depth of [0, 10, 60, 280, 400, 700]) {
    for (const dist of [0.5, 1.5, 5, 25, 120, 800, 1990, 2500]) {
      const fwd = lookupJma2001Times(depth, dist);
      const invP = lookupJma2001WaveFront(depth, fwd.p, "P");
      const invS = lookupJma2001WaveFront(depth, fwd.s, "S");
      assert.ok(invP && invS);
      assert.ok(
        Math.abs(invP.radiusKm - dist) < 1e-4,
        `P roundtrip mismatch depth=${depth} dist=${dist}: got ${invP.radiusKm}`
      );
      assert.ok(
        Math.abs(invS.radiusKm - dist) < 1e-4,
        `S roundtrip mismatch depth=${depth} dist=${dist}: got ${invS.radiusKm}`
      );
    }
  }

  // Far-distance extrapolation > 2000km flags extrapolated=true and caps surface radius at pi*R
  const extreme = lookupJma2001WaveFront(10, 1_000_000, "S");
  assert.ok(extreme);
  assert.equal(extreme.extrapolated, true);
  assert.ok(Math.abs(extreme.radiusKm - JMA2001_MAX_SURFACE_DIST_KM) < 1e-6);

  const arrFar = estimateWaveArrivalTimes(10, 2500);
  assert.equal(arrFar.extrapolated, true);
  assert.ok(arrFar.s > arrFar.p && Number.isFinite(arrFar.s));
});

test("Fix 5: JMA formula (Si & Midorikawa 1999 + Matsuoka & Midorikawa 1994 + Midorikawa et al. 1999)", () => {
  // Epicenter: Osaka Northern (34.844, 135.622), M6.1, Depth 10km (crustal, default ARV=1.4)
  const hypo = { name: "大阪府北部", latitude: 34.844, longitude: 135.622, depth: 10, magnitude: 6.1 };

  // Exact numerical verification of epicenter (epi=0, D=10, Mj=6.1, Mw=5.929, ARV=1.4)
  const expectedMw = 6.1 - 0.171;
  const expectedHalfFault = 0.5 * Math.pow(10, 0.5 * expectedMw - 1.85);
  const expectedX = Math.max(3, 10 - expectedHalfFault);
  const expectedPgv600 = Math.pow(
    10,
    0.58 * expectedMw +
      0.0038 * 10 -
      1.29 -
      Math.log10(expectedX + 0.0028 * Math.pow(10, 0.5 * expectedMw)) -
      0.002 * expectedX
  );
  const expectedI0 = 2.68 + 1.72 * Math.log10(0.9 * expectedPgv600 * 1.4);
  const actualI0 = estimateInstrumentalIntensityAt(hypo, 34.844, 135.622);
  assert.ok(actualI0 !== null && Math.abs(actualI0 - expectedI0) < 1e-9);

  // Distance decay profile with ARV=1.4
  assert.equal(estimateScaleAt(hypo, 34.844, 135.622, 55), 50); // 0km: I=5.25 -> 5+
  assert.equal(estimateScaleAt(hypo, 34.93, 135.622, 55), 45); // ~9.6km: I=4.87 -> 5-
  assert.equal(estimateScaleAt(hypo, 34.844 + 25 / 111.32, 135.622, 55), 40); // 25km: I=4.20 -> 4
  assert.equal(estimateScaleAt(hypo, 34.844 + 35 / 111.32, 135.622, 55), 40); // 35km: I=3.91 -> 4
  assert.equal(estimateScaleAt(hypo, 34.844 + 60 / 111.32, 135.622, 55), 30); // 60km: I=3.41 -> 3
  assert.equal(estimateScaleAt(hypo, 34.844 + 90 / 111.32, 135.622, 55), 30); // 90km: I=2.99 -> 3
  assert.equal(estimateScaleAt(hypo, 34.844 + 220 / 111.32, 135.622, 55), 20); // 220km: I=1.86 -> 2
  assert.equal(estimateScaleAt(hypo, 34.844 + 400 / 111.32, 135.622, 55), 10); // 400km: I=0.79 -> 1
  // >= 500km (e.g. Sapporo, N. Tohoku, S. Kyushu): hidden (null)
  assert.equal(estimateScaleAt(hypo, 43.06, 141.35, 55), null);
  assert.equal(estimateScaleAt(hypo, 40.82, 140.74, 55), null);
  assert.equal(estimateScaleAt(hypo, 31.56, 130.56, 55), null);

  // Depth > 150km excluded due to anomalous seismic intensity zone (異常震域)
  assert.equal(estimateScaleAt({ ...hypo, depth: 151 }, 34.844, 135.622), null);
  assert.equal(estimateInstrumentalIntensityAt({ ...hypo, depth: 250 }, 34.844, 135.622), null);
  assert.ok(estimateInstrumentalIntensityAt({ ...hypo, depth: 150 }, 34.844, 135.622) !== null);

  // Fault type term d: crustal (0), interplate (-0.02), intraslab D>=60 (+0.12)
  const iCrustal60 = estimateInstrumentalIntensityAt({ ...hypo, depth: 60 }, 34.844, 135.622, { faultType: "crustal" })!;
  const iInterplate60 = estimateInstrumentalIntensityAt({ ...hypo, depth: 60 }, 34.844, 135.622, { faultType: "interplate" })!;
  const iIntraslab60 = estimateInstrumentalIntensityAt({ ...hypo, depth: 60 }, 34.844, 135.622, { faultType: "intraslab" })!;
  assert.ok(Math.abs(iInterplate60 - iCrustal60 - 1.72 * -0.02) < 1e-9);
  assert.ok(Math.abs(iIntraslab60 - iCrustal60 - 1.72 * 0.12) < 1e-9);

  // Site amplification factor ARV: station ARV vs default 1.4
  const iAmpHigh = estimateInstrumentalIntensityAt(hypo, 34.844, 135.622, { arv: 2.0 })!;
  assert.ok(Math.abs(iAmpHigh - expectedI0 - 1.72 * Math.log10(2.0 / 1.4)) < 1e-9);
  assert.equal(estimateScaleAt(hypo, 34.844, 135.622, null, { arv: 2.0 }), 55); // promoted from 5.25 -> 5.52 (6-)

  // Strict capScale: caps downward (40), does NOT forcibly inflate downward calculation (keeps 50 when capScale=60)
  assert.equal(estimateScaleAt(hypo, 34.844, 135.622, 40), 40);
  assert.equal(estimateScaleAt(hypo, 34.844, 135.622, 60), 50);
});

test("Fix 6: EEW Warning vs Forecast criteria; public build does not synthesize warning areas", () => {
  // 1. Tokyo Bay M9.1 single-station noise MUST be treated as Forecast (NOT Warning)
  const tokyoNoiseWolfx = normalizeWolfxEEW({
    EventID: "20160801170902",
    Serial: 1,
    OriginTime: "2016/08/01 17:09:02",
    AnnouncedTime: "2016/08/01 17:09:04",
    Hypocenter: "東京湾",
    Latitude: 35.58,
    Longitude: 139.88,
    Depth: 10,
    Magnitude: 9.1,
    MaxIntensity: "7",
    isWarn: true,
    Accuracy: { Epicenter: "IPF 法（1 点）" },
  });
  assert.ok(tokyoNoiseWolfx);
  assert.equal(tokyoNoiseWolfx.detectedStations, 1);
  assert.equal(tokyoNoiseWolfx.isWarn, false);
  assert.equal(tokyoNoiseWolfx.eewAnnouncementType, "forecast");

  const tokyoNoiseP2p = normalizeP2pEvent({
    id: "P2P_TOKYO91_NOISE",
    code: 556,
    time: "2016/08/01 17:09:04",
    detectPoints: 1,
    issue: { type: "EEW", eventId: "20160801170902", serial: "1" },
    earthquake: {
      originTime: "2016/08/01 17:09:02",
      maxScale: 70,
      hypocenter: { name: "東京湾", latitude: 35.58, longitude: 139.88, depth: 10, magnitude: 9.1 },
    },
  });
  assert.equal(tokyoNoiseP2p.detectedStations, 1);
  assert.equal(tokyoNoiseP2p.isWarn, false);
  assert.equal(tokyoNoiseP2p.eewAnnouncementType, "forecast");

  assert.equal(PAST_EVENTS.tokyo91.reports[0].warning, false);
  assert.equal(PAST_EVENTS.tokyo91.reports[0].detectedStations, 1);

  // 2. Single-station Forecast threshold: I >= 2.5 (Shindo 3) OR Mj >= 3.5
  assert.equal(detectEewStationCount({ Accuracy: { Epicenter: "IPF 法（1 点）" } }), 1);
  assert.equal(detectEewStationCount({ detectedStations: 2 }), 2);

  const subThreshold = classifyEewAnnouncement({
    detectedStations: 1,
    maxScale: 10,
    magnitude: 2.5,
    depth: 10,
  });
  assert.equal(subThreshold.kind, "none");
  assert.equal(subThreshold.isForecast, false);
  assert.equal(subThreshold.isWarn, false);

  const byMag35 = classifyEewAnnouncement({
    detectedStations: 1,
    maxScale: 20,
    magnitude: 3.5,
    depth: 50,
  });
  assert.equal(byMag35.kind, "forecast");
  assert.equal(byMag35.isForecast, true);
  assert.equal(byMag35.isWarn, false);

  // 3. >= 2 stations & >= 5- (I >= 4.5): Warning + auto-extract all >= 4 (I >= 3.5) subdivisions
  const osakaWolfx = normalizeWolfxEEW({
    EventID: "20180618075834",
    Serial: 2,
    OriginTime: "2018/06/18 07:58:34",
    AnnouncedTime: "2018/06/18 07:58:42",
    Hypocenter: "大阪府北部",
    Latitude: 34.844,
    Longitude: 135.622,
    Depth: 10,
    Magnitude: 6.1,
    Accuracy: { Epicenter: "IPF 法（3 点）" },
  });
  assert.ok(osakaWolfx);
  assert.equal(osakaWolfx.detectedStations, 3);
  assert.equal(osakaWolfx.isWarn, true);
  assert.equal(osakaWolfx.eewAnnouncementType, "warning");
  // EarthQuake Map public build: WarnArea was absent, so no areas are
  // synthesized locally. Only official announcement areas may be shown.
  assert.deepEqual(osakaWolfx.areas, []);

  // Iburi 2018 (M6.7, D=37km, 2+ stations) -> Warning + >= 4 target areas around Iburi/Ishikari
  const iburiClass = classifyEewAnnouncement({
    detectedStations: 2,
    magnitude: 6.7,
    depth: 37,
  });
  assert.equal(iburiClass.kind, "warning");
  assert.equal(iburiClass.isWarn, true);
  assert.ok(iburiClass.maxScale !== null && iburiClass.maxScale >= 45);

  const iburiAreas = extractEewWarningAreas({
    latitude: 42.691,
    longitude: 142.007,
    depth: 37,
    magnitude: 6.7,
  });
  const iburiCodes = new Set(iburiAreas.map((a) => a.code));
  assert.ok(iburiAreas.length >= 10);
  assert.ok(iburiCodes.has("146")); // 胆振地方中東部
  assert.ok(iburiAreas.every((a) => a.instrumentalIntensity >= 3.5 && a.scaleTo >= 40));
});


