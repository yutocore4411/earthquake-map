import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

import { parseDmdataJsonBody, parseDmdataXmlBody } from "../src/utils/dmdataParser.ts";
import { createGitAutoUpdater } from "../src/utils/gitAutoUpdater.ts";
import { normalizeWolfxEEW } from "../src/utils/quakeUtils.ts";
import { SoundController } from "../src/utils/soundManager.ts";

test("DMDATA XML ForecastInt <To>over</To> resolves lower bound & self-closing <LastInfo/> sets isFinal", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <Report>
    <Control><Title>緊急地震速報（警報）</Title><Status>通常</Status></Control>
    <Head><Title>緊急地震速報（警報）</Title><ReportDateTime>2026-12-10T12:00:15+09:00</ReportDateTime><EventID>20261210120000</EventID><Serial>4</Serial><InfoType>発表</InfoType></Head>
    <Body>
      <Earthquake>
        <OriginTime>2026-12-10T12:00:00+09:00</OriginTime>
        <Hypocenter><Area><Name>石川県能登地方</Name><Code>390</Code><Coordinate>+37.5+137.3-10000/</Coordinate><Accuracy><Epicenter rank="4" rank2="4">IPF法(5点)</Epicenter></Accuracy></Area></Hypocenter>
        <Magnitude>6.5</Magnitude>
      </Earthquake>
      <LastInfo />
      <Intensity>
        <Forecast>
          <ForecastInt><From>5-</From><To>over</To></ForecastInt>
          <Pref><Area><Name>石川県能登</Name><Code>390</Code><ForecastInt><From>5-</From><To>over</To></ForecastInt></Area></Pref>
        </Forecast>
      </Intensity>
    </Body>
  </Report>`;

  const parsed = parseDmdataXmlBody(
    { type: "data", head: { type: "VXSE45", test: false }, classification: "eew.forecast" },
    xml
  );
  assert.ok(parsed && parsed.kind === "eew");
  assert.equal(parsed.event.isFinal, true);
  assert.equal(parsed.event.isOnePoint, false);
  assert.equal(parsed.event.isWarn, true);
  assert.equal(parsed.event.earthquake?.maxScale, 45);
  assert.equal(parsed.event.areas?.[0]?.scaleFrom, 45);
  assert.equal(parsed.event.areas?.[0]?.scaleTo, 45);
});

test("Equatorial coordinates (lat=0, lon=127) are preserved while (0, 0) null-island is rejected", () => {
  const wolfxEq = normalizeWolfxEEW({
    EventID: "20261210130000",
    Serial: 1,
    OriginTime: "2026/12/10 13:00:00",
    AnnouncedTime: "   ",
    Hypocenter: "インドネシア付近",
    Latitude: 0,
    Longitude: 127.4,
    Depth: 20,
    Magnitude: 6.2,
    MaxIntensity: "3",
  });
  assert.ok(wolfxEq);
  assert.equal(wolfxEq.earthquake?.hypocenter?.latitude, 0);
  assert.equal(wolfxEq.earthquake?.hypocenter?.longitude, 127.4);
  assert.ok(wolfxEq.time.trim().length > 0);

  const dmEq = parseDmdataJsonBody(
    { type: "data", classification: "telegram.earthquake", head: { type: "VXSE53", test: false } },
    {
      schema: { type: "earthquake-information" },
      eventId: "20261210130001",
      earthquake: {
        originTime: "2026-12-10T13:00:00+09:00",
        hypocenter: {
          name: "モルッカ海",
          coordinate: { latitude: { value: "0.0" }, longitude: { value: "127.4" }, depth: { value: "20" } },
        },
        magnitude: { value: "6.4" },
      },
    }
  );
  assert.ok(dmEq);
  assert.equal(dmEq.event.earthquake?.hypocenter?.latitude, 0);
  assert.equal(dmEq.event.earthquake?.hypocenter?.longitude, 127.4);

  const dmNullIsland = parseDmdataJsonBody(
    { type: "data", classification: "telegram.earthquake", head: { type: "VXSE53", test: false } },
    {
      schema: { type: "earthquake-information" },
      eventId: "20261210130002",
      earthquake: {
        originTime: "2026-12-10T13:00:00+09:00",
        hypocenter: {
          name: "不明",
          coordinate: { latitude: { value: "0" }, longitude: { value: "0" }, depth: { value: "10" } },
        },
      },
    }
  );
  assert.ok(dmNullIsland);
  assert.equal(dmNullIsland.event.earthquake?.hypocenter?.latitude, null);
  assert.equal(dmNullIsland.event.earthquake?.hypocenter?.longitude, null);
});

test("gitAutoUpdater skips npm install & backend restart when only package.json Version changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kisho-pkg-bump-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "test-app", Version: "2.0.2.17" }, null, 2) + "\n",
    "utf8"
  );
  let installCount = 0;
  let exitCount = 0;
  try {
    const updater = createGitAutoUpdater({
      rootDir: dir,
      exitHandler: () => {
        exitCount += 1;
      },
      runCommand: async (file, args) => {
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "" };
        }
        if (file === "git" && args[0] === "remote") {
          return { stdout: "https://github.com/example/repo.git\n", stderr: "" };
        }
        if (file === "git" && args[0] === "fetch") return { stdout: "", stderr: "" };
        if (file === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
          return { stdout: `${"1".repeat(40)}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "origin/main") {
          return { stdout: `${"2".repeat(40)}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "diff" && args[1] === "--name-only") {
          return { stdout: "src/App.tsx\npackage.json\n", stderr: "" };
        }
        if (file === "git" && args[0] === "diff" && args[1] === "-U0") {
          return { stdout: '-  "Version": "2.0.2.17",\n+  "Version": "2.0.2.18",\n', stderr: "" };
        }
        if (file === "git" && args[0] === "reset") return { stdout: "", stderr: "" };
        if (args.includes("install")) {
          installCount += 1;
          return { stdout: "", stderr: "" };
        }
        if (args.includes("build")) return { stdout: "", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    const res = await updater.checkForUpdates("manual");
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(installCount, 0);
    assert.equal(exitCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SoundController blocks lower-priority audio while higher-priority audio is starting & recovers closed AudioContext", () => {
  const g = globalThis as unknown as { AudioContext?: unknown; Audio?: unknown };
  const origCtx = g.AudioContext;
  const origAudio = g.Audio;

  let ctxCreates = 0;
  class FakeGain {
    gain = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
    connect() {}
    disconnect() {}
  }
  class FakeOsc {
    type = "sine";
    frequency = { setValueAtTime() {} };
    onended: (() => void) | null = null;
    connect() {}
    disconnect() {}
    start() {}
    stop() {}
  }
  class FakeCtx {
    state: "running" | "closed" = "running";
    currentTime = 0;
    destination = {};
    constructor() {
      ctxCreates += 1;
    }
    createOscillator() {
      return new FakeOsc();
    }
    createGain() {
      return new FakeGain();
    }
    async close() {
      this.state = "closed";
    }
  }
  const audios: FakeAudio[] = [];
  class FakeAudio {
    src: string;
    volume = 1;
    paused = true; // still buffering before play() resolves
    ended = false;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    constructor(url: string) {
      this.src = url;
      audios.push(this);
    }
    play() {
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
    removeAttribute(attr: string) {
      if (attr === "src") this.src = "";
    }
  }

  g.AudioContext = FakeCtx;
  g.Audio = FakeAudio;

  const ctrl = new SoundController();
  try {
    ctrl.play(
      "eewWarn",
      { enabled: true, volume: 0.8, fallbackBeep: false },
      { eewWarn: { name: "warn.mp3", url: "blob:warn" }, eewUpdate: { name: "upd.mp3", url: "blob:upd" } }
    );
    assert.equal(audios.length, 1);

    // Lower-priority eewUpdate arriving while eewWarn is buffering (paused=true, ended=false) must NOT interrupt eewWarn
    ctrl.play(
      "eewUpdate",
      { enabled: true, volume: 0.8, fallbackBeep: false },
      { eewWarn: { name: "warn.mp3", url: "blob:warn" }, eewUpdate: { name: "upd.mp3", url: "blob:upd" } }
    );
    assert.equal(audios.length, 1);

    ctrl.dispose();
    // Playing synth fallback after dispose() creates a fresh AudioContext cleanly
    ctrl.play("eewForecast", { enabled: true, volume: 0.8, fallbackBeep: true }, {});
    assert.equal(ctxCreates, 1);
  } finally {
    ctrl.dispose();
    g.AudioContext = origCtx;
    g.Audio = origAudio;
  }
});
