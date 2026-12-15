import { PUBLIC_DISTRIBUTION } from "../publicMode";

let clockOffsetMs = 0;
let lastSyncedAtMs = 0;
let syncInFlight: Promise<number> | null = null;

// Ignore sub-1.5s differences caused by HTTP Date 1-second quantization or normal LAN RTT jitter.
const CLOCK_OFFSET_DEADBAND_MS = 1500;
const MAX_ACCEPTABLE_RTT_MS = 3000;
const MAX_REASONABLE_OFFSET_MS = 24 * 60 * 60 * 1000;

export function getServerClockOffsetMs(): number {
  return clockOffsetMs;
}

export function syncedNowMs(): number {
  return Date.now() + clockOffsetMs;
}

export function applyServerClockSample(
  serverTimeMs: number,
  clientMidpointMs: number,
  rttMs = 0
): number {
  if (!Number.isFinite(serverTimeMs) || !Number.isFinite(clientMidpointMs)) {
    return clockOffsetMs;
  }
  if (rttMs < 0 || rttMs > MAX_ACCEPTABLE_RTT_MS) {
    return clockOffsetMs;
  }
  const rawOffset = Math.round(serverTimeMs - clientMidpointMs);
  if (Math.abs(rawOffset) > MAX_REASONABLE_OFFSET_MS) {
    return clockOffsetMs;
  }
  clockOffsetMs = Math.abs(rawOffset) >= CLOCK_OFFSET_DEADBAND_MS ? rawOffset : 0;
  lastSyncedAtMs = Date.now();
  return clockOffsetMs;
}

export async function syncServerClock(
  signal?: AbortSignal,
  minIntervalMs = 30_000
): Promise<number> {
  if (PUBLIC_DISTRIBUTION) return clockOffsetMs;
  if (lastSyncedAtMs > 0 && Date.now() - lastSyncedAtMs < minIntervalMs) {
    return clockOffsetMs;
  }
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const onParentAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
    }
    try {
      const t0 = Date.now();
      const res = await fetch("/api/time", { cache: "no-store", signal: ctrl.signal });
      const t1 = Date.now();
      if (!res.ok) return clockOffsetMs;
      const payload = (await res.json()) as { serverTime?: unknown };
      const rawServerTime = payload?.serverTime;
      const serverTime =
        rawServerTime !== null && rawServerTime !== undefined && rawServerTime !== ""
          ? Number(rawServerTime)
          : NaN;
      if (Number.isFinite(serverTime) && serverTime > 0) {
        applyServerClockSample(serverTime, (t0 + t1) / 2, t1 - t0);
      }
    } catch {
      // Preserve last known offset on transient failure or abort.
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onParentAbort);
      syncInFlight = null;
    }
    return clockOffsetMs;
  })();

  return syncInFlight;
}
