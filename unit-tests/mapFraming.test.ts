import { test } from "node:test";
import assert from "node:assert/strict";
import { japanFraming, JAPAN_BOUNDS } from "../src/utils/mapFraming";

function mercatorY(latDeg: number): number {
  const r = (latDeg * Math.PI) / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
}

function assertJapanVisible(
  width: number,
  height: number,
  capZoom: number,
  defaultLat: number,
  coarsePointer = false,
) {
  const f = japanFraming(width, height, capZoom, defaultLat, { coarsePointer });
  const scale = 256 * Math.pow(2, f.zoom);
  const northY = height / 2 + (mercatorY(JAPAN_BOUNDS.north) - mercatorY(f.centerLat)) * scale;
  const southY = height / 2 + (mercatorY(JAPAN_BOUNDS.south) - mercatorY(f.centerLat)) * scale;
  const westX = width / 2 + ((JAPAN_BOUNDS.west - f.centerLon) / 360) * scale;
  const eastX = width / 2 + ((JAPAN_BOUNDS.east - f.centerLon) / 360) * scale;
  assert.ok(northY >= 0, `north (Hokkaido) cut: ${northY} (${width}x${height})`);
  assert.ok(
    southY <= height - f.bottomReserve,
    `south (Okinawa) behind dock: ${southY} > ${height - f.bottomReserve} (${width}x${height})`,
  );
  assert.ok(westX >= 0, `west cut: ${westX} (${width}x${height})`);
  assert.ok(eastX <= width, `east cut: ${eastX} (${width}x${height})`);
  return f;
}

test("PC 1920x1080 では従来のズーム上限を保ち北海道〜沖縄が収まる", () => {
  const f = assertJapanVisible(1920, 1080, 5.4, 36.2);
  assert.equal(f.zoom, 5.4);
});

test("代表画面サイズすべてで北海道北部〜沖縄がドック上に収まる", () => {
  assertJapanVisible(1920, 1080, 5.4, 36.2); // PC
  assertJapanVisible(1366, 768, 5.4, 36.2); // ノートPC
  assertJapanVisible(1180, 820, 5.4, 36.2, true); // iPad横
  assertJapanVisible(1024, 768, 5.4, 36.2, true); // iPad横（旧）
  assertJapanVisible(1366, 1024, 5.4, 36.2, true); // 大型iPad横
  assertJapanVisible(820, 1180, 5.4, 36.2, true); // iPad縦
  assertJapanVisible(390, 844, 5.4, 36.2, true); // iPhone縦
  assertJapanVisible(844, 390, 5.4, 36.2, true); // iPhone横
});

test("低い画面（iPad横・ブラウザUIあり）でも北海道北部が切れない", () => {
  const f = assertJapanVisible(1180, 700, 5.4, 36.2, true);
  assert.equal(f.fitted, true);
  assert.ok(f.zoom <= 5.4);
});

test("スマホ縦・横でも日本全体が収まる", () => {
  const phone = assertJapanVisible(390, 844, 5.4, 36.2, true);
  assert.equal(phone.fitted, true);
  assert.ok(phone.zoom < 5, `phone zoom should go below old min 5: ${phone.zoom}`);
  const landscape = assertJapanVisible(844, 390, 5.4, 36.2, true);
  assert.equal(landscape.fitted, true);
});

test("全国表示（cap 5.1）でも各画面で切れない", () => {
  assertJapanVisible(1920, 1080, 5.1, 36.5);
  assertJapanVisible(1180, 820, 5.1, 36.5, true);
  assertJapanVisible(820, 1180, 5.1, 36.5, true);
  assertJapanVisible(390, 844, 5.1, 36.5, true);
  assertJapanVisible(844, 390, 5.1, 36.5, true);
});

test("異常なサイズでは従来表示にフォールバックする", () => {
  const f = japanFraming(0, 0, 5.4, 36.2);
  assert.equal(f.zoom, 5.4);
  assert.equal(f.centerLat, 36.2);
});
