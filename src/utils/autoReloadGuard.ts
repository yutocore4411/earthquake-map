export interface AppUpdateReadyPayload {
  version: string;
  commit: string;
  updatedAt: number;
}

export interface AutoReloadGuardState {
  replayActive: boolean;
  historicalEventActive: boolean;
  historicalPhase: string;
  liveTrackCount: number;
  liveEewUntilMs: number;
  nowMs: number;
  hasLiveHypo: boolean;
  liveHypoIsReplay: boolean;
  userLocEnabled?: boolean;
  cancelModalOpen: boolean;
}

/**
 * Returns true when an urgent alert (live EEW), cancellation modal,
 * or training scenario replay is actively running and auto-reload must wait.
 */
export function shouldDeferAutoReload(state: AutoReloadGuardState): boolean {
  if (state.replayActive) return true;
  if (state.cancelModalOpen) return true;

  if (
    state.historicalEventActive &&
    state.historicalPhase !== "" &&
    state.historicalPhase !== "done" &&
    state.historicalPhase !== "cancelled"
  ) {
    return true;
  }

  if (state.liveTrackCount > 0 || state.nowMs < state.liveEewUntilMs) {
    return true;
  }

  if (state.userLocEnabled && state.hasLiveHypo && !state.liveHypoIsReplay) {
    return true;
  }

  return false;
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

export function buildAppUpdateReloadKey(payload: AppUpdateReadyPayload): string {
  return `${payload.version}@${payload.commit || ""}@${payload.updatedAt}`;
}

export interface AppUpdateQueueContext {
  currentAppVersion?: string | null;
  bootServerNowMs?: number | null;
  pageBootAtMs: number;
  lastReloadKey?: string | null;
  livePush?: boolean;
}

export function shouldQueueAppUpdate(
  payload: AppUpdateReadyPayload | null | undefined,
  ctx: AppUpdateQueueContext
): boolean {
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.version !== "string" ||
    !payload.version.trim() ||
    !Number.isFinite(payload.updatedAt)
  ) {
    return false;
  }

  const reloadKey = buildAppUpdateReloadKey(payload);
  if (ctx.lastReloadKey && ctx.lastReloadKey === reloadKey) {
    return false;
  }

  if (
    typeof ctx.currentAppVersion === "string" &&
    ctx.currentAppVersion.trim() &&
    compareAppVersions(payload.version, ctx.currentAppVersion) <= 0
  ) {
    return false;
  }

  if (ctx.livePush) {
    return true;
  }

  const baselineMs =
    typeof ctx.bootServerNowMs === "number" && Number.isFinite(ctx.bootServerNowMs)
      ? ctx.bootServerNowMs
      : ctx.pageBootAtMs;
  return payload.updatedAt > baselineMs;
}

export function resolveDisplayedAppVersion(
  bundleVersion: string | null | undefined,
  serverVersion: string | null | undefined
): string {
  const b = typeof bundleVersion === "string" ? bundleVersion.trim() : "";
  const s = typeof serverVersion === "string" ? serverVersion.trim() : "";
  if (b && s) {
    return compareAppVersions(s, b) > 0 ? s : b;
  }
  return s || b || "2.0.2.0";
}

