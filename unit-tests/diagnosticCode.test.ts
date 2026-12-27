import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDiagnosticCode } from "../src/utils/diagnosticCode";

test("診断コードは版と表示状態だけを含み、地点・端末情報を含めない", () => {
  const code = buildDiagnosticCode({
    appVersion: "2.0.2.48",
    geoSourceKind: "topojson",
    displayMode: "icons",
    uiTheme: "blue",
    online: false,
    now: new Date("2026-12-27T08:22:00.000Z"),
  });
  assert.match(code, /版: 2\.0\.2\.48/);
  assert.match(code, /作成時刻: 2026-12-27 17:22 JST/);
  assert.match(code, /通信: オフライン/);
  assert.match(code, /含まないもの: 登録地点・現在地・住所・端末識別子/);
  assert.doesNotMatch(code, /緯度|経度|userAgent|device/i);
});

test("診断コードは想定外の文字列をそのまま埋め込まない", () => {
  const code = buildDiagnosticCode({
    appVersion: "2.0 <script>",
    geoSourceKind: "x y",
    now: new Date("2026-12-27T00:00:00.000Z"),
  });
  assert.doesNotMatch(code, /<script>/);
  assert.match(code, /通信: 不明/);
});
