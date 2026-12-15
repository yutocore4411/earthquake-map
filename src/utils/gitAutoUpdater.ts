import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import type { AppUpdateReadyPayload } from "./autoReloadGuard.ts";

export type { AppUpdateReadyPayload };

// 60s: fast enough that a GitHub push shows up quickly, far below the
// request volume of the old 5s loop.
export const GIT_AUTO_UPDATE_INTERVAL_MS = 60_000;

export type GitUpdateTrigger = "startup" | "interval" | "manual" | "force";

export interface GitUpdateCheckResult {
  ok: boolean;
  checkedAt: number;
  updated: boolean;
  status: "updated" | "up_to_date" | "skipped" | "error";
  reason?: string;
  version: string;
  localHead?: string;
  remoteHead?: string;
}

export type CommandRunner = (
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }
) => Promise<{ stdout: string; stderr: string }>;

const GIT_HASH_RE = /^[0-9a-f]{40,64}$/i;

export function readPackageVersion(rootDir: string): string {
  try {
    const raw = fs
      .readFileSync(path.join(rootDir, "package.json"), "utf8")
      .replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as { Version?: unknown; version?: unknown };
    const v =
      typeof parsed.Version === "string" && parsed.Version.trim()
        ? parsed.Version.trim()
        : typeof parsed.version === "string" && parsed.version.trim()
          ? parsed.version.trim()
          : "";
    return v || "2.0.2.0";
  } catch {
    return "2.0.2.0";
  }
}

function hasUppercasePackageVersion(rootDir: string): boolean {
  try {
    const raw = fs
      .readFileSync(path.join(rootDir, "package.json"), "utf8")
      .replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as { Version?: unknown };
    return typeof parsed.Version === "string" && parsed.Version.trim().length > 0;
  } catch {
    return false;
  }
}

export function compareAppVersions(a: string, b: string): number {
  const pa = String(a || "")
    .trim()
    .split(".")
    .map((seg) => {
      const n = Number.parseInt(seg, 10);
      return Number.isFinite(n) ? n : 0;
    });
  const pb = String(b || "")
    .trim()
    .split(".")
    .map((seg) => {
      const n = Number.parseInt(seg, 10);
      return Number.isFinite(n) ? n : 0;
    });
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function writePackageVersion(rootDir: string, version: string): void {
  const pkgPath = path.join(rootDir, "package.json");
  const raw = fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, "");
  const pkg = JSON.parse(raw) as Record<string, unknown>;
  pkg.Version = version;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
}

function defaultExecFileRunner(
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        env: options.env ?? process.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}

function resolveNpmBuildInvocation(): { file: string; args: string[] } {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && fs.existsSync(npmExecPath)) {
    const execName = path.basename(npmExecPath).toLowerCase();
    if (!execName.includes("npx") && (execName.startsWith("npm") || execName.endsWith("npm-cli.js"))) {
      return { file: process.execPath, args: [npmExecPath, "run", "build"] };
    }
  }
  if (process.platform === "win32") {
    const bundledNpmCli = path.join(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js"
    );
    if (fs.existsSync(bundledNpmCli)) {
      return { file: process.execPath, args: [bundledNpmCli, "run", "build"] };
    }
    return { file: "cmd.exe", args: ["/d", "/s", "/c", "npm", "run", "build"] };
  }
  return { file: "npm", args: ["run", "build"] };
}

function resolveNpmInstallInvocation(): { file: string; args: string[] } {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && fs.existsSync(npmExecPath)) {
    const execName = path.basename(npmExecPath).toLowerCase();
    if (!execName.includes("npx") && (execName.startsWith("npm") || execName.endsWith("npm-cli.js"))) {
      return { file: process.execPath, args: [npmExecPath, "install", "--ignore-scripts", "--no-audit", "--no-fund"] };
    }
  }
  if (process.platform === "win32") {
    const bundledNpmCli = path.join(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js"
    );
    if (fs.existsSync(bundledNpmCli)) {
      return { file: process.execPath, args: [bundledNpmCli, "install", "--ignore-scripts", "--no-audit", "--no-fund"] };
    }
    return { file: "cmd.exe", args: ["/d", "/s", "/c", "npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"] };
  }
  return { file: "npm", args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"] };
}

