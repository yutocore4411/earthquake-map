import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { feature } from "topojson-client";
import type { Topology } from "topojson-specification";
import { JMA_AREA_CENTROIDS, JMA_SUBDIVISION_AREAS, resolveJmaAreaCode, validateJmaAreaCodeName } from "../src/data/jmaAreas.ts";
import { buildStationRegistry, normalizeWolfxEEW, resolvePointPosition, scaleGlyphHtml, scaleName, scaleValue, subdivisionAreaIdentityKey } from "../src/utils/quakeUtils.ts";
import { normalizeP2pEvent } from "../src/utils/eventManager.ts";
import { parseDmdataJsonBody, parseDmdataXmlBody } from "../src/utils/dmdataParser.ts";

test("188 areas unique, centroids match, Tokachi fixed", () => {
  assert.equal(JMA_SUBDIVISION_AREAS.length, 188);
  assert.equal(new Set(JMA_SUBDIVISION_AREAS.map(([c]) => c)).size, 188);
  assert.equal(new Set(JMA_SUBDIVISION_AREAS.map(([, n]) => n)).size, 188);
  assert.deepEqual(Object.keys(JMA_AREA_CENTROIDS).sort(), JMA_SUBDIVISION_AREAS.map(([c]) => c).sort());
  assert.equal(resolveJmaAreaCode("十勝地方北部"), "155");
  assert.equal(resolveJmaAreaCode("十勝地方中部"), "156");
  assert.equal(resolveJmaAreaCode("十勝地方南部"), "157");
  for (const [code, name, pref] of JMA_SUBDIVISION_AREAS) assert.equal(resolveJmaAreaCode(name, pref), code);
});

test("code/name mismatch resolves to named area, strict name resolution", () => {
  assert.equal(validateJmaAreaCodeName("155", "十勝地方中部", "北海道"), "156");
  assert.equal(resolveJmaAreaCode("十勝", "北海道"), null);
  assert.equal(subdivisionAreaIdentityKey({ code: "155", name: "十勝地方中部", pref: "北海道" }), "AREA:156");
  const ev = normalizeWolfxEEW({ EventID: "1", Title: "緊急地震速報（警報）", Hypocenter: "十勝地方中部", Latitude: 42.9, Longitude: 143.2, Magnitude: 6, Depth: 50, MaxIntensity: "5強", isWarn: true, WarnArea: [{ Chiiki: "十勝地方中部", Code: "155", Shindo1: "5強", Shindo2: "5弱" }] });
  assert.equal(ev?.areas?.[0]?.areaCode, "156");
  assert.equal(ev?.areas?.[0]?.scaleFrom, 45);
  assert.equal(ev?.areas?.[0]?.scaleTo, 50);
});

test("P2P ScalePrompt area granularity and DetailScale station granularity", () => {
  const prompt = normalizeP2pEvent({ code: 551, issue: { type: "ScalePrompt", time: "2026/12/17 00:00:00" }, earthquake: { maxScale: 50, hypocenter: {} }, points: [{ pref: "北海道", addr: "十勝地方中部", scale: 50, isArea: false, stationCode: "999" }] });
  assert.equal(prompt.points?.[0]?.isArea, true);
  assert.equal(prompt.points?.[0]?.areaCode, "156");
  assert.equal(prompt.points?.[0]?.stationCode, undefined);
  const detail = normalizeP2pEvent({ code: 551, issue: { type: "DetailScale", time: "2026/12/17 00:00:00" }, earthquake: { maxScale: 50, hypocenter: {} }, points: [{ pref: "北海道", addr: "帯広市東4条", scale: 50, isArea: true, cityCode: "01207" }] });
  assert.equal(detail.points?.[0]?.isArea, false);
  assert.equal(detail.points?.[0]?.cityCode, "01207");
  assert.equal(detail.points?.[0]?.pointKind, "city");
});

test("icon scale mapping identical for EEW, prompt, detail", () => {
  const cases: Array<[string, number, string]> = [["1",10,"震度1"],["2",20,"震度2"],["3",30,"震度3"],["4",40,"震度4"],["5弱",45,"震度5弱"],["5強",50,"震度5強"],["6弱",55,"震度6弱"],["6強",60,"震度6強"],["7",70,"震度7"]];
  for (const [label, code, name] of cases) {
    assert.equal(scaleValue(label), code);
    assert.equal(scaleName(code), name);
    assert.match(scaleGlyphHtml(code), new RegExp(label[0]));
  }
  assert.match(scaleGlyphHtml(45), /sg-under/);
  assert.match(scaleGlyphHtml(50), /sg-over/);
  assert.match(scaleGlyphHtml(55), /sg-under/);
  assert.match(scaleGlyphHtml(60), /sg-over/);
});

test("station registry ambiguous name unresolved without pref", () => {
  const reg = buildStationRegistry({ stations: [
    { code: "1", name: "中央", pref: "北海道", city: "帯広市", areaCode: "156", areaName: "十勝地方中部", lat: 42.9, lon: 143.2 },
    { code: "2", name: "中央", pref: "東京都", city: "千代田区", areaCode: "350", areaName: "東京都２３区", lat: 35.69, lon: 139.76 },
  ] as any });
  assert.equal(reg.byName.has("中央"), false);
  const pos = resolvePointPosition({ pref: "北海道", addr: "中央", scale: 40, isArea: false }, 0, reg, [], new Map(), new Map(), new Map());
  assert.equal(pos?.lat, 42.9);
});

