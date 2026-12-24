import { test } from "node:test";
import assert from "node:assert/strict";
import { japanFraming, JAPAN_BOUNDS } from "../src/utils/mapFraming";

function mercatorY(latDeg: number): number {
  const r = (latDeg * Math.PI) / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
}

function assertJapanVisible(width: number, height: number, capZoom: number, defaultLat: number) {
  const f = japanFraming(width, height, capZoom, defaultLat);
  const scale = 256 * Math.pow(2, f.zoom);
  const northY = height / 2 + (mercatorY(JAPAN_BOUNDS.north) - mercatorY(f.centerLat)) * scale;
  const southY = height / 2 + (mercatorY(JAPAN_BOUNDS.south) - mercatorY(f.centerLat)) * scale;
  const westX = width / 2 + ((JAPAN_BOUNDS.west - f.centerLon) / 360) * scale;
  const eastX = width / 2 + ((JAPAN_BOUNDS.east - f.centerLon) / 360) * scale;
  assert.ok(northY >= 0, `north cut: ${northY} (${width}x${height})`);
  assert.ok(southY <= height, `south cut: ${southY} (${width}x${height})`);
  assert.ok(westX >= 0, `west cut: ${westX} (${width}x${height})`);
  assert.ok(eastX <= width, `east cut: ${eastX} (${width}x${height})`);
  return f;
}

test("大きい画面では従来の中心・ズームを変えない", () => {
  const f = japanFraming(1920, 1080, 5.4, 36.2);
  assert.equal(f.fitted, false);
  assert.equal(f.zoom, 5.4);
  assert.equal(f.centerLat, 36.2);
  assert.equal(f.centerLon, 137.5);
});

test("低い画面（iPad横・ブラウザUIあり）でも北海道北部が切れない", () => {
  const f = assertJapanVisible(1180, 700, 5.4, 36.2);
  assert.equal(f.fitted, true);
  assert.ok(f.zoom <= 5.4);
});

test("大型iPad・縦向き・スマホでも日本全体が収まる", () => {
  assertJapanVisible(1376, 1032, 5.4, 36.2);
  assertJapanVisible(820, 1180, 5.4, 36.2);
  assertJapanVisible(768, 1024, 5.4, 36.2);
  const phone = assertJapanVisible(390, 844, 5.4, 36.2);
  assert.equal(phone.fitted, true);
  assert.ok(phone.zoom < 5, `phone zoom should go below old min 5: ${phone.zoom}`);
});

test("全国表示（cap 5.1）でも小さい画面で切れない", () => {
  assertJapanVisible(1024, 640, 5.1, 36.5);
  assertJapanVisible(390, 700, 5.1, 36.5);
});

test("異常なサイズでは従来表示にフォールバックする", () => {
  const f = japanFraming(0, 0, 5.4, 36.2);
  assert.equal(f.zoom, 5.4);
  assert.equal(f.centerLat, 36.2);
});
