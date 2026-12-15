import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { feature } from "topojson-client";
import type { Topology } from "topojson-specification";

import { resolveJmaAreaByCode, resolveJmaAreaCode } from "../src/data/jmaAreas.ts";
import {
  aggregateRegionIntensities,
  buildStationRegistry,
  findAreaFeatureAt,
  resolvePointLocationMeta,
} from "../src/utils/quakeUtils.ts";

function loadJmaFeatures(): GeoJSON.Feature[] {
  const candidates = [
    path.resolve(process.cwd(), "public/assets/aistudio/jma_areas.topojson"),
    path.resolve(process.cwd(), "public/jma_areas.topojson"),
  ];
  const topoPath = candidates.find((p) => fs.existsSync(p)) || candidates[0];
  const raw = JSON.parse(fs.readFileSync(topoPath, "utf-8")) as Topology;
  const objKey = Object.keys(raw.objects)[0];
  const fc = feature(raw, raw.objects[objKey]) as GeoJSON.FeatureCollection;
  return fc.features || [];
}

test("JMA TopoJSON loads 194 area features and resolves key 3-digit properties.code values", () => {
  const features = loadJmaFeatures();
  assert.equal(features.length, 194);

  const fChiyoda = findAreaFeatureAt(139.76, 35.69, features);
  assert.equal(fChiyoda?.code, "350");

  const fHachioji = findAreaFeatureAt(139.32, 35.66, features);
  assert.equal(fHachioji?.code, "351");

  const fYokohama = findAreaFeatureAt(139.64, 35.44, features);
  assert.equal(fYokohama?.code, "360");

  const fKumamoto = findAreaFeatureAt(130.71, 32.8, features);
  assert.equal(fKumamoto?.code, "741");

  const fFukuoka = findAreaFeatureAt(130.42, 33.59, features);
  assert.equal(fFukuoka?.code, "710");

  const fSendai = findAreaFeatureAt(140.87, 38.27, features);
  assert.equal(fSendai?.code, "222");
});

test("resolveJmaAreaCode maps names, prefixes, and explicit 3-digit codes accurately", () => {
  assert.equal(resolveJmaAreaCode("東京都２３区"), "350");
  assert.equal(resolveJmaAreaCode("東京都多摩東部"), "351");
  assert.equal(resolveJmaAreaCode("神奈川県東部"), "360");
  assert.equal(resolveJmaAreaCode("熊本県天草・芦北"), "743");
  assert.equal(resolveJmaAreaCode("石狩地方中部"), "101");
  assert.equal(resolveJmaAreaCode("石狩地方南部"), "102");
  assert.equal(resolveJmaAreaCode("北海道石狩南部", "北海道"), "102");
  assert.equal(resolveJmaAreaByCode("350")?.name, "東京都２３区");
});

test("resolvePointLocationMeta & aggregateRegionIntensities group strictly by 3-digit properties.code", () => {
  const features = loadJmaFeatures();
  const registry = buildStationRegistry({});

  const meta1 = resolvePointLocationMeta(
    { pref: "東京都", addr: "千代田区大手町", scale: 30, isArea: false },
    registry,
    features,
    { lat: 35.69, lng: 139.76, precision: "exact" }
  );
  const meta2 = resolvePointLocationMeta(
    { pref: "東京都", addr: "八王子市大横町", scale: 50, isArea: false },
    registry,
    features,
    { lat: 35.66, lng: 139.32, precision: "exact" }
  );
  const meta3 = resolvePointLocationMeta(
    { pref: "神奈川県", addr: "横浜市中区", scale: 45, isArea: false },
    registry,
    features,
    { lat: 35.44, lng: 139.64, precision: "exact" }
  );

  assert.equal(meta1.areaCode, "350");
  assert.equal(meta2.areaCode, "351");
  assert.equal(meta3.areaCode, "360");

  const summaries = aggregateRegionIntensities(
    [
      {
        pref: meta1.pref || undefined,
        city: meta1.city || undefined,
        areaCode: meta1.areaCode || undefined,
        areaName: meta1.areaName || undefined,
        addr: "千代田区大手町",
        scale: 30,
        lat: 35.69,
        lng: 139.76,
      },
      {
        pref: meta2.pref || undefined,
        city: meta2.city || undefined,
        areaCode: meta2.areaCode || undefined,
        areaName: meta2.areaName || undefined,
        addr: "八王子市大横町",
        scale: 50,
        lat: 35.66,
        lng: 139.32,
      },
      {
        pref: meta3.pref || undefined,
        city: meta3.city || undefined,
        areaCode: meta3.areaCode || undefined,
        areaName: meta3.areaName || undefined,
        addr: "横浜市中区",
        scale: 45,
        lat: 35.44,
        lng: 139.64,
      },
      { pref: "千葉県", addr: "不明観測点", scale: 0, lat: 35.6, lng: 140.1 },
    ],
    "observed"
  );

  assert.equal(summaries.size, 3);
  assert.equal(summaries.get("350")?.maxScale, 30);
  assert.equal(summaries.get("350")?.level, "area");
  assert.equal(summaries.get("351")?.maxScale, 50);
  assert.equal(summaries.get("360")?.maxScale, 45);
});