async function checkBackendAndDepChanges(
  runGit: (args: string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>,
  localHead: string,
  remoteHead: string
): Promise<{ backendChanged: boolean; pkgChanged: boolean; depsChanged: boolean }> {
  try {
    const res = await runGit(["diff", "--name-only", localHead, remoteHead], 5000);
    const files = res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const backendChanged = files.some(
      (f) => f === "server.ts" || f === "src/utils/gitAutoUpdater.ts" || f.endsWith("/gitAutoUpdater.ts")
    );
    const pkgChanged = files.some((f) => f === "package.json");
    let depsChanged = false;
    if (pkgChanged) {
      const diffRes = await runGit(["diff", "-U0", localHead, remoteHead, "--", "package.json"], 5000);
      depsChanged = diffRes.stdout.includes("dependencies") || diffRes.stdout.includes("devDependencies");
    }
    return {
      backendChanged: backendChanged || depsChanged,
      pkgChanged,
      depsChanged,
    };
  } catch {
    return { backendChanged: false, pkgChanged: false, depsChanged: false };
  }
}

export interface GitAutoUpdaterOptions {
  rootDir: string;
  runCommand?: CommandRunner;
  onUpdateReady?: (payload: AppUpdateReadyPayload) => void;
  minManualCooldownMs?: number;
  fastLsRemoteCheck?: boolean;
  isBusy?: () => boolean;
  exitHandler?: (code: number) => void;
}

export function createGitAutoUpdater(options: GitAutoUpdaterOptions) {
  const rootDir = options.rootDir;
  const runCommand = options.runCommand ?? defaultExecFileRunner;
  const minManualCooldownMs = options.minManualCooldownMs ?? 5000;
  const fastLsRemoteCheck = options.fastLsRemoteCheck ?? options.runCommand === undefined;

  let inFlight: Promise<GitUpdateCheckResult> | null = null;
  let lastBuildFailureAt = 0;
  let lastBuildFailureHead = "";
  let lastCheckedAt = 0;
  let lastResult: GitUpdateCheckResult | null = null;
  let lastReadyUpdate: AppUpdateReadyPayload | null = null;

  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };

  const runGit = (args: string[], timeoutMs = 20_000) =>
    runCommand("git", args, { cwd: rootDir, timeoutMs, env: gitEnv });

  const executeCheck = async (): Promise<GitUpdateCheckResult> => {
    const checkedAt = Date.now();

    // 1. Verify inside git working tree
    try {
      const res = await runGit(["rev-parse", "--is-inside-work-tree"], 5000);
      if (res.stdout.trim() !== "true") {
        return {
          ok: true,
          checkedAt,
          updated: false,
          status: "skipped",
          reason: "not_git_repo",
          version: readPackageVersion(rootDir),
        };
      }
    } catch {
      return {
        ok: true,
        checkedAt,
        updated: false,
        status: "skipped",
        reason: "not_git_repo",
        version: readPackageVersion(rootDir),
      };
    }

    // 2. Verify origin remote exists
    try {
      const remoteRes = await runGit(["remote", "get-url", "origin"], 5000);
      if (!remoteRes.stdout.trim()) {
        return {
          ok: true,
          checkedAt,
          updated: false,
          status: "skipped",
          reason: "no_origin_remote",
          version: readPackageVersion(rootDir),
        };
      }
    } catch {
      return {
        ok: true,
        checkedAt,
        updated: false,
        status: "skipped",
        reason: "no_origin_remote",
        version: readPackageVersion(rootDir),
      };
    }

    // 2.5 Fast remote check via `git ls-remote origin refs/heads/main` before heavy `git fetch`
    let localHead = "";
    if (fastLsRemoteCheck) {
      try {
        const localRes = await runGit(["rev-parse", "HEAD"], 5000);
        localHead = localRes.stdout.trim();
      } catch {
        return {
          ok: true,
          checkedAt,
          updated: false,
          status: "skipped",
          reason: "no_local_head",
          version: readPackageVersion(rootDir),
        };
      }

      try {
        const lsRes = await runGit(["ls-remote", "origin", "refs/heads/main"], 8000);
        const lsRemoteHead = (lsRes.stdout.trim().split(/\s+/)[0] || "").trim();
        if (GIT_HASH_RE.test(localHead) && GIT_HASH_RE.test(lsRemoteHead) && localHead === lsRemoteHead) {
          return {
            ok: true,
            checkedAt,
            updated: false,
            status: "up_to_date",
            version: readPackageVersion(rootDir),
            localHead,
            remoteHead: lsRemoteHead,
          };
        }
      } catch {
        return {
          ok: true,
          checkedAt,
          updated: false,
          status: "skipped",
          reason: "fetch_failed",
          version: readPackageVersion(rootDir),
        };
      }
    }

    // 3. Fetch origin quietly (skip on offline/auth failure without error)
    try {
      await runGit(["fetch", "origin"], 25_000);
    } catch {
      return {
        ok: true,
        checkedAt,
        updated: false,
        status: "skipped",
        reason: "fetch_failed",
        version: readPackageVersion(rootDir),
      };
    }

    // 4. Compare HEAD vs origin/main
    let remoteHead = "";
    if (!localHead) {
      try {
        const localRes = await runGit(["rev-parse", "HEAD"], 5000);
        localHead = localRes.stdout.trim();
      } catch {
        return {
          ok: true,
          checkedAt,
          updated: false,
          status: "skipped",
          reason: "no_local_head",
          version: readPackageVersion(rootDir),
        };
      }
    }

    try {
      const remoteRes = await runGit(["rev-parse", "origin/main"], 5000);
      remoteHead = remoteRes.stdout.trim();
    } catch {
      return {
        ok: true,
        checkedAt,
        updated: false,
        status: "skipped",
        reason: "no_origin_main",
        version: readPackageVersion(rootDir),
        localHead,
      };
    }

    if (!GIT_HASH_RE.test(localHead) || !GIT_HASH_RE.test(remoteHead)) {
      return {
        ok: true,
        checkedAt,
        updated: false,
        status: "skipped",
        reason: "invalid_commit_hash",
        version: readPackageVersion(rootDir),
      };
    }

    if (localHead === remoteHead) {
      return {
        ok: true,
        checkedAt,
        updated: false,
        status: "up_to_date",
        version: readPackageVersion(rootDir),
        localHead,
        remoteHead,
      };
    }

    const { backendChanged, depsChanged } = await checkBackendAndDepChanges(runGit, localHead, remoteHead);

    // Do not clobber local tracked edits. Generated paths (dist/, logs/,
    // package version/lock churn from builds) do not block auto-update, so
    // the push-to-GitHub-and-it-updates workflow keeps working unattended.
    try {
      const statusRes = await runGit(["status", "--porcelain"], 5000);
      const dirtyTracked = statusRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 3 && !line.startsWith("??"))
        .map((line) => line.slice(3).split(" -> ").pop() || "")
        .filter(
          (f) =>
            f &&
            !f.startsWith("dist/") &&
            !f.startsWith("logs/") &&
            f !== "package.json" &&
            f !== "package-lock.json"
        );
      if (dirtyTracked.length > 0) {
        return {
          ok: true,
          checkedAt,
          updated: false,
          status: "skipped",
          reason: "dirty_worktree",
          version: readPackageVersion(rootDir),
          localHead,
          remoteHead,
        };
      }
    } catch {
      // If status cannot be read, fall through to the previous behaviour
      // rather than silently stopping auto-update forever.
    }

    // Back up the current dist so a failed build can be rolled back.
    const distDir = path.join(rootDir, "dist");
    const distBackupDir = path.join(rootDir, "dist.__backup");
    let distBackedUp = false;
    try {
      if (fs.existsSync(distDir)) {
        fs.rmSync(distBackupDir, { recursive: true, force: true });
        fs.cpSync(distDir, distBackupDir, { recursive: true });
        distBackedUp = true;
      }
    } catch {
      distBackedUp = false;
    }
    const rollbackDist = () => {
      if (!distBackedUp) return;
      try {
        fs.rmSync(distDir, { recursive: true, force: true });
        fs.cpSync(distBackupDir, distDir, { recursive: true });
      } catch {
        // best effort
      }
    };
    const dropDistBackup = () => {
      try {
        fs.rmSync(distBackupDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };

    // 5. Capture local Version before reset, apply origin/main, restore max(local, remote) Version, then run npm run build
    const localVersionBeforeReset = readPackageVersion(rootDir);
    try {
      await runGit(["reset", "--hard", "origin/main"], 25_000);
    } catch {
      return {
        ok: false,
        checkedAt,
        updated: false,
        status: "error",
        reason: "reset_failed",
        version: readPackageVersion(rootDir),
        localHead,
        remoteHead,
      };
    }

    try {
      const remoteVersionAfterReset = readPackageVersion(rootDir);
      const preservedVersion =
        compareAppVersions(localVersionBeforeReset, remoteVersionAfterReset) >= 0
          ? localVersionBeforeReset
          : remoteVersionAfterReset;
      if (
        preservedVersion !== remoteVersionAfterReset ||
        !hasUppercasePackageVersion(rootDir)
      ) {
        writePackageVersion(rootDir, preservedVersion);
      }
    } catch {
      // Keep reset version if package.json write fails unexpectedly
    }

    if (depsChanged) {
      try {
        const installCmd = resolveNpmInstallInvocation();
        await runCommand(installCmd.file, installCmd.args, {
          cwd: rootDir,
          timeoutMs: 180_000,
          env: process.env,
        });
      } catch {
        // ignore non-fatal install error
      }
    }

    try {
      const buildCmd = resolveNpmBuildInvocation();
      await runCommand(buildCmd.file, buildCmd.args, {
        cwd: rootDir,
        timeoutMs: 180_000,
        env: process.env,
      });
    } catch {
      // Roll back dist and code so the running app stays on the old build.
      rollbackDist();
      dropDistBackup();
      try {
        await runGit(["reset", "--hard", localHead], 25_000);
      } catch {
        // best effort; dist rollback already protects the served app
      }
      lastBuildFailureAt = Date.now();
      lastBuildFailureHead = remoteHead;
      return {
        ok: false,
        checkedAt,
        updated: false,
        status: "error",
        reason: "build_failed",
        version: readPackageVersion(rootDir),
        localHead,
        remoteHead,
      };
    }
    dropDistBackup();

    const nextVersion = readPackageVersion(rootDir);
    const payload: AppUpdateReadyPayload = {
      version: nextVersion,
      commit: remoteHead,
      updatedAt: Date.now(),
    };
    lastReadyUpdate = payload;
    options.onUpdateReady?.(payload);

    if (backendChanged || depsChanged) {
      const exitFn = options.exitHandler ?? ((code: number) => process.exit(code));
      const waitForIdleAndExit = () => {
        const busy = options.isBusy?.() ?? false;
        if (busy) {
          setTimeout(waitForIdleAndExit, 5000).unref();
          return;
        }
        setTimeout(() => {
          try {
            exitFn(0);
          } catch {
            // ignore
          }
        }, 2000).unref();
      };
      waitForIdleAndExit();
    }

    return {
      ok: true,
      checkedAt,
      updated: true,
      status: "updated",
      version: nextVersion,
      localHead,
      remoteHead,
    };
  };

  const checkForUpdates = async (
    trigger: GitUpdateTrigger
  ): Promise<GitUpdateCheckResult> => {
    if (inFlight) {
      return inFlight;
    }
    if (
      trigger === "manual" &&
      lastResult &&
      Date.now() - lastCheckedAt < minManualCooldownMs
    ) {
      return lastResult;
    }
    // After a failed build, do not retry the same update every minute;
    // manual/force checks can still retry immediately.
    if (
      trigger === "interval" &&
      lastBuildFailureAt > 0 &&
      Date.now() - lastBuildFailureAt < 10 * 60_000 &&
      lastResult
    ) {
      return lastResult;
    }

    inFlight = executeCheck()
      .then((res) => {
        lastCheckedAt = res.checkedAt;
        lastResult = res;
        return res;
      })
      .finally(() => {
        inFlight = null;
      });

    return inFlight;
  };

  const getVersionInfo = () => ({
    version: readPackageVersion(rootDir),
    updateReady: lastReadyUpdate !== null,
    readyVersion: lastReadyUpdate?.version ?? null,
    commit: lastReadyUpdate?.commit ?? null,
    updatedAt: lastReadyUpdate?.updatedAt ?? null,
    lastUpdateEvent: lastReadyUpdate,
    checking: inFlight !== null,
    lastCheckedAt: lastCheckedAt || null,
    lastStatus: lastResult?.status ?? null,
  });

  return {
    checkForUpdates,
    getVersionInfo,
  };
}
