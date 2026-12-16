import "./setup-dom.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { eewMaxScale, normalizeWolfxEEW } from "../src/utils/quakeUtils";

test("Wolfx WarnArea Shindo1 is upper bound and Shindo2 is lower bound", () => {
  const ev = normalizeWolfxEEW({
    EventID: "20261216224600",
    Serial: 3,
    Title: "緊急地震速報（警報）",
    AnnouncedTime: "2026/12/16 22:46:10",
    OriginTime: "2026/12/16 22:46:00",
    Hypocenter: "千葉県北西部",
    Latitude: 35.6,
    Longitude: 140.1,
    Magnitude: 5.9,
    Depth: 80,
    MaxIntensity: "5強",
    isWarn: true,
    WarnArea: [
      { Chiiki: "東京都２３区", Shindo1: "5強", Shindo2: "5弱", Type: "警報" },
      { Chiiki: "神奈川県東部", Shindo1: "4", Shindo2: "3", Type: "予報" },
      { Chiiki: "千葉県北西部", Shindo1: "5弱", Shindo2: "不明", Type: "警報" },
    ],
  });
  assert.ok(ev);
  const tokyo = ev.areas?.find((a) => a.name === "東京都２３区");
  assert.equal(tokyo?.scaleFrom, 45); // 5弱 (lower)
  assert.equal(tokyo?.scaleTo, 50); // 5強 (upper, displayed)
  const kanagawa = ev.areas?.find((a) => a.name === "神奈川県東部");
  assert.equal(kanagawa?.scaleFrom, 30);
  assert.equal(kanagawa?.scaleTo, 40);
  const chiba = ev.areas?.find((a) => a.name === "千葉県北西部");
  assert.equal(chiba?.scaleFrom, 45);
  assert.equal(chiba?.scaleTo, 45);
  assert.equal(eewMaxScale(ev), 50);
});