test("coordinate outside declared area polygon falls back to area centroid", () => {
  const topoPath = path.resolve(process.cwd(), "public/assets/aistudio/jma_areas.topojson");
  const raw = JSON.parse(fs.readFileSync(topoPath, "utf-8")) as Topology;
  const fc = feature(raw, raw.objects[Object.keys(raw.objects)[0]]) as GeoJSON.FeatureCollection;
  const reg = buildStationRegistry({});
  const pos = resolvePointPosition({ pref: "北海道", addr: "十勝地方中部", area: "十勝地方中部", areaCode: "156", latitude: 35.69, longitude: 139.76, isArea: true }, 0, reg, fc.features, new Map(), new Map(), new Map());
  assert.equal(pos?.precision, "area");
  assert.ok(pos && pos.lat > 42 && pos.lat < 43.5);
});

test("DMData city code not station code; VXSE44 EEW recognized", () => {
  const city = parseDmdataJsonBody({ classification: "telegram.earthquake", head: { type: "VXSE53" } } as any, { title: "震源・震度情報", intensity: { maxInt: "5+", cities: [{ name: "帯広市", code: "01207", maxInt: "5+", prefecture: { name: "北海道" } }] } } as any);
  assert.equal(city?.event.points?.[0]?.cityCode, "01207");
  assert.equal(city?.event.points?.[0]?.stationCode, undefined);
  const eew = parseDmdataXmlBody({ head: { type: "VXSE44" } } as any, "<Report><Head><Title>緊急地震速報（予報）</Title><EventID>1</EventID></Head><Body><Earthquake><OriginTime>2026-12-17T00:00:00+09:00</OriginTime><Hypocenter><Area><Name>十勝地方中部</Name><Code>156</Code><Coordinate>+42.9+143.2-50000/</Coordinate></Area></Hypocenter><Magnitude>6.0</Magnitude></Earthquake><Forecast><ForecastInt><From>5-</From><To>5+</To></ForecastInt><Pref><Area><Name>十勝地方中部</Name><Code>156</Code><ForecastInt><From>5-</From><To>5+</To></ForecastInt></Area></Pref></Forecast></Body></Report>");
  assert.equal(eew?.kind, "eew");
});

import { JMA_MUNICIPALITIES, jmaMunicipalitiesInArea, resolveJmaAreaCodeForMunicipality, resolveJmaMunicipalityByCode } from "../src/data/jmaMunicipalities.ts";

test("official municipality to subdivision mapping coverage", () => {
  assert.equal(JMA_MUNICIPALITIES.length, 1894);
  assert.equal(new Set(JMA_MUNICIPALITIES.map(([c]) => c)).size, 1894);
  assert.equal(new Set(JMA_MUNICIPALITIES.map(([, , a]) => a)).size, 188);
  const areaCodes = new Set(JMA_SUBDIVISION_AREAS.map(([c]) => c));
  for (const [cityCode, name, areaCode] of JMA_MUNICIPALITIES) {
    assert.match(cityCode, /^\d{7}$/);
    assert.ok(name.length > 0);
    assert.ok(areaCodes.has(areaCode), `${cityCode} ${name} -> ${areaCode}`);
    assert.equal(resolveJmaMunicipalityByCode(cityCode)?.areaCode, areaCode);
    assert.equal(resolveJmaAreaCodeForMunicipality(name), areaCode);
  }
  // Every subdivision area has at least one municipality, and reverse lookup partitions all cities.
  let total = 0;
  for (const [areaCode] of JMA_SUBDIVISION_AREAS) {
    const cities = jmaMunicipalitiesInArea(areaCode);
    assert.ok(cities.length > 0, areaCode);
    total += cities.length;
  }
  assert.equal(total, 1894);
});

test("Tokachi municipalities map to official subdivisions", () => {
  assert.deepEqual(jmaMunicipalitiesInArea("156").map((c) => c.name),
    ["帯広市", "音更町", "士幌町", "十勝清水町", "芽室町", "幕別町", "十勝池田町", "豊頃町", "本別町", "浦幌町"]);
  assert.equal(resolveJmaAreaCodeForMunicipality("0120700"), "156"); // 帯広市, JMA 7-digit
  assert.equal(resolveJmaAreaCodeForMunicipality("01207"), "156");   // 帯広市, JIS 5-digit
  assert.equal(resolveJmaAreaCodeForMunicipality("帯広市"), "156");
  assert.equal(resolveJmaAreaCodeForMunicipality("上士幌町"), "155");
  assert.equal(resolveJmaAreaCodeForMunicipality("広尾町"), "157");
  const detail = normalizeP2pEvent({ code: 551, issue: { type: "DetailScale", time: "2026/12/17 00:00:00" }, earthquake: { maxScale: 50, hypocenter: {} }, points: [{ pref: "北海道", addr: "帯広市東4条", city: "帯広市", cityCode: "01207", scale: 50 }] });
  assert.equal(detail.points?.[0]?.areaCode, "156");
});
