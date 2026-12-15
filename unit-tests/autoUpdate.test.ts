import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

import {
  GIT_AUTO_UPDATE_INTERVAL_MS,
  compareAppVersions,
  createGitAutoUpdater,
  type AppUpdateReadyPayload,
} from "../src/utils/gitAutoUpdater.ts";
import {
  resolveDisplayedAppVersion,
  shouldDeferAutoReload,
  shouldQueueAppUpdate,
} from "../src/utils/autoReloadGuard.ts";

function makeTempAppDir(initialVersion = "2.0.2.10"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kisho-autoupdate-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "test-app", Version: initialVersion }, null, 2) + "\n",
    "utf8"
  );
  return dir;
}

test("gitAutoUpdater skips quietly outside a git repo or when offline", async () => {
  const dir = makeTempAppDir("2.0.2.10");
  try {
    // 1. Not a git repo
    const nonGitUpdater = createGitAutoUpdater({
      rootDir: dir,
      runCommand: async (_file, args) => {
        if (args[0] === "rev-parse") throw new Error("not a git repository");
        return { stdout: "", stderr: "" };
      },
    });
    const r1 = await nonGitUpdater.checkForUpdates("startup");
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, false);
    assert.equal(r1.status, "skipped");
    assert.equal(r1.reason, "not_git_repo");

    // 2. Offline / git fetch origin fails
    const offlineUpdater = createGitAutoUpdater({
      rootDir: dir,
      runCommand: async (_file, args) => {
        if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "" };
        }
        if (args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "https://github.com/example/repo.git\n", stderr: "" };
        }
        if (args[0] === "fetch") {
          throw new Error("Could not resolve host: github.com");
        }
        return { stdout: "", stderr: "" };
      },
    });
    const r2 = await offlineUpdater.checkForUpdates("interval");
    assert.equal(r2.ok, true);
    assert.equal(r2.updated, false);
    assert.equal(r2.status, "skipped");
    assert.equal(r2.reason, "fetch_failed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gitAutoUpdater skips reset/build when HEAD matches origin/main", async () => {
  const dir = makeTempAppDir("2.0.2.10");
  const hash = "a".repeat(40);
  const commands: string[] = [];
  let notified = false;
  try {
    const updater = createGitAutoUpdater({
      rootDir: dir,
      onUpdateReady: () => {
        notified = true;
      },
      runCommand: async (file, args) => {
        commands.push(`${file} ${args.join(" ")}`);
        if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "" };
        }
        if (args[0] === "remote") {
          return { stdout: "https://github.com/example/repo.git\n", stderr: "" };
        }
        if (args[0] === "fetch") {
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "rev-parse" && (args[1] === "HEAD" || args[1] === "origin/main")) {
          return { stdout: `${hash}\n`, stderr: "" };
        }
        throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
      },
    });

    const res = await updater.checkForUpdates("interval");
    assert.equal(res.ok, true);
    assert.equal(res.updated, false);
    assert.equal(res.status, "up_to_date");
    assert.equal(notified, false);
    assert.equal(commands.some((c) => c.includes("reset")), false);
    assert.equal(commands.some((c) => c.includes("build")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gitAutoUpdater resets, builds, bumps version, notifies once, and coalesces concurrent calls", async () => {
  const dir = makeTempAppDir("2.0.2.10");
  const localHash = "1".repeat(40);
  const remoteHash = "2".repeat(40);
  const commands: string[] = [];
  const emitted: AppUpdateReadyPayload[] = [];
  let buildCount = 0;

  try {
    const updater = createGitAutoUpdater({
      rootDir: dir,
      minManualCooldownMs: 0,
      onUpdateReady: (payload) => {
        emitted.push(payload);
      },
      runCommand: async (file, args) => {
        commands.push(`${file} ${args.join(" ")}`);
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "" };
        }
        if (file === "git" && args[0] === "remote") {
          return { stdout: "https://github.com/example/repo.git\n", stderr: "" };
        }
        if (file === "git" && args[0] === "fetch") {
          await new Promise((r) => setTimeout(r, 15));
          return { stdout: "", stderr: "" };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
          return { stdout: `${localHash}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "origin/main") {
          return { stdout: `${remoteHash}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "reset") {
          assert.deepEqual(args, ["reset", "--hard", "origin/main"]);
          return { stdout: "HEAD is now at 2222222\n", stderr: "" };
        }
        if (args.includes("build")) {
          buildCount += 1;
          const pkgPath = path.join(dir, "package.json");
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { Version: string };
          const parts = pkg.Version.split(".");
          parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
          pkg.Version = parts.join(".");
          fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
          return { stdout: "built\n", stderr: "" };
        }
        throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
      },
    });

    const [rA, rB] = await Promise.all([
      updater.checkForUpdates("interval"),
      updater.checkForUpdates("manual"),
    ]);

    assert.equal(buildCount, 1);
    assert.equal(rA.ok, true);
    assert.equal(rA.updated, true);
    assert.equal(rA.status, "updated");
    assert.equal(rA.version, "2.0.2.11");
    assert.equal(rB, rA);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].version, "2.0.2.11");
    assert.equal(emitted[0].commit, remoteHash);
    const info = updater.getVersionInfo();
    assert.equal(info.version, "2.0.2.11");
    assert.equal(info.updateReady, true);
    assert.equal(info.readyVersion, "2.0.2.11");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gitAutoUpdater reports build_failed cleanly without emitting app_update_ready", async () => {
  const dir = makeTempAppDir("2.0.2.10");
  const localHash = "1".repeat(40);
  const remoteHash = "3".repeat(40);
  let emittedCount = 0;

  try {
    const updater = createGitAutoUpdater({
      rootDir: dir,
      onUpdateReady: () => {
        emittedCount += 1;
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
          return { stdout: `${localHash}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "origin/main") {
          return { stdout: `${remoteHash}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "reset") return { stdout: "", stderr: "" };
        if (args.includes("build")) throw new Error("vite build failed");
        return { stdout: "", stderr: "" };
      },
    });

    const res = await updater.checkForUpdates("manual");
    assert.equal(res.ok, false);
    assert.equal(res.updated, false);
    assert.equal(res.status, "error");
    assert.equal(res.reason, "build_failed");
    assert.equal(emittedCount, 0);
    assert.equal(updater.getVersionInfo().updateReady, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gitAutoUpdater preserves higher local Version (or adopts higher remote Version) across git reset", async () => {
  assert.equal(compareAppVersions("2.0.2.15", "2.0.2.9"), 1);
  assert.equal(compareAppVersions("2.0.2.15", "3.0.0.0"), -1);
  assert.equal(compareAppVersions("2.0.2.15", "2.0.2.15"), 0);

  // Case A: Local Version (2.0.2.15) > GitHub Version (2.0.2.9) -> keeps 2.0.2.15 and build bumps to 2.0.2.16
  const dirA = makeTempAppDir("2.0.2.15");
  try {
    const updaterA = createGitAutoUpdater({
      rootDir: dirA,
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
          return { stdout: `${"4".repeat(40)}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "reset") {
          // Simulate git reset reverting package.json Version to older remote value 2.0.2.9
          fs.writeFileSync(
            path.join(dirA, "package.json"),
            JSON.stringify({ name: "test-app", Version: "2.0.2.9" }, null, 2) + "\n",
            "utf8"
          );
          return { stdout: "", stderr: "" };
        }
        if (args.includes("build")) {
          const pkgPath = path.join(dirA, "package.json");
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { Version: string };
          assert.equal(pkg.Version, "2.0.2.15");
          const parts = pkg.Version.split(".");
          parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
          pkg.Version = parts.join(".");
          fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
          return { stdout: "built\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const resA = await updaterA.checkForUpdates("manual");
    assert.equal(resA.ok, true);
    assert.equal(resA.updated, true);
    assert.equal(resA.version, "2.0.2.16");
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
  }

  // Case B: GitHub Version (3.0.0.0) > Local Version (2.0.2.15) -> adopts 3.0.0.0 and build bumps to 3.0.0.1
  const dirB = makeTempAppDir("2.0.2.15");
  try {
    const updaterB = createGitAutoUpdater({
      rootDir: dirB,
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
          return { stdout: `${"5".repeat(40)}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "reset") {
          fs.writeFileSync(
            path.join(dirB, "package.json"),
            JSON.stringify({ name: "test-app", Version: "3.0.0.0" }, null, 2) + "\n",
            "utf8"
          );
          return { stdout: "", stderr: "" };
        }
        if (args.includes("build")) {
          const pkgPath = path.join(dirB, "package.json");
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { Version: string };
          assert.equal(pkg.Version, "3.0.0.0");
          const parts = pkg.Version.split(".");
          parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
          pkg.Version = parts.join(".");
          fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
          return { stdout: "built\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const resB = await updaterB.checkForUpdates("manual");
    assert.equal(resB.ok, true);
    assert.equal(resB.updated, true);
    assert.equal(resB.version, "3.0.0.1");
  } finally {
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("shouldDeferAutoReload blocks reload during EEW/alerts/training replay and allows on standby", () => {
  const baseIdle = {
    replayActive: false,
    historicalEventActive: false,
    historicalPhase: "",
    liveTrackCount: 0,
    liveEewUntilMs: 0,
    nowMs: 1_000_000,
    hasLiveHypo: false,
    liveHypoIsReplay: false,
    userLocEnabled: false,
    cancelModalOpen: false,
  };

  // Normal standby -> allow immediate reload
  assert.equal(shouldDeferAutoReload(baseIdle), false);

  // Live EEW active -> defer
  assert.equal(
    shouldDeferAutoReload({
      ...baseIdle,
      liveTrackCount: 1,
      liveEewUntilMs: 1_120_000,
      hasLiveHypo: true,
    }),
    true
  );

  // Live EEW track cleared, ArrivalHud countdown still active with user location ON -> defer
  assert.equal(
    shouldDeferAutoReload({
      ...baseIdle,
      userLocEnabled: true,
      hasLiveHypo: true,
      liveHypoIsReplay: false,
    }),
    true
  );

  // EEW cancel modal displayed -> defer until user closes it
  assert.equal(
    shouldDeferAutoReload({ ...baseIdle, cancelModalOpen: true }),
    true
  );

  // Training replay phases eew / prompt / detail -> defer
  assert.equal(
    shouldDeferAutoReload({
      ...baseIdle,
      replayActive: true,
      historicalEventActive: true,
      historicalPhase: "eew",
    }),
    true
  );
  assert.equal(
    shouldDeferAutoReload({
      ...baseIdle,
      replayActive: false,
      historicalEventActive: true,
      historicalPhase: "prompt",
    }),
    true
  );
  assert.equal(
    shouldDeferAutoReload({
      ...baseIdle,
      replayActive: false,
      historicalEventActive: true,
      historicalPhase: "detail",
    }),
    true
  );

  // Training scenario finished ("done") -> allow reload
  assert.equal(
    shouldDeferAutoReload({
      ...baseIdle,
      replayActive: false,
      historicalEventActive: true,
      historicalPhase: "done",
    }),
    false
  );
});

test("shouldQueueAppUpdate handles clock skew cleanly and prevents infinite reload loops", () => {
  const payload: AppUpdateReadyPayload = {
    version: "2.0.2.20",
    commit: "abcdef123456",
    updatedAt: 1_000_000,
  };

  // Client PC clock 1 hour ahead (pageBootAtMs = 4_600_000 > payload.updatedAt):
  // livePush SSE event (app_update_ready) STILL triggers reload when client has older bundle
  assert.equal(
    shouldQueueAppUpdate(payload, {
      currentAppVersion: "2.0.2.19",
      bootServerNowMs: 995_000,
      pageBootAtMs: 4_600_000,
      lastReloadKey: null,
      livePush: true,
    }),
    true
  );

  // Even via /api/app-version poll with skewed client clock, bootServerNowMs from same server works
  assert.equal(
    shouldQueueAppUpdate(payload, {
      currentAppVersion: "2.0.2.19",
      bootServerNowMs: 995_000,
      pageBootAtMs: 4_600_000,
      lastReloadKey: null,
      livePush: false,
    }),
    true
  );

  // After reload in production, bundle __APP_VERSION__ equals payload.version -> NEVER reloads again even if client clock is behind
  assert.equal(
    shouldQueueAppUpdate(payload, {
      currentAppVersion: "2.0.2.20",
      bootServerNowMs: 1_005_000,
      pageBootAtMs: 500_000,
      lastReloadKey: null,
      livePush: false,
    }),
    false
  );

  // Matching sessionStorage lastReloadKey always prevents reload loop even in dev mode where __APP_VERSION__ stays old
  assert.equal(
    shouldQueueAppUpdate(payload, {
      currentAppVersion: "2.0.2.19",
      bootServerNowMs: 995_000,
      pageBootAtMs: 995_000,
      lastReloadKey: "2.0.2.20@abcdef123456@1000000",
      livePush: true,
    }),
    false
  );
});

test("resolveDisplayedAppVersion selects latest server Version over cached dev bundle version", () => {
  assert.equal(resolveDisplayedAppVersion("2.0.2.1", "2.0.2.2"), "2.0.2.2");
  assert.equal(resolveDisplayedAppVersion("2.0.2.10", "2.0.2.9"), "2.0.2.10");
  assert.equal(resolveDisplayedAppVersion("2.0.2.5", null), "2.0.2.5");
  assert.equal(resolveDisplayedAppVersion("", "2.0.2.3"), "2.0.2.3");
  assert.equal(resolveDisplayedAppVersion(undefined, undefined), "2.0.2.0");
});

test("gitAutoUpdater ensures uppercase Version is restored even if remote package.json only has lowercase version", async () => {
  const dir = makeTempAppDir("2.0.2.12");
  try {
    const updater = createGitAutoUpdater({
      rootDir: dir,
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
          return { stdout: `${"9".repeat(40)}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "reset") {
          fs.writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "test-app", version: "2.0.2.12" }, null, 2) + "\n",
            "utf8"
          );
          return { stdout: "", stderr: "" };
        }
        if (args.includes("build")) {
          const pkgPath = path.join(dir, "package.json");
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { Version?: string };
          assert.equal(pkg.Version, "2.0.2.12");
          const parts = pkg.Version!.split(".");
          parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
          pkg.Version = parts.join(".");
          fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
          return { stdout: "built\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const res = await updater.checkForUpdates("manual");
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.version, "2.0.2.13");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gitAutoUpdater polls at 60s interval, uses git ls-remote to skip git fetch when unchanged, and force bypasses cooldown", async () => {
  assert.equal(GIT_AUTO_UPDATE_INTERVAL_MS, 60_000);

  const dir = makeTempAppDir("2.0.2.20");
  const localHash = "a".repeat(40);
  let remoteHash = localHash;
  const commands: string[] = [];
  let fetchCount = 0;
  let buildCount = 0;
  const emitted: AppUpdateReadyPayload[] = [];

  try {
    const updater = createGitAutoUpdater({
      rootDir: dir,
      fastLsRemoteCheck: true,
      minManualCooldownMs: 60_000,
      onUpdateReady: (payload) => {
        emitted.push(payload);
      },
      runCommand: async (file, args) => {
        commands.push(`${file} ${args.join(" ")}`);
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "" };
        }
        if (file === "git" && args[0] === "remote") {
          return { stdout: "https://github.com/example/repo.git\n", stderr: "" };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
          return { stdout: `${localHash}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "ls-remote") {
          return { stdout: `${remoteHash}\trefs/heads/main\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "fetch") {
          fetchCount += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { stdout: "", stderr: "" };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "origin/main") {
          return { stdout: `${remoteHash}\n`, stderr: "" };
        }
        if (file === "git" && args[0] === "reset") {
          return { stdout: "HEAD is now updated\n", stderr: "" };
        }
        if (args.includes("build")) {
          buildCount += 1;
          const pkgPath = path.join(dir, "package.json");
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { Version: string };
          pkg.Version = "2.0.2.21";
          fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
          return { stdout: "built\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    // 1. Unchanged remote hash -> ls-remote detects match immediately without running git fetch
    const r1 = await updater.checkForUpdates("interval");
    assert.equal(r1.status, "up_to_date");
    assert.equal(fetchCount, 0);
    assert.equal(buildCount, 0);
    assert.equal(commands.some((c) => c.includes("ls-remote origin refs/heads/main")), true);

    // 2. Remote hash advances within 1ms; "manual" hits 60s cooldown so stays cached, while "force" executes immediately
    remoteHash = "b".repeat(40);
    const rManualCached = await updater.checkForUpdates("manual");
    assert.equal(rManualCached.status, "up_to_date");
    assert.equal(fetchCount, 0);

    const [rForce, rForceConcurrent] = await Promise.all([
      updater.checkForUpdates("force"),
      updater.checkForUpdates("force"),
    ]);
    assert.equal(rForce.ok, true);
    assert.equal(rForce.updated, true);
    assert.equal(rForce.status, "updated");
    assert.equal(rForce.version, "2.0.2.21");
    assert.equal(rForceConcurrent, rForce);
    assert.equal(fetchCount, 1);
    assert.equal(buildCount, 1);
    assert.equal(emitted.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



