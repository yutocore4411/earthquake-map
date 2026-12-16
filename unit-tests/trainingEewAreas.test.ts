import "./setup-dom.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { buildTrainingEewAreas } from "../src/utils/quakeUtils";

test("training Kumamoto M6.7 depth10 reaches predicted 7 near hypocenter", () => {
  const areas = buildTrainingEewAreas(
    { latitude: 32.8, longitude: 130.8, depth: 10, magnitude: 6.7 },
    70,
    []
  );
  assert.ok(areas.length >= 30, `expected many training areas, got ${areas.length}`);
  assert.equal(areas[0].scaleTo, 70);
  assert.match(areas[0].name, /熊本/);
  // 震度7は震源近傍に限定され、広範囲に飽和しない
  assert.ok(areas.filter((a) => a.scaleTo === 70).length <= 3);
});

test("training areas keep official values and fill surrounding subdivisions", () => {
  const official = [
    { code: "741", name: "熊本県熊本", pref: "熊本県", scaleFrom: 60, scaleTo: 70 },
    { code: "740", name: "熊本県阿蘇", pref: "熊本県", scaleFrom: 55, scaleTo: 60 },
  ];
  const areas = buildTrainingEewAreas(
    { latitude: 32.8, longitude: 130.8, depth: 10, magnitude: 7.1 },
    70,
    official
  );
  assert.ok(areas.length > official.length);
  assert.equal(areas.find((a) => a.code === "741")?.scaleTo, 70);
  assert.ok((areas.find((a) => a.code === "740")?.scaleTo ?? 0) >= 60);
  assert.ok(areas.every((a) => a.scaleTo <= 70 && a.scaleFrom <= a.scaleTo));
});

test("training Osaka M6.1 reaches 6弱 and does not exceed cap", () => {
  const areas = buildTrainingEewAreas(
    { latitude: 34.844, longitude: 135.622, depth: 13, magnitude: 6.1 },
    55,
    []
  );
  assert.equal(areas[0].scaleTo, 55);
  assert.ok(areas.length >= 20);
});

test("training Tokyo M9.1 does not saturate wide area at 7", () => {
  const areas = buildTrainingEewAreas(
    { latitude: 35.4, longitude: 139.9, depth: 10, magnitude: 9.1 },
    70,
    []
  );
  assert.equal(areas[0].scaleTo, 70);
  assert.ok(areas.filter((a) => a.scaleTo === 70).length <= 5);
});
