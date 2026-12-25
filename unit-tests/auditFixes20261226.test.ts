import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  n,
  normalizeWolfxEEW,
  parseBooleanLike,
  resolveRangeUpperScale,
  scaleValue,
} from "../src/utils/quakeUtils.ts";
import { bottomReserveFor, japanFraming } from "../src/utils/mapFraming.ts";

test("数値パースは異常値を欠測として扱う", () => {
  assert.equal(n(""), null);
  assert.equal(n([] as any), null);
  assert.equal(n({} as any), null);
  assert.equal(n("35abc"), null);
  assert.equal(n("35.5"), 35.5);
  assert.equal(n("35S"), -35);
  assert.equal(n("139W"), -139);
  assert.equal(n("139E"), 139);
});

test("scaleValueは範囲外・非整数を弾く", () => {
  assert.equal(scaleValue(99), null);
  assert.equal(scaleValue(71), null);
  assert.equal(scaleValue(47), null);
  assert.equal(scaleValue(45.5), null);
  assert.equal(scaleValue(46), 46);
  assert.equal(scaleValue("5弱"), 45);
  assert.equal(resolveRangeUpperScale(40, 99), 40);
  assert.equal(resolveRangeUpperScale(40, "over"), 40);
  assert.equal(resolveRangeUpperScale(50, 40), 50);
});

test("Wolfx真偽判定は文字列falseを真にしない", () => {
  assert.equal(parseBooleanLike("false"), false);
  assert.equal(parseBooleanLike("true"), true);
  const ev = normalizeWolfxEEW({
    EventID: "test-1",
    Title: "緊急地震速報（予報）",
    isWarn: "false",
    isFinal: "false",
    isCancel: "false",
    isAssumption: "false",
    MaxIntensity: "3",
    Latitude: 35,
    Longitude: 139,
    Magnitude: 4.5,
    Depth: 10,
    Hypocenter: "テスト震源",
    AnnouncedTime: "2026/01/01 00:00:00",
    OriginTime: "2026/01/01 00:00:00",
    Serial: 1,
    WarnArea: [],
  } as any);
  assert.ok(ev);
  assert.equal(ev!.isWarn, false);
  assert.equal(ev!.isFinal, false);
  assert.equal(ev!.cancelled, false);
});

test("横向きスマホのドック確保量は低画面CSS実寸以上", () => {
  // index.css 低画面レイアウト: 履歴58 + gap6 + ボタン約30 + 下余白4 = 約98px
  const dockTopFromBottom = 58 + 6 + 30 + 4;
  assert.ok(bottomReserveFor(844, 390, true) >= dockTopFromBottom);
  const f = japanFraming(844, 390, 5.4, 36.2, { coarsePointer: true });
  assert.ok(f.bottomReserve >= dockTopFromBottom);
});

test("周辺国Natural Earthデータが配布物に含まれる", () => {
  const path = new URL(
    "../public/assets/aistudio/ne_10m_admin_0_countries_jpn.json",
    import.meta.url,
  );
  assert.ok(existsSync(path));
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(data && typeof data === "object");
});
