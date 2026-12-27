import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrivalHud, type ActiveEewHypoState } from "./components/ArrivalHud";
import { LiveStatusBar } from "./components/LiveStatusBar";
import { QuakeBottomDock } from "./components/QuakeBottomDock";
import { QuakeDrawers } from "./components/QuakeDrawers";
import { QuakeInfoOverlay } from "./components/QuakeInfoOverlay";
import { QuakeLegend } from "./components/QuakeLegend";
import { QuakeMapView, type QuakeMapHandle } from "./components/QuakeMapView";
import { resolveJmaAreaCentroid } from "./data/jmaAreas";
import { AREA_REF, PAST_EVENTS } from "./data/pastEvents";
import type {
  AnomalyIssue,
  ConnectionHealth,
  EewEntry,
  IntensityDisplayMode,
  PastEvent,
  PastEventReport,
  QuakeEvent,
  QuakeHypocenter,
  QuakePoint,
  SoundFileEntry,
  SoundPrefs,
  SoundSlotKey,
  StationRegistry,
  UiTheme,
  UserLocation,
} from "./types/quake";
import {
  areConfirmedSiblingReports,
  areSameEarthquake,
  buildEewGroups,
  buildP2pArchiveSearchUrls,
  buildPastEewTimelineSteps,
  buildStationRegistry,
  buildTrainingEewAreas,
  buildTestDetailPoints,
  computeHistoricalPhaseDelayMs,
  computeLiveEewExpiresAt,
  computePastEewTimeline,
  computeReplayTargetElapsed,
  computeScaledPhaseDelayMs,
  consolidateConfirmedHistoryList,
  detectHypocenterAnomalies,
  detectPastEventAnomalies,
  distanceKm,
  eewMaxScale,
  estimateWaveArrivalTimes,
  evaluateConfirmedSoundDecision,
  evaluateLiveEewActivation,
  filterArchiveEvents,
  findMatchingEewGroupKey,
  findRelatedQuakeInfo,
  idOf,
  ingestEewEntry,
  isLiveEewWithinWindow,
  jpDateOf,
  lookupNearestStationArv,
  mergeConfirmedEvents,
  n,
  norm,
  normalizeAndDedupeArchiveEvents,
  normalizeUiTheme,
  normalizeWolfxEEW,
  normStationName,
  parseJstTimeMs,
  qmShortScale,
  recentEnough,
  recomputeRemainingRealMs,
  reportLabelOf,
  resolveAdjacentDateStep,
  resolvePastEewReplayTargets,
  sanitizeLoadedEewEntries,
  scaleValue,
  seedConfirmedSoundTracker,
  selectNewestEewEntriesForStorage,
  travelWaveFront,
  type ConfirmedSideReportItem,
  type ConfirmedSoundStateEntry,
  type PastEewTimelineStep,
} from "./utils/quakeUtils";
import {
  canonicalEventKey,
  createEventStore,
  hasExplicitTsunamiCancellation,
  extractOriginMs,
  ingestIntoEventStore,
  isTestOrTrainingTelegram,
  matchesLiveEewForConfirmedTransition,
  normalizeJmaEvent,
  normalizeP2pEvent,
　resolveNormalizedTsunamiPair,
} from "./utils/eventManager";
import { syncedNowMs, syncServerClock } from "./utils/clockSync";
import {
  deleteSoundFromDb,
  loadSavedSoundsFromDb,
  loadSoundPrefs,
  playDetailedNotification,
  playScalePromptNotification,
  resetTsunamiSoundCache,
  saveSoundPrefs,
  saveSoundToDb,
  SoundController,
} from "./utils/soundManager";
import { replayClockStore } from "./utils/uiStores";
import { PUBLIC_DISTRIBUTION } from "./publicMode";
import {
  buildAppUpdateReloadKey,
  compareAppVersions,
  resolveDisplayedAppVersion,
  shouldDeferAutoReload,
  shouldQueueAppUpdate,
  type AppUpdateReadyPayload,
} from "./utils/autoReloadGuard";

declare const __APP_VERSION__: string;

const P2P_HISTORY_URL = "https://api.p2pquake.net/v2/history?codes=551&limit=100";
const P2P_EEW_URL = "https://api.p2pquake.net/v2/history?codes=556&limit=50";
const P2P_TSUNAMI_URL = "https://api.p2pquake.net/v2/history?codes=552&limit=5";
const P2P_WS_URL = "wss://api.p2pquake.net/v2/ws";
const WOLFX_HTTP_URL = "https://api.wolfx.jp/jma_eew.json";
const WOLFX_WS_URL = "wss://ws-api.wolfx.jp/jma_eew";
const USER_LOC_KEY = "kisho_user_loc_v1";
const DISPLAY_MODE_KEY = "kisho_display_mode_v1";
const AUTO_FOLLOW_KEY = "kisho_auto_follow_v1";
const EPICENTER_BLINK_KEY = "kisho_epicenter_blink_v1";
const SHOW_LEGEND_KEY = "kisho_show_legend_v1";
const UI_THEME_KEY = "kisho_ui_theme_v1";
const DMDATA_KEY_STORAGE = "kisho_dmdata_api_key_v1";
const AUTO_RELOAD_STORAGE_KEY = "kisho_auto_reloaded_key_v1";
const EEW_ENTRIES_STORAGE_KEY = "kisho_eew_entries_v1";

function loadInitialEewEntries(): EewEntry[] {
  try {
    const raw = localStorage.getItem(EEW_ENTRIES_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeLoadedEewEntries(JSON.parse(raw), 50);
  } catch {
    return [];
  }
}

function saveEewEntriesStorage(entries: EewEntry[]) {
  const trimmed = selectNewestEewEntriesForStorage(entries, 50);
  try {
    localStorage.setItem(EEW_ENTRIES_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    try {
      localStorage.setItem(
        EEW_ENTRIES_STORAGE_KEY,
        JSON.stringify(selectNewestEewEntriesForStorage(entries, 25))
      );
    } catch {
      // ignore storage quota errors
    }
  }
}

function loadInitialDmdataKey(): string {
  if (PUBLIC_DISTRIBUTION) return "";
  try {
    return String(localStorage.getItem(DMDATA_KEY_STORAGE) || "").trim();
  } catch {
    return "";
  }
}

function generateSessionClientId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fallback below
  }
  return `kw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function loadInitialDisplayMode(): IntensityDisplayMode {
  try {
    const raw = localStorage.getItem(DISPLAY_MODE_KEY);
    if (raw === "icons" || raw === "prefecture" || raw === "both") return raw;
  } catch {
    // ignore
  }
  return "icons";
}

function loadInitialUiTheme(): UiTheme {
  try {
    return normalizeUiTheme(localStorage.getItem(UI_THEME_KEY));
  } catch {
    return "blue";
  }
}

function loadInitialBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // ignore
  }
  return fallback;
}

function emptyRegistry(): StationRegistry {
  return {
    byCode: new Map(),
    byName: new Map(),
    areaByCode: new Map(),
    areaByName: new Map(),
    cityByName: new Map(),
    list: [],
  };
}

function loadInitialUserLoc(): UserLocation {
  if (PUBLIC_DISTRIBUTION) {
    return { enabled: false, query: "", label: "", lat: null, lon: null };
  }
  try {
    const raw = localStorage.getItem(USER_LOC_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p === "object") {
        const lat = n(p.lat);
        const lon = n(p.lon);
        const valid =
          lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
        const cleanLocText = (v: unknown) =>
          String(v || "").replace(/\s*[\(（]?\s*GPS\s*[\)）]?/gi, "").trim();
        return {
          enabled: valid && Boolean(p.enabled),
          query: cleanLocText(p.query),
          label: cleanLocText(p.label),
          lat: valid ? lat : null,
          lon: valid ? lon : null,
        };
      }
    }
  } catch {
    // ignore
  }
  return { enabled: false, query: "", label: "", lat: null, lon: null };
}

async function fetchJsonResilient<T = unknown>(
  input: RequestInfo | URL,
  parentSignal?: AbortSignal | null,
  timeoutMs = 9000
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onParentAbort = () => ctrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  try {
    const res = await fetch(input, { cache: "no-store", signal: ctrl.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const text = await res.text();
    if (!text || !text.trim()) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: JSON.parse(text) as T };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
  }
}

async function fetchJsonParallelRace<T = unknown>(
  urls: string[],
  parentSignal?: AbortSignal | null,
  timeoutMs = 9000,
  validate?: (data: unknown) => data is T
): Promise<{ ok: true; data: T; url: string } | { ok: false; data: null }> {
  if (!urls.length || parentSignal?.aborted) {
    return { ok: false, data: null };
  }
  const raceAbort = new AbortController();
  const onParentAbort = () => raceAbort.abort();
  if (parentSignal) {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  try {
    const winner = await Promise.any(
      urls.map(async (url) => {
        const res = await fetchJsonResilient<T>(url, raceAbort.signal, timeoutMs);
        if (!res.ok || res.data === null) {
          throw new Error(`Invalid response from ${url}`);
        }
        if (validate && !validate(res.data)) {
          throw new Error(`Validation failed for ${url}`);
        }
        return { ok: true as const, data: res.data, url };
      })
    );
    raceAbort.abort();
    return winner;
  } catch {
    return { ok: false, data: null };
  } finally {
    raceAbort.abort();
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

function saveUserLocStorage(loc: UserLocation) {
  try {
    localStorage.setItem(USER_LOC_KEY, JSON.stringify(loc));
  } catch {
    // ignore
  }
}

export default function App() {
  const mapRef = useRef<QuakeMapHandle | null>(null);
  const soundCtrlRef = useRef<SoundController>(new SoundController());
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const wakeLockPendingRef = useRef(false);
  const soundFilesTouchedRef = useRef<Set<SoundSlotKey>>(new Set());

  const [history, setHistory] = useState<QuakeEvent[]>([]);
  const historyRef = useRef<QuakeEvent[]>([]);

  const [eewEntries, setEewEntries] = useState<EewEntry[]>(loadInitialEewEntries);
  const eewEntriesRef = useRef<EewEntry[]>(eewEntries);

  const [selected, setSelected] = useState<QuakeEvent | null>(null);
  const selectedRef = useRef<QuakeEvent | null>(null);

  const [selectedEewKey, setSelectedEewKey] = useState<string | null>(null);
  const [followLatest, setFollowLatest] = useState(true);
  const followLatestRef = useRef(true);

  const [displayMode, setDisplayMode] = useState<IntensityDisplayMode>(loadInitialDisplayMode);
  const [autoFollow, setAutoFollow] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(AUTO_FOLLOW_KEY);
      if (raw === "false") return false;
      if (raw !== "true") {
        localStorage.setItem(AUTO_FOLLOW_KEY, "true");
      }
    } catch {}
    return true;
  });
  const autoFollowRef = useRef<boolean>(autoFollow);
  const [autoFollowPaused, setAutoFollowPaused] = useState(false);
  const autoFollowPausedRef = useRef(false);
  const [epicenterBlink, setEpicenterBlink] = useState<boolean>(() =>
    loadInitialBoolPref(EPICENTER_BLINK_KEY, true)
  );
  const [showLegend, setShowLegend] = useState<boolean>(() =>
    loadInitialBoolPref(SHOW_LEGEND_KEY, true)
  );
  const [uiTheme, setUiTheme] = useState<UiTheme>(loadInitialUiTheme);
  useEffect(() => {
    try {
      document.documentElement.setAttribute("data-theme", uiTheme);
    } catch {
      // ignore
    }
  }, [uiTheme]);
  const handleToggleLegend = useCallback((on: boolean) => {
    setShowLegend(on);
    try {
      localStorage.setItem(SHOW_LEGEND_KEY, String(on));
    } catch {
      // ignore
    }
  }, []);
  const optimizedEewGroupRef = useRef<string | null>(null);

  const [statusText, setStatusText] = useState("地震情報を取得中");
  const [tsunamiBannerText, setTsunamiBannerText] = useState("");
  const lastTsunami552IssueMsRef = useRef(0);
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const cancelModalOpenRef = useRef(false);
  cancelModalOpenRef.current = cancelModalOpen;
  const pageBootAtRef = useRef<number>(Date.now());
  const bootServerNowRef = useRef<number | null>(null);
  const [pendingAppUpdate, setPendingAppUpdate] = useState<AppUpdateReadyPayload | null>(null);
  const pendingAppUpdateRef = useRef<AppUpdateReadyPayload | null>(null);
  const reloadingAppRef = useRef(false);
  const bundleAppVersion =
    typeof __APP_VERSION__ !== "undefined" && __APP_VERSION__.trim()
      ? __APP_VERSION__.trim()
      : "2.0.2.0";
  const [serverAppVersion, setServerAppVersion] = useState<string | null>(null);
  const syncServerAppVersion = useCallback((nextVersion: unknown) => {
    if (typeof nextVersion !== "string") return;
    const trimmed = nextVersion.trim();
    if (!trimmed) return;
    setServerAppVersion((prev) =>
      !prev || compareAppVersions(trimmed, prev) > 0 ? trimmed : prev
    );
  }, []);
  const displayAppVersion = useMemo(
    () => resolveDisplayedAppVersion(bundleAppVersion, serverAppVersion),
    [bundleAppVersion, serverAppVersion]
  );
  const [forceUpdateChecking, setForceUpdateChecking] = useState(false);
  const forceUpdateCheckingRef = useRef(false);
  const [forceUpdateStatusText, setForceUpdateStatusText] = useState<string | null>(null);
  const [tsunamiNoticeText, setTsunamiNoticeText] = useState("");
  const [layoutMode, setLayoutMode] = useState<"eew" | "prompt" | "detail">("eew");
  const [intensityTagLabel, setIntensityTagLabel] = useState("地震の詳しい情報");
  const [pointPrecisionLabel, setPointPrecisionLabel] = useState("");

  const [openDrawer, setOpenDrawer] = useState<
    "settings" | "attribution" | "historySearch" | null
  >(null);
  const [archiveSinceDate, setArchiveSinceDate] = useState("");
  const [archiveUntilDate, setArchiveUntilDate] = useState("");
  const [archiveMinScale, setArchiveMinScale] = useState(0);
  const [archiveKeyword, setArchiveKeyword] = useState("");
  const [archiveRawEvents, setArchiveRawEvents] = useState<QuakeEvent[]>([]);
  const [archiveSearchLoading, setArchiveSearchLoading] = useState(false);
  const [archiveSearchError, setArchiveSearchError] = useState<string | null>(null);
  const archiveAbortRef = useRef<AbortController | null>(null);
  const archiveBootedRef = useRef(false);
  const archiveSinceRef = useRef(archiveSinceDate);
  archiveSinceRef.current = archiveSinceDate;
  const archiveUntilRef = useRef(archiveUntilDate);
  archiveUntilRef.current = archiveUntilDate;
  const archiveMinScaleRef = useRef(archiveMinScale);
  archiveMinScaleRef.current = archiveMinScale;
  const [geoSourceKind, setGeoSourceKind] = useState<"topojson" | "fallback">("fallback");
  const [scenarioId, setScenarioId] = useState("osaka2018");
  const scenarioIdRef = useRef(scenarioId);
  scenarioIdRef.current = scenarioId;
  const [replaySpeed, setReplaySpeed] = useState(1);
  const [showPWave, setShowPWave] = useState(false);
  const [showSWave, setShowSWave] = useState(true);
  const [showAreaMarkers, setShowAreaMarkers] = useState(true);
  const showAreaMarkersRef = useRef(true);
  const [isPaused, setIsPaused] = useState(false);

  const [userLoc, setUserLoc] = useState<UserLocation>(loadInitialUserLoc);
  const userLocRef = useRef<UserLocation>(userLoc);
  const [arrivalInfoOverride, setArrivalInfoOverride] = useState<string | null>(null);
  const [currentEewHypo, setCurrentEewHypo] = useState<ActiveEewHypoState | null>(null);
  const currentEewHypoRef = useRef<ActiveEewHypoState | null>(null);

  const [soundPrefs, setSoundPrefs] = useState<SoundPrefs>(loadSoundPrefs);
  const soundPrefsRef = useRef<SoundPrefs>(soundPrefs);
  const [soundFiles, setSoundFiles] = useState<Partial<Record<SoundSlotKey, SoundFileEntry>>>({});
  const soundFilesRef = useRef<Partial<Record<SoundSlotKey, SoundFileEntry>>>({});

  const dmdataClientIdRef = useRef<string>(generateSessionClientId());
  const [dmdataApiKeySaved, setDmdataApiKeySaved] = useState<boolean>(() => Boolean(loadInitialDmdataKey()));

  const [connHealth, setConnHealth] = useState<ConnectionHealth>(() => ({
    dmdataWs: loadInitialDmdataKey() ? "connecting" : "idle",
    dmdataConfigured: Boolean(loadInitialDmdataKey()),
    dmdataError: null,
    wolfxWs: "connecting",
    wolfxVerified: false,
    p2pWs: "connecting",
    jmaSse: "connecting",
    stationCount: 0,
  }));
  const updateConnHealth = useCallback((patch: Partial<ConnectionHealth>) => {
    setConnHealth((prev) => {
      const next = { ...prev, ...patch };
      if (
        prev.dmdataWs === next.dmdataWs &&
        prev.dmdataConfigured === next.dmdataConfigured &&
        prev.dmdataError === next.dmdataError &&
        prev.wolfxWs === next.wolfxWs &&
        prev.wolfxVerified === next.wolfxVerified &&
        prev.p2pWs === next.p2pWs &&
        prev.jmaSse === next.jmaSse &&
        prev.stationCount === next.stationCount
      ) {
        return prev;
      }
      return next;
    });
  }, []);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const jmaFetchBusyRef = useRef(false);
  const p2pFetchBusyRef = useRef(false);
  const eewFetchBusyRef = useRef(false);
  const stationsFetchBusyRef = useRef(false);
  const confirmedPrevPageBusyRef = useRef(false);
  const confirmedPrevCursorMsRef = useRef<number | null>(null);
  const [streamIssues, setStreamIssues] = useState<AnomalyIssue[]>([]);
  const [eventAnomalies, setEventAnomalies] = useState<AnomalyIssue[]>([]);
  const [replayHealthIssues, setReplayHealthIssues] = useState<AnomalyIssue[]>([]);

  const connHealthRef = useRef<ConnectionHealth>(connHealth);
  const wolfxLastMsgAtRef = useRef(0);
  const p2pLastMsgAtRef = useRef(0);
  const jmaLastMsgAtRef = useRef(0);
  const lastPollOkAtRef = useRef(0);
  const activeLiveEewTrackRef = useRef<{
    groupKey: string;
    canonicalKey?: string;
    serialNum: number;
    isFinal: boolean;
    cancelled: boolean;
    firstActivatedAt?: number;
    lastUpdateAt: number;
    originMs: number;
    expiresAt?: number;
    waveId?: string;
    eventSnapshot?: QuakeEvent;
  } | null>(null);
  const liveEewTracksRef = useRef<
    Map<
      string,
      {
        groupKey: string;
        canonicalKey: string;
        serialNum: number;
        isFinal: boolean;
        cancelled: boolean;
        firstActivatedAt: number;
        lastUpdateAt: number;
        originMs: number;
        expiresAt: number;
        waveId: string;
        eventSnapshot: QuakeEvent;
      }
    >
  >(new Map());
  const eventStoreRef = useRef(createEventStore());
  const replayWatchdogRef = useRef<{
    lastElapsed: number;
    lastAdvanceWallMs: number;
    lastCheckElapsed: number;
    lastCheckWallMs: number;
  }>({
    lastElapsed: 0,
    lastAdvanceWallMs: 0,
    lastCheckElapsed: 0,
    lastCheckWallMs: 0,
  });

  const stationRegistryRef = useRef<StationRegistry>(emptyRegistry());
  const liveEEWUntilRef = useRef(0);
  const activeEewMetaRef = useRef<{ originMs: number; receivedAt: number } | null>(null);
  const isDemoFallbackRef = useRef(false);
  const historyBootedRef = useRef(false);
  const confirmedSoundTrackerRef = useRef<ConfirmedSoundStateEntry[]>([]);
  const announcedEewGroupsRef = useRef<
    Map<string, { warned: boolean; soundedSerials: Set<string>; maxSerial: number }>
  >(new Map());
  const testEewSoundStateRef = useRef<{ started: boolean; warned: boolean }>({
    started: false,
    warned: false,
  });

  const [replayActive, setReplayActive] = useState(false);
  const replayActiveRef = useRef(false);
  const replayTestHoldRef = useRef(false);
  const replayElapsedRef = useRef(0);
  const replayLastRef = useRef(0);
  const replaySpeedRef = useRef(1);

  const [historicalRunState, setHistoricalRunState] = useState<{
    event: PastEvent | null;
    index: number;
    phase: string;
    paused: boolean;
  }>({ event: null, index: 0, phase: "", paused: false });
  const historicalRunRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    promptInterval: ReturnType<typeof setInterval> | null;
    event: PastEvent | null;
    index: number;
    phase: string;
    paused: boolean;
    targetSec: number;
    lastClockSec: number;
    promptRemainingMs: number;
    promptTimerStartedAt: number;
    phaseTimerSpeed: number;
    promptStep: number;
    detailStep: number;
    lastPromptMaxScale: number;
    lastPromptTsunami: string;
    lastDetailMaxScale: number;
    lastDetailTsunami: string;
    phaseClockLabel: string;
    phaseOnAdvance: (() => void) | null;
  }>({
    timer: null,
    promptInterval: null,
    event: null,
    index: 0,
    phase: "",
    paused: false,
    targetSec: 0,
    lastClockSec: -1,
    promptRemainingMs: 0,
    promptTimerStartedAt: 0,
    phaseTimerSpeed: 1,
    promptStep: 0,
    detailStep: 0,
    lastPromptMaxScale: -1,
    lastPromptTsunami: "",
    lastDetailMaxScale: -1,
    lastDetailTsunami: "",
    phaseClockLabel: "",
    phaseOnAdvance: null,
  });

  const clearHistoricalTimers = useCallback((run = historicalRunRef.current) => {
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    if (run.promptInterval) {
      clearInterval(run.promptInterval);
      run.promptInterval = null;
    }
  }, []);

  const resetHistoricalRunState = useCallback(
    (overrides?: Partial<typeof historicalRunRef.current>) => {
      clearHistoricalTimers(historicalRunRef.current);
      historicalRunRef.current = {
        timer: null,
        promptInterval: null,
        event: null,
        index: 0,
        phase: "",
        paused: false,
        targetSec: 0,
        lastClockSec: -1,
        promptRemainingMs: 0,
        promptTimerStartedAt: 0,
        phaseTimerSpeed: replaySpeedRef.current,
        promptStep: 0,
        detailStep: 0,
        lastPromptMaxScale: -1,
        lastPromptTsunami: "",
        lastDetailMaxScale: -1,
        lastDetailTsunami: "",
        phaseClockLabel: "",
        phaseOnAdvance: null,
        ...overrides,
      };
    },
    [clearHistoricalTimers]
  );

  const [pastEewReplayState, setPastEewReplayState] = useState<{
    groupKey: string;
    reports: EewEntry[];
    activeKey: string;
    confirmedReports?: ConfirmedSideReportItem[];
    activeConfirmedKey?: string | null;
  } | null>(null);

  const pastEewRunRef = useRef<{
    runId: number;
    active: boolean;
    phase: "" | "eew" | "waiting_prompt" | "prompt" | "dest" | "detail" | "done";
    timer: ReturnType<typeof setTimeout> | null;
    promptInterval: ReturnType<typeof setInterval> | null;
    paused: boolean;
    promptRemainingMs: number;
    promptStartedAt: number;
    phaseActiveSpeed: number;
    entry: EewEntry | null;
    selectedGroupKey: string | null;
    selectedKey: string | null;
    steps: PastEewTimelineStep[];
    stepIndex: number;
    initialElapsedSec: number;
    phase1EndElapsedSec: number;
    waitForPromptSec: number;
    promptToDestDelaySec: number;
    destToDetailDelaySec: number;
    promptToDetailDelaySec: number;
    detailHoldSec: number;
    hasConfirmedMatch: boolean;
    warned: boolean;
    lastPromptMaxScale: number;
    lastClockSec: number;
    phaseClockPrefix: string;
    phaseOnAdvance: ((expectedRunId: number) => void) | null;
  }>({
    runId: 0,
    active: false,
    phase: "",
    timer: null,
    promptInterval: null,
    paused: false,
    promptRemainingMs: 0,
    promptStartedAt: 0,
    phaseActiveSpeed: 1,
    entry: null,
    selectedGroupKey: null,
    selectedKey: null,
    steps: [],
    stepIndex: 0,
    initialElapsedSec: 0,
    phase1EndElapsedSec: 0,
    waitForPromptSec: 0,
    promptToDestDelaySec: 0,
    destToDetailDelaySec: 0,
    promptToDetailDelaySec: 0,
    detailHoldSec: 10,
    hasConfirmedMatch: false,
    warned: false,
    lastPromptMaxScale: -1,
    lastClockSec: -1,
    phaseClockPrefix: "",
    phaseOnAdvance: null,
  });

  const clearPastEewSequence = useCallback(() => {
    const seq = pastEewRunRef.current;
    if (seq.timer) {
      clearTimeout(seq.timer);
      seq.timer = null;
    }
    if (seq.promptInterval) {
      clearInterval(seq.promptInterval);
      seq.promptInterval = null;
    }
    seq.runId += 1;
    seq.active = false;
    seq.phase = "";
    seq.paused = false;
    seq.promptRemainingMs = 0;
    seq.promptStartedAt = 0;
    seq.phaseActiveSpeed = 1;
    seq.entry = null;
    seq.selectedGroupKey = null;
    seq.selectedKey = null;
    seq.steps = [];
    seq.stepIndex = 0;
    seq.initialElapsedSec = 0;
    seq.phase1EndElapsedSec = 0;
    seq.waitForPromptSec = 0;
    seq.promptToDestDelaySec = 0;
    seq.destToDetailDelaySec = 0;
    seq.promptToDetailDelaySec = 0;
    seq.detailHoldSec = 10;
    seq.hasConfirmedMatch = false;
    seq.warned = false;
    seq.lastPromptMaxScale = -1;
    seq.lastClockSec = -1;
    seq.phaseClockPrefix = "";
    seq.phaseOnAdvance = null;
    setPastEewReplayState((prev) => (prev ? null : prev));
  }, []);

  connHealthRef.current = connHealth;

  // Sync refs
  historyRef.current = history;
  eewEntriesRef.current = eewEntries;
  selectedRef.current = selected;
  followLatestRef.current = followLatest;
  autoFollowRef.current = autoFollow;
  autoFollowPausedRef.current = autoFollowPaused;
  userLocRef.current = userLoc;
  currentEewHypoRef.current = currentEewHypo;
  soundPrefsRef.current = soundPrefs;
  soundFilesRef.current = soundFiles;
  showAreaMarkersRef.current = showAreaMarkers;
  replayActiveRef.current = replayActive;
  replaySpeedRef.current = replaySpeed;

  const eewGroups = useMemo(() => buildEewGroups(eewEntries), [eewEntries]);

  const pendingCameraRafRef = useRef<number>(0);
  const cancelScheduledCameraMove = useCallback(() => {
    if (pendingCameraRafRef.current) {
      cancelAnimationFrame(pendingCameraRafRef.current);
      pendingCameraRafRef.current = 0;
    }
  }, []);
  const scheduleCameraMove = useCallback((fn: () => void) => {
    if (pendingCameraRafRef.current) {
      cancelAnimationFrame(pendingCameraRafRef.current);
    }
    pendingCameraRafRef.current = requestAnimationFrame(() => {
      pendingCameraRafRef.current = 0;
      fn();
    });
  }, []);

  const replayBusy = useCallback(() => {
    return (
      replayActiveRef.current ||
      replayTestHoldRef.current ||
      Date.now() < liveEEWUntilRef.current
    );
  }, []);

  const tryExecutePendingAutoReload = useCallback(() => {
    if (reloadingAppRef.current) return;
    const pending = pendingAppUpdateRef.current;
    if (!pending) return;

    const reloadKey = buildAppUpdateReloadKey(pending);
    try {
      if (sessionStorage.getItem(AUTO_RELOAD_STORAGE_KEY) === reloadKey) {
        pendingAppUpdateRef.current = null;
        setPendingAppUpdate(null);
        return;
      }
    } catch {
      // ignore storage access errors
    }

    const deferred = shouldDeferAutoReload({
      replayActive: replayActiveRef.current,
      historicalEventActive: Boolean(historicalRunRef.current.event),
      historicalPhase: historicalRunRef.current.phase,
      liveTrackCount: liveEewTracksRef.current.size,
      liveEewUntilMs: liveEEWUntilRef.current,
      nowMs: Date.now(),
      hasLiveHypo: Boolean(currentEewHypoRef.current),
      liveHypoIsReplay: Boolean(currentEewHypoRef.current?.replay),
      userLocEnabled: userLocRef.current.enabled,
      cancelModalOpen: cancelModalOpenRef.current,
    });
    if (deferred) return;

    reloadingAppRef.current = true;
    try {
      sessionStorage.setItem(AUTO_RELOAD_STORAGE_KEY, reloadKey);
    } catch {
      // ignore
    }
    window.location.reload();
  }, []);

  const queueAppUpdateIfNew = useCallback(
    (payload: AppUpdateReadyPayload | null | undefined, livePush = false) => {
      let lastReloadKey: string | null = null;
      try {
        lastReloadKey = sessionStorage.getItem(AUTO_RELOAD_STORAGE_KEY);
      } catch {
        // ignore
      }
      const currentAppVersion =
        typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : null;
      if (
        !shouldQueueAppUpdate(payload, {
          currentAppVersion,
          bootServerNowMs: bootServerNowRef.current,
          pageBootAtMs: pageBootAtRef.current,
          lastReloadKey,
          livePush,
        }) ||
        !payload
      ) {
        return;
      }
      pendingAppUpdateRef.current = payload;
      setPendingAppUpdate(payload);
      tryExecutePendingAutoReload();
    },
    [tryExecutePendingAutoReload]
  );

  const requestWakeLock = useCallback(async () => {
    // Guard against concurrent requests: without a pending flag two calls
    // can both pass the null check, and the second sentinel overwrites the
    // first (leaking it, and its release handler then clears the newer one).
    if (wakeLockRef.current || wakeLockPendingRef.current) return;
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    wakeLockPendingRef.current = true;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (wakeLockRef.current) {
        // Another sentinel won meanwhile; release this duplicate.
        void sentinel.release().catch(() => {});
        return;
      }
      wakeLockRef.current = sentinel;
      sentinel.addEventListener("release", () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null;
        }
      });
    } catch {
      // ignore unsupported or rejected wakeLock
    } finally {
      wakeLockPendingRef.current = false;
    }
  }, []);

  const playSound = useCallback((slotKey: SoundSlotKey, forceTest = false) => {
    soundCtrlRef.current.play(
      slotKey,
      soundPrefsRef.current,
      soundFilesRef.current,
      forceTest,
      () => setStatusText("音声再生には画面を一度クリックしてください")
    );
  }, []);

  const playNotificationSound = useCallback(
    (
      slotKey: SoundSlotKey,
      maxScale?: unknown,
      tsunamiText?: unknown,
      defaultTtsText?: string,
      options?: { interrupt?: boolean }
    ) => {
      playDetailedNotification({
        slotKey,
        maxScale,
        tsunamiText,
        defaultTtsText,
        prefs: soundPrefsRef.current,
        files: soundFilesRef.current,
        soundCtrl: soundCtrlRef.current,
        forceTest: false,
        replaySpeed: replaySpeedRef.current,
        interrupt: options?.interrupt,
      });
    },
    []
  );

  const handleToggleSoundTtsUnset = useCallback((tts: boolean) => {
    const next = { ...soundPrefsRef.current, ttsUnset: tts };
    setSoundPrefs(next);
    soundPrefsRef.current = next;
    saveSoundPrefs(next);
  }, []);

  const clearCancelState = useCallback(() => {
    mapRef.current?.setLandCancelled(false);
    setCancelModalOpen(false);
    setTsunamiNoticeText("");
  }, []);

  const setActiveEewHypoState = useCallback(
    (
      h: QuakeHypocenter | null | undefined,
      maxScale: number | null,
      originTime: string,
      replay: boolean,
      isAssumption = false,
      areas?: QuakeEvent["areas"]
    ) => {
      const lat = n(h?.latitude);
      const lon = n(h?.longitude);
      if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        const next: ActiveEewHypoState = {
          name: h?.name || "震源地",
          latitude: lat,
          longitude: lon,
          depth: Math.max(0, n(h?.depth) ?? 10),
          magnitude: n(h?.magnitude) ?? null,
          maxScale: maxScale ?? null,
          originTime,
          replay,
          isAssumption,
          areas,
        };
        currentEewHypoRef.current = next;
        setCurrentEewHypo(next);
      } else {
        currentEewHypoRef.current = null;
        setCurrentEewHypo(null);
      }
    },
    []
  );

  const focusLatest = useCallback((data?: QuakeEvent | null) => {
    if (!autoFollowRef.current) return;
    const h = data?.earthquake?.hypocenter;
    const lat = n(h?.latitude);
    const lon = n(h?.longitude);
    if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      mapRef.current?.flyTo(lat, lon, 6.0, 1.0);
    }
  }, []);

  const displayEarthquake = useCallback(
    (
      data: QuakeEvent,
      fit = false,
      keepWaves = false,
      options?: { incremental?: boolean; preserveZoom?: boolean; preservePopup?: boolean }
    ) => {
      if (!data?.earthquake) return;
      const incremental = Boolean(options?.incremental);
      const preserveZoom = Boolean(options?.preserveZoom);
      const preservePopup = Boolean(options?.preservePopup);
      clearCancelState();
      if (!data.test && replayTestHoldRef.current) {
        replayActiveRef.current = false;
        setReplayActive((prev) => (prev ? false : prev));
        replayTestHoldRef.current = false;
        mapRef.current?.clearWaves(true);
      }

      if (!incremental) {
        mapRef.current?.clearEventMarkers(keepWaves, true, preservePopup);
      }
      selectedRef.current = data;
      setSelected(data);

      const issueType = data.issue?.type;
      const now = Date.now();
      const hasActiveLiveEew =
        Array.from(liveEewTracksRef.current.values()).some((t) => !t.cancelled && now < t.expiresAt) ||
        Boolean(
          activeLiveEewTrackRef.current &&
            !activeLiveEewTrackRef.current.cancelled &&
            now < liveEEWUntilRef.current
        );
      if (issueType !== "EEW" && (!data.test || !currentEewHypoRef.current || currentEewHypoRef.current.replay)) {
        currentEewHypoRef.current = null;
        setCurrentEewHypo((prev) => (prev === null ? prev : null));
        if (!hasActiveLiveEew && !incremental) {
          mapRef.current?.clearWaves();
          autoFollowPausedRef.current = false;
          setAutoFollowPaused((prev) => (prev ? false : prev));
          optimizedEewGroupRef.current = null;
        }
      }

      const rawPromptPoints =
        issueType === "ScalePrompt"
          ? Array.isArray(data.points)
            ? data.points
            : Array.isArray(data.areas)
              ? data.areas
              : []
          : issueType === "Destination"
            ? Array.isArray(data.points) && data.points.length > 0
              ? data.points
              : (() => {
                  const sib = historyRef.current.find(
                    (h) =>
                      h.issue?.type === "ScalePrompt" &&
                      areConfirmedSiblingReports(h, data) &&
                      ((Array.isArray(h.points) && h.points.length > 0) ||
                        (Array.isArray(h.areas) && h.areas.length > 0))
                  );
                  return Array.isArray(sib?.points) && sib.points.length > 0
                    ? sib.points
                    : Array.isArray(sib?.areas)
                      ? sib.areas
                      : [];
                })()
            : [];

      if (issueType === "ScalePrompt" || (issueType === "Destination" && rawPromptPoints.length > 0)) {
        const resolvedPromptPoints = rawPromptPoints.map((pt: any) => {
          if (!pt || typeof pt !== "object") return pt;
          const rawLat = n(pt.latitude ?? pt.lat);
          const rawLon = n(pt.longitude ?? pt.lon ?? pt.lng);
          if (rawLat !== null && rawLon !== null && Math.abs(rawLat) <= 90 && Math.abs(rawLon) <= 180) {
            return pt;
          }
          const areaFallback = resolveJmaAreaCentroid(
            pt.areaCode ?? pt.code,
            pt.addr ?? pt.name ?? pt.area ?? pt.region,
            pt.pref
          );
          if (!areaFallback) return pt;
          return {
            ...pt,
            areaCode: pt.areaCode || pt.code || areaFallback.code,
            pref: pt.pref || areaFallback.pref,
            latitude: areaFallback.lat,
            longitude: areaFallback.lon,
          };
        });
        replayActiveRef.current = false;
        setReplayActive((prev) => (prev ? false : prev));
        if (!incremental) {
          mapRef.current?.clearWaves(true);
        }
        const related = findRelatedQuakeInfo(data, historyRef.current, eewEntriesRef.current);
        const count =
          mapRef.current?.renderPromptMarkers(
            resolvedPromptPoints,
            data.earthquake.hypocenter || {},
            stationRegistryRef.current,
            showAreaMarkersRef.current,
            { incremental, preservePopup }
          ) || 0;
        setLayoutMode("prompt");
        setPointPrecisionLabel(
          issueType === "Destination"
            ? data.receivedVia
              ? `${data.receivedVia} · 震源情報 ${count}区域`
              : `震源情報 ${count}区域`
            : data.receivedVia
              ? `${data.receivedVia} · ${count}区域`
              : `震度速報 ${count}区域`
        );
        if (
          related.hypoSourceKind === "confirmed" &&
          related.hasHypo &&
          related.latitude !== null &&
          related.longitude !== null &&
          Math.abs(related.latitude) <= 90 &&
          Math.abs(related.longitude) <= 180
        ) {
          mapRef.current?.setEpicenter(
            related.latitude,
            related.longitude,
            related.hypoName || "震源地"
          );
        } else if (!incremental) {
          mapRef.current?.setEpicenter(null, null);
        }
        setStatusText(
          issueType === "Destination"
            ? `${related.hasHypo ? related.hypoName : "震源情報"} · 震度速報 ${count}区域 (${data.receivedVia || "リアルタイム"})`
            : `震度速報 ${count}区域 (${data.receivedVia || "リアルタイム"})`
        );
        if (!preserveZoom && autoFollowRef.current && !autoFollowPausedRef.current) {
          if (rawPromptPoints.length > 0 && count > 0) {
            scheduleCameraMove(() =>
              mapRef.current?.fitOrExpandPromptView({ isFollowup: incremental })
            );
          } else if (!incremental) {
            scheduleCameraMove(() => mapRef.current?.flyTo(36.5, 137.5, 5.1, 1.0));
          }
        }
        return;
      }

      const related = findRelatedQuakeInfo(data, historyRef.current, eewEntriesRef.current);
      const h = data.earthquake.hypocenter || {};
      const lat = n(h.latitude ?? related.latitude);
      const lon = n(h.longitude ?? related.longitude);
      const hypoDisplayName =
        h.name && !h.name.includes("調査中") && !h.name.includes("震源情報")
          ? h.name
          : related.hasHypo
            ? related.hypoName
            : h.name || "震源地";

      const hasValidLatLon = lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
      if (hasValidLatLon) {
        mapRef.current?.setEpicenter(lat, lon, hypoDisplayName);
      } else if (!incremental) {
        mapRef.current?.setEpicenter(null, null);
      }

      const points =
        Array.isArray(data.points) && data.points.length > 0
          ? data.points
          : [];
      const stationPoints = points.filter((p: any) => !p?.isArea);
      let totalRendered = 0;
      let exactCount = 0;
      if (stationPoints.length > 0) {
        const res = mapRef.current?.renderStationPoints(stationPoints, stationRegistryRef.current, {
          incremental,
          preservePopup,
        });
        totalRendered = res?.total || 0;
        exactCount = res?.exact || 0;
      } else if (points.length > 0) {
        totalRendered =
          mapRef.current?.renderPromptMarkers(
            points,
            data.earthquake.hypocenter || {},
            stationRegistryRef.current,
            showAreaMarkersRef.current,
            { incremental, preservePopup }
          ) || 0;
      } else if (!incremental) {
        mapRef.current?.clearIntensity();
      }

      if (lat !== null && lon !== null && recentEnough(data) && issueType === "EEW") {
        mapRef.current?.addWave(
          idOf(data),
          lat,
          lon,
          n(h.depth) ?? 10,
          data.earthquake.originTime || data.earthquake.time || data.time,
          false
        );
      }

      const isDetail =
        issueType === "DetailScale" ||
        issueType === "Destination" ||
        (!data.test && issueType !== "EEW" && stationPoints.length > 0);
      if (isDetail) {
        setLayoutMode("detail");
      } else {
        setIntensityTagLabel(
          data.test || issueType === "EEW" ? "予測震度" : "地震の詳しい情報"
        );
        setLayoutMode("eew");
      }

      if (stationPoints.length > 0) {
        setPointPrecisionLabel(
          `${data.receivedVia ? data.receivedVia + " · " : ""}${totalRendered}地点（精密座標 ${exactCount}/${totalRendered}）`
        );
      } else if (points.length > 0) {
        setPointPrecisionLabel(
          `${data.receivedVia ? data.receivedVia + " · " : ""}${totalRendered}区域`
        );
      } else {
        setPointPrecisionLabel(data.receivedVia || "");
      }

      setStatusText(
        (h.name || "地震情報") + (points.length ? ` 全${totalRendered}観測点表示` : "")
      );

      if (!incremental && hasValidLatLon && fit && !preserveZoom && autoFollowRef.current) {
        scheduleCameraMove(() => mapRef.current?.flyTo(lat, lon, 6.2, 1.0));
      }
    },
    [clearCancelState, scheduleCameraMove]
  );

  const triggerCancelTest = useCallback(
    (
      event: PastEvent | null = null,
      eewData: QuakeEvent | null = null,
      preserveOtherLiveWaves = false
    ) => {
      clearPastEewSequence();
      soundCtrlRef.current.stop({ clearTsunami: true });
      const curRun = historicalRunRef.current;
      resetHistoricalRunState({
        event: event || curRun.event,
        index: curRun.index,
        phase: "cancelled",
      });
      const nextRun = historicalRunRef.current;
      setHistoricalRunState({
        event: nextRun.event,
        index: nextRun.index,
        phase: nextRun.phase,
        paused: false,
      });
      setReplayHealthIssues([]);

      const survivingTrack = preserveOtherLiveWaves ? activeLiveEewTrackRef.current : null;
      if (!survivingTrack) {
        currentEewHypoRef.current = null;
        setCurrentEewHypo(null);
      }
      autoFollowPausedRef.current = false;
      setAutoFollowPaused(false);
      optimizedEewGroupRef.current = survivingTrack ? survivingTrack.groupKey : null;

      if (eewData) {
        const h = eewData.earthquake?.hypocenter || {};
        const fake: QuakeEvent = {
          id: eewData.id,
          time: eewData.time,
          test: true,
          isWarn: eewData.isWarn,
          isFinal: eewData.isFinal ?? eewData.issue?.isFinal,
          cancelled: true,
          issue: {
            type: "EEW",
            time: eewData.issue?.time,
            serial: eewData.serial ?? eewData.issue?.serial ?? eewData.issue?.report,
            isFinal: eewData.isFinal ?? eewData.issue?.isFinal,
          },
          earthquake: {
            time: eewData.earthquake?.originTime || eewData.time,
            maxScale: eewMaxScale(eewData),
            hypocenter: h,
          },
        };
        selectedRef.current = fake;
        setSelected(fake);
        setLayoutMode("eew");
        setIntensityTagLabel("予測震度");
      }

      replayActiveRef.current = false;
      setReplayActive(false);
      mapRef.current?.clearIntensity();
      mapRef.current?.clearEventMarkers(false, preserveOtherLiveWaves || !eewData);
      if (survivingTrack) {
        const snap = survivingTrack.eventSnapshot;
        if (snap) {
          const sh = snap.earthquake?.hypocenter || {};
          const sLat = n(sh.latitude);
          const sLon = n(sh.longitude);
          const sOrigin =
            snap.earthquake?.originTime || snap.earthquake?.time || snap.issue?.time || snap.time;
          if (sLat !== null && sLon !== null && Math.abs(sLat) <= 90 && Math.abs(sLon) <= 180) {
            mapRef.current?.setEpicenter(sLat, sLon, sh.name || "震源地");
            setActiveEewHypoState(
              sh,
              eewMaxScale(snap),
              sOrigin,
              false,
              Boolean(snap.isAssumption),
              snap.areas
            );
          }
        }
        mapRef.current?.setLandCancelled(false);
      } else {
        mapRef.current?.setLandCancelled(true);
      }
      setCancelModalOpen(true);
      setTsunamiNoticeText("念のため津波に注意して下さい");
      setStatusText("緊急地震速報は取り消されました");
      replayClockStore.set("EEW取消");
    },
    [clearPastEewSequence, setActiveEewHypoState]
  );

  const historicalBaseData = useCallback(
    (
      event: PastEvent,
      type: string,
      time = event.originTime,
      report: PastEventReport | null = null,
      points: QuakeEvent["points"] = [],
      panelPoints: QuakeEvent["panelPoints"] = null,
      overrides?: {
        hypocenter?: QuakeHypocenter | null;
        maxScale?: number;
        tsunamiNotice?: string;
      }
    ): QuakeEvent => {
      const h =
        overrides && "hypocenter" in overrides
          ? overrides.hypocenter || {}
          : report
            ? {
                name: event.name,
                latitude: report.latitude,
                longitude: report.longitude,
                depth: report.depth,
                magnitude: report.magnitude,
              }
            : {
                name: event.name,
                latitude: event.latitude,
                longitude: event.longitude,
                depth: event.depth,
                magnitude: event.magnitude,
              };
      const tsunami =
        overrides && overrides.tsunamiNotice !== undefined
          ? overrides.tsunamiNotice || undefined
          : event.tsunamiNotice || undefined;
      return {
        id: `HIST_${event.id}_${type}_${report?.serial || "final"}`,
        time: event.originTime,
        test: true,
        historical: true,
        receivedVia: "テストシナリオ",
        ...(report
          ? {
              isWarn: Boolean(report.warning),
              isFinal: Boolean(report.isFinal),
              ...(report.detectedStations !== undefined
                ? {
                    detectedStations: report.detectedStations,
                    isOnePoint: report.detectedStations === 1,
                  }
                : {}),
            }
          : {}),
        issue: {
          type,
          time,
          report: report?.serial,
          serial: report?.serial,
          isFinal: report ? Boolean(report.isFinal) : undefined,
        },
        earthquake: {
          time: event.originTime,
          maxScale: overrides?.maxScale ?? event.maxScale,
          tsunamiNotice: tsunami,
          hypocenter: h,
        },
        points,
        panelPoints,
      };
    },
    []
  );

  const historicalDetailStepRef = useRef<(stepIdx?: number) => void>(() => {});
  const historicalPromptStepRef = useRef<(stepIdx: number) => void>(() => {});
  const historicalDestinationStepRef = useRef<() => void>(() => {});

  const scheduleHistoricalPhaseTimer = useCallback(
    (labelBase: string, realDelayMs: number, onFire: () => void) => {
      const run = historicalRunRef.current;
      clearHistoricalTimers(run);
      const clampedRealMs = Math.max(0, realDelayMs);
      const speed = replaySpeedRef.current > 0 ? replaySpeedRef.current : 1;
      run.promptRemainingMs = clampedRealMs;
      run.promptTimerStartedAt = Date.now();
      run.phaseTimerSpeed = speed;
      run.phaseClockLabel = labelBase;
      run.phaseOnAdvance = onFire;
      const wallDelayMs = computeScaledPhaseDelayMs(clampedRealMs, speed, 120);
      if (clampedRealMs >= 3000) {
        replayClockStore.set(`${labelBase} ${Math.ceil(wallDelayMs / 1000)}s`);
        run.promptInterval = setInterval(() => {
          const cur = historicalRunRef.current;
          if (!cur.event || cur.paused) return;
          const curSpeed = replaySpeedRef.current > 0 ? replaySpeedRef.current : 1;
          const remainReal = recomputeRemainingRealMs(
            cur.promptRemainingMs,
            cur.promptTimerStartedAt,
            cur.phaseTimerSpeed,
            Date.now()
          );
          const remainWallSec = Math.max(0, Math.ceil(remainReal / curSpeed / 1000));
          replayClockStore.set(`${labelBase} ${remainWallSec}s`);
        }, 250);
      } else {
        replayClockStore.set(labelBase);
      }
      run.timer = setTimeout(() => {
        const cur = historicalRunRef.current;
        clearHistoricalTimers(cur);
        cur.phaseOnAdvance = null;
        onFire();
      }, wallDelayMs);
    },
    [clearHistoricalTimers]
  );

  const historicalDetailStep = useCallback(
    (stepIdx = 0) => {
      const run = historicalRunRef.current;
      const event = run.event;
      if (!event || run.paused) return;
      clearHistoricalTimers(run);

      run.phase = "detail";
      run.detailStep = stepIdx;
      mapRef.current?.clearWaves(true);
      const built = buildTestDetailPoints(
        event,
        stationRegistryRef.current.list,
        mapRef.current?.getEewGrid() || [],
        stepIdx
      );
      const detailRep = event.detailScaleReports?.[stepIdx];
      const nextMaxScale = detailRep?.maxScale ?? event.maxScale;
      const nextTsunami = detailRep?.tsunamiNotice ?? event.tsunamiNotice ?? "";
      const data = historicalBaseData(
        event,
        "DetailScale",
        detailRep?.time || event.originTime,
        null,
        built.points,
        built.panelPoints,
        detailRep
          ? {
              maxScale: detailRep.maxScale,
              tsunamiNotice: detailRep.tsunamiNotice ?? event.tsunamiNotice,
            }
          : undefined
      );
      const isFollowup = stepIdx > 0;
      displayEarthquake(data, false, false, {
        incremental: isFollowup,
        preserveZoom: isFollowup,
      });
      const curDetailScale = scaleValue(nextMaxScale);
      const detailScaleChanged =
        curDetailScale !== null && curDetailScale !== run.lastDetailMaxScale;
      const detailTsunamiEscalated = Boolean(
        nextTsunami && nextTsunami !== run.lastDetailTsunami && !nextTsunami.includes("調査中")
      );
            if (!isFollowup) {
        soundCtrlRef.current.stop();
        playNotificationSound(
          "detailScale",
          nextMaxScale,
          "",
          "各地の震度情報が発表されました",
          { interrupt: true }
        );
        mapRef.current?.fitBoundsToPlots();
      } else if (detailScaleChanged) {
        playNotificationSound(
          "detailScale",
          nextMaxScale,
          "",
          "各地の震度情報が更新されました"
        );
      }

      if (curDetailScale !== null) run.lastDetailMaxScale = curDetailScale;
      if (nextTsunami) run.lastDetailTsunami = nextTsunami;
      const baseClockLabel = `震度詳報 ${built.points.length}地点`;

      const hasMoreDetail = Boolean(
        event.detailScaleReports && stepIdx + 1 < event.detailScaleReports.length
      );
      if (hasMoreDetail) {
        const realDelayMs = computeHistoricalPhaseDelayMs(event, "detail", stepIdx);
        run.detailStep = stepIdx + 1;
        scheduleHistoricalPhaseTimer(baseClockLabel, realDelayMs, () => {
          historicalDetailStepRef.current(stepIdx + 1);
        });
        setIsPaused(false);
        setHistoricalRunState({
          event,
          index: run.index,
          phase: "detail",
          paused: false,
        });
      } else {
        replayClockStore.set(baseClockLabel);
        run.phase = "done";
        run.timer = null;
        run.promptRemainingMs = 0;
        run.promptTimerStartedAt = 0;
        setIsPaused(false);
        setHistoricalRunState({
          event,
          index: run.index,
          phase: "done",
          paused: false,
        });
      }
    },
    [clearHistoricalTimers, displayEarthquake, historicalBaseData, playNotificationSound, scheduleHistoricalPhaseTimer]
  );
  historicalDetailStepRef.current = historicalDetailStep;

   const runHistoricalDestinationStep = useCallback(() => {
    const run = historicalRunRef.current;
    const event = run.event;
    if (!event || run.paused) return;
    clearHistoricalTimers(run);
    run.phase = "dest";

    const prevSelected = selectedRef.current;
    const promptReports = event.scalePromptReports || [];
    const lastPrompt = promptReports.length > 0 ? promptReports[promptReports.length - 1] : null;
    const inheritedPromptPoints: QuakePoint[] =
      prevSelected?.issue?.type === "ScalePrompt" &&
      Array.isArray(prevSelected.points) &&
      prevSelected.points.length > 0
        ? prevSelected.points
        : lastPrompt
          ? lastPrompt.points.map((pt) => {
              const rawLat = n(pt.latitude);
              const rawLon = n(pt.longitude);
              const fallback =
                rawLat !== null && rawLon !== null
                  ? null
                  : resolveJmaAreaCentroid(pt.areaCode, pt.addr, pt.pref);
              return {
                areaCode: pt.areaCode || fallback?.code,
                addr: pt.addr,
                pref: pt.pref || fallback?.pref,
                scale: pt.scale,
                latitude: rawLat ?? fallback?.lat ?? null,
                longitude: rawLon ?? fallback?.lon ?? null,
                isArea: true,
              };
            })
          : event.observations
              .map(([latitude, longitude, scale, addr]) => ({
                latitude,
                longitude,
                scale,
                addr,
                isArea: true,
              }))
              .filter((p) => p.scale >= 30);

    const destTsunami = event.destinationTsunamiNotice ?? event.tsunamiNotice ?? "";
    displayEarthquake(
      historicalBaseData(
        event,
        "Destination",
        event.destinationTime || event.originTime,
        null,
        inheritedPromptPoints.length
          ? inheritedPromptPoints
          : [
              {
                addr: event.name,
                scale: event.maxScale,
                latitude: event.latitude,
                longitude: event.longitude,
                isArea: true,
              },
            ],
        null,
        {
          hypocenter: {
            name: event.label || event.name,
            latitude: event.latitude,
            longitude: event.longitude,
            depth: event.depth,
            magnitude: event.magnitude,
          },
          maxScale: event.maxScale,
          tsunamiNotice: destTsunami,
        }
      ),
      false,
      false,
      { incremental: true, preserveZoom: true }
    );
    soundCtrlRef.current.stop();
    playNotificationSound("destination", event.maxScale, destTsunami, "震源情報が発表されました");
    if (destTsunami) run.lastPromptTsunami = destTsunami;
    setHistoricalRunState({
      event,
      index: run.index,
      phase: "dest",
      paused: false,
    });
    const realDelayMs = computeHistoricalPhaseDelayMs(event, "dest", 0);
    scheduleHistoricalPhaseTimer("震源情報", realDelayMs, () => {
      historicalDetailStepRef.current(0);
    });
  }, [clearHistoricalTimers, displayEarthquake, historicalBaseData, playNotificationSound, scheduleHistoricalPhaseTimer]);
  historicalDestinationStepRef.current = runHistoricalDestinationStep;

  const runHistoricalPromptStep = useCallback(
    (stepIdx: number) => {
      const run = historicalRunRef.current;
      const event = run.event;
      if (!event || run.paused) return;
      clearHistoricalTimers(run);
      run.phase = "prompt";

      const promptReports = event.scalePromptReports || [];
      if (promptReports.length > 0 && stepIdx < promptReports.length) {
        const pr = promptReports[stepIdx];
        const pts: QuakePoint[] = pr.points.map((pt) => {
          const rawLat = n(pt.latitude);
          const rawLon = n(pt.longitude);
          const fallback =
            rawLat !== null && rawLon !== null
              ? null
              : resolveJmaAreaCentroid(pt.areaCode, pt.addr, pt.pref);
          return {
            areaCode: pt.areaCode || fallback?.code,
            addr: pt.addr,
            pref: pt.pref || fallback?.pref,
            scale: pt.scale,
            latitude: rawLat ?? fallback?.lat ?? null,
            longitude: rawLon ?? fallback?.lon ?? null,
            isArea: true,
          };
        });
        const hypoOverride: QuakeHypocenter = pr.hypocenter
          ? pr.hypocenter
          : { name: "震源調査中", latitude: null, longitude: null, depth: null, magnitude: null };
        const isFollowup = stepIdx > 0;
        const curTsunami = pr.tsunamiNotice ?? "";
        displayEarthquake(
          historicalBaseData(event, "ScalePrompt", pr.time, null, pts, null, {
            hypocenter: hypoOverride,
            maxScale: pr.maxScale,
            tsunamiNotice: curTsunami,
          }),
          false,
          false,
          { incremental: isFollowup }
        );
        const curPromptScale = scaleValue(pr.maxScale);
        const scaleChanged =
          curPromptScale !== null && curPromptScale !== run.lastPromptMaxScale;
        const tsunamiEscalated =
          Boolean(curTsunami) &&
          curTsunami !== run.lastPromptTsunami &&
          !curTsunami.includes("調査中");
        if (!isFollowup) {
          soundCtrlRef.current.stop();
          playScalePromptNotification({
            maxScale: pr.maxScale,
            tsunamiText: curTsunami,
            prefs: soundPrefsRef.current,
            files: soundFilesRef.current,
            soundCtrl: soundCtrlRef.current,
            replaySpeed: replaySpeedRef.current,
          });
        } else if (scaleChanged) {
          playScalePromptNotification({
            maxScale: pr.maxScale,
            tsunamiText: tsunamiEscalated ? curTsunami : "",
            prefs: soundPrefsRef.current,
            files: soundFilesRef.current,
            soundCtrl: soundCtrlRef.current,
            replaySpeed: replaySpeedRef.current,
          });
        }
        if (curPromptScale !== null) run.lastPromptMaxScale = curPromptScale;
        if (curTsunami) run.lastPromptTsunami = curTsunami;
        const clockBase = promptReports.length > 1 ? `震度速報 第${stepIdx + 1}報` : "震度速報";
        setHistoricalRunState({
          event,
          index: run.index,
          phase: "prompt",
          paused: false,
        });
        const realDelayMs = computeHistoricalPhaseDelayMs(event, "prompt", stepIdx);
        run.promptStep = stepIdx + 1;
        if (stepIdx + 1 < promptReports.length) {
          scheduleHistoricalPhaseTimer(clockBase, realDelayMs, () => {
            historicalPromptStepRef.current(stepIdx + 1);
          });
        } else {
          scheduleHistoricalPhaseTimer(clockBase, realDelayMs, () => {
            historicalDestinationStepRef.current();
          });
        }
        return;
      }

      const pts = event.observations
        .map(([latitude, longitude, scale, addr]) => ({
          latitude,
          longitude,
          scale,
          addr,
          isArea: true,
        }))
        .filter((p) => p.scale >= 30);
      displayEarthquake(
        historicalBaseData(
          event,
          "ScalePrompt",
          event.originTime,
          null,
          pts.length
            ? pts
            : [
                {
                  addr: event.name,
                  scale: event.maxScale,
                  latitude: event.latitude,
                  longitude: event.longitude,
                  isArea: true,
                },
              ],
          null,
          {
            hypocenter: {
              name: "震源調査中",
              latitude: null,
              longitude: null,
              depth: null,
              magnitude: null,
            },
            maxScale: event.maxScale,
            tsunamiNotice: "",
          }
        ),
        false
      );
      soundCtrlRef.current.stop();
      playScalePromptNotification({
        maxScale: event.maxScale,
        tsunamiText: event.tsunamiNotice,
        prefs: soundPrefsRef.current,
        files: soundFilesRef.current,
        soundCtrl: soundCtrlRef.current,
        replaySpeed: replaySpeedRef.current,
      });
      const curFallbackScale = scaleValue(event.maxScale);
      if (curFallbackScale !== null) run.lastPromptMaxScale = curFallbackScale;
      if (event.tsunamiNotice) run.lastPromptTsunami = event.tsunamiNotice;
      setHistoricalRunState({
        event,
        index: run.index,
        phase: "prompt",
        paused: false,
      });
      run.promptStep = 1;
      const realDelayMs = computeHistoricalPhaseDelayMs(event, "prompt", 0);
      scheduleHistoricalPhaseTimer("震度速報", realDelayMs, () => {
        historicalDestinationStepRef.current();
      });
    },
    [clearHistoricalTimers, displayEarthquake, historicalBaseData, scheduleHistoricalPhaseTimer]
  );
  historicalPromptStepRef.current = runHistoricalPromptStep;

  const transitionHistoricalToPrompt = useCallback(
    (event: PastEvent) => {
      const run = historicalRunRef.current;
      if (!run.event || run.event.id !== event.id || run.paused) return;
      clearHistoricalTimers(run);
      run.phase = "prompt";
      run.promptStep = 0;
      replayActiveRef.current = false;
      setReplayActive(false);
      mapRef.current?.clearWaves(true);
      runHistoricalPromptStep(0);
    },
    [clearHistoricalTimers, runHistoricalPromptStep]
  );

  const emitHistoricalEewReport = useCallback(
    (event: PastEvent, report: PastEventReport, skipOptimize = false) => {
      const data = historicalBaseData(event, "EEW", report.time, report);
      if (data.earthquake) data.earthquake.maxScale = report.maxScale;
      displayEarthquake(data, false, true);
      mapRef.current?.addWave(
        `HIST_WAVE_${event.id}`,
        event.latitude,
        event.longitude,
        event.depth,
        event.originTime,
        true,
        replayElapsedRef.current
      );
      setActiveEewHypoState(
        data.earthquake?.hypocenter,
        report.maxScale,
        event.originTime,
        true,
        false,
        report.areas
      );

      const reportAnomalies = [
        ...detectPastEventAnomalies(event),
        ...detectHypocenterAnomalies({
          lat: n(report.latitude),
          lon: n(report.longitude),
          depth: n(report.depth),
          magnitude: n(report.magnitude),
          originTime: event.originTime,
          isReplay: true,
        }),
      ];
      const uniq = reportAnomalies.filter(
        (x, i, arr) => arr.findIndex((y) => y.code === x.code) === i
      );
      setEventAnomalies(uniq);

      if (!testEewSoundStateRef.current.started) {
        testEewSoundStateRef.current.started = true;
        testEewSoundStateRef.current.warned = Boolean(report.warning);
        playSound(report.warning ? "eewWarn" : "eewForecast");
      } else if (!testEewSoundStateRef.current.warned && report.warning) {
        testEewSoundStateRef.current.warned = true;
        playSound("eewWarn");
      } else {
        playSound("eewUpdate");
      }

      if (event.tsunamiNotice && event.cancelTest) {
        setTsunamiNoticeText(event.tsunamiNotice);
      }

      const rLabel = reportLabelOf({ serial: report.serial, isFinal: report.isFinal, cancelled: false });
      setIntensityTagLabel("予測震度");
      const trainingAreas = buildTrainingEewAreas(
        data.earthquake?.hypocenter,
        report.maxScale,
        report.areas || [],
        { stationList: stationRegistryRef.current.list }
      );
      const count =
        mapRef.current?.renderEewZones(
          trainingAreas,
          data.earthquake?.hypocenter,
          report.maxScale,
          true,
          stationRegistryRef.current,
          { training: true }
        ) || 0;
      setPointPrecisionLabel(`訓練シミュレーション ${count}区域`);
      setStatusText(`${event.label} ${rLabel} (${count}点)`);
      replayClockStore.set(rLabel);

      if (
        !skipOptimize &&
        !event.cancelTest &&
        autoFollowRef.current &&
        !autoFollowPausedRef.current &&
        Number.isFinite(report.latitude) &&
        Number.isFinite(report.longitude)
      ) {
        const repKey = `HIST_${event.id}`;
        const isInitialOpt = optimizedEewGroupRef.current !== repKey;
        optimizedEewGroupRef.current = repKey;
        const pf = travelWaveFront(event.depth, report.elapsed, "P");
        const sf = travelWaveFront(event.depth, report.elapsed, "S");
        const waveRadiusKm = Math.max(pf?.radiusKm ?? 0, sf?.radiusKm ?? 0) || null;
        mapRef.current?.optimizeEewView({
          lat: report.latitude,
          lon: report.longitude,
          isInitial: isInitialOpt,
          waveRadiusKm,
        });
      }
    },
    [displayEarthquake, historicalBaseData, playSound, setActiveEewHypoState]
  );

  const restoreLiveMonitorScreen = useCallback(
    (options?: { preserveTsunamiSoundCache?: boolean }) => {
    if (!options?.preserveTsunamiSoundCache) {
      resetTsunamiSoundCache();
    }
    const now = Date.now();
    let maxExpiresAt = 0;
    let fallbackTrack: (typeof activeLiveEewTrackRef.current) = null;
    for (const [k, t] of liveEewTracksRef.current.entries()) {
      const matchedEntry = eewEntriesRef.current.find((x) => x.groupKey === t.groupKey);
      if (t.cancelled || matchedEntry?.data?.cancelled || now >= t.expiresAt) {
        liveEewTracksRef.current.delete(k);
        continue;
      }
      if (t.expiresAt > maxExpiresAt) maxExpiresAt = t.expiresAt;
      if (!fallbackTrack || t.lastUpdateAt > fallbackTrack.lastUpdateAt) {
        fallbackTrack = t;
      }
    }
    const prevTrack = activeLiveEewTrackRef.current;
    const liveTrack =
      prevTrack && liveEewTracksRef.current.has(prevTrack.groupKey)
        ? liveEewTracksRef.current.get(prevTrack.groupKey)!
        : fallbackTrack;
    activeLiveEewTrackRef.current = liveTrack;
    liveEEWUntilRef.current = maxExpiresAt;
    activeEewMetaRef.current = liveTrack
      ? { originMs: liveTrack.originMs, receivedAt: liveTrack.lastUpdateAt }
      : null;

    const liveEntry =
      liveTrack && liveTrack.eventSnapshot
        ? eewEntriesRef.current.find((x) => x.groupKey === liveTrack.groupKey) || {
            key: liveTrack.waveId,
            groupKey: liveTrack.groupKey,
            canonicalKey: liveTrack.canonicalKey,
            serial: String(liveTrack.serialNum || liveTrack.eventSnapshot.issue?.serial || ""),
            serialNum: liveTrack.serialNum,
            source: (liveTrack.eventSnapshot.source as EewEntry["source"]) || "P2P",
            receivedAt: liveTrack.lastUpdateAt,
            isWarn: Boolean(liveTrack.eventSnapshot.isWarn),
            isFinal: liveTrack.isFinal,
            time: liveTrack.eventSnapshot.issue?.time || liveTrack.eventSnapshot.time || "",
            label: liveTrack.eventSnapshot.earthquake?.hypocenter?.name || "震源地",
            scale: eewMaxScale(liveTrack.eventSnapshot),
            data: liveTrack.eventSnapshot,
            conflicts: liveTrack.eventSnapshot.conflicts,
          }
        : null;

    if (liveEntry && liveEntry.data) {
      mapRef.current?.clearWaves(true);
      mapRef.current?.clearEventMarkers(true, true);
      mapRef.current?.clearIntensity();
      const d = liveEntry.data;
      const h = d.earthquake?.hypocenter || {};
      const max = eewMaxScale(d);
      const isAssumption = Boolean(
        d.isAssumption ||
          (d as any).earthquake?.condition?.includes?.("仮定") ||
          (n(h.magnitude) !== null && n(h.magnitude)! <= 1.0 && max >= 30)
      );
      const safeMag =
        isAssumption && n(h.magnitude) !== null && n(h.magnitude)! <= 1.0
          ? null
          : n(h.magnitude);
      const effectiveH = { ...h, magnitude: safeMag };
      const eventOrigin =
        d.earthquake?.originTime || d.earthquake?.time || d.issue?.time || liveEntry.time;
      const waveId = "EEW_" + liveEntry.groupKey;
      const fake: QuakeEvent = {
        id: waveId,
        canonicalKey: liveEntry.canonicalKey,
        eventId: d.eventId || d.issue?.eventId,
        time: d.time,
        isAssumption,
        isOnePoint: Boolean(d.isOnePoint),
        detectedStations: d.detectedStations ?? null,
        receivedVia: liveEntry.source,
        conflicts: liveEntry.conflicts,
        isWarn: liveEntry.isWarn,
        isFinal: liveEntry.isFinal,
        issue: {
          type: "EEW",
          time: liveEntry.time,
          eventId: d.issue?.eventId,
          serial: liveEntry.serial,
          isFinal: liveEntry.isFinal,
        },
        earthquake: {
          time: eventOrigin,
          originTime: eventOrigin,
          maxScale: max,
          condition: (d as any).earthquake?.condition,
          hypocenter: effectiveH,
        },
      };
      selectedRef.current = fake;
      setSelected(fake);
      const matched =
        mapRef.current?.renderEewZones(
          d.areas || [],
          effectiveH,
          max,
          true,
          stationRegistryRef.current
        ) || 0;
      const lat = n(h.latitude);
      const lon = n(h.longitude);
      if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        mapRef.current?.setEpicenter(lat, lon, h.name || "震源地");
        mapRef.current?.addWave(waveId, lat, lon, n(h.depth) ?? 10, eventOrigin, false);
        setActiveEewHypoState(effectiveH, max, eventOrigin, false, isAssumption, d.areas);
      } else {
        const fallbackEew: QuakeEvent = {
          id: waveId,
          canonicalKey: liveEntry.canonicalKey,
          eventId: d.eventId || d.issue?.eventId,
          time: d.time,
          isAssumption,
          isOnePoint: Boolean(d.isOnePoint),
          detectedStations: d.detectedStations ?? null,
          receivedVia: liveEntry.source,
          conflicts: liveEntry.conflicts,
          isWarn: liveEntry.isWarn,
          isFinal: liveEntry.isFinal,
          issue: {
            type: "EEW",
            time: liveEntry.time,
            eventId: d.issue?.eventId,
            serial: liveEntry.serial,
            isFinal: liveEntry.isFinal,
          },
          earthquake: {
            time: eventOrigin,
            originTime: eventOrigin,
            maxScale: max,
            condition: (d as any).earthquake?.condition,
            hypocenter: { ...h, latitude: null, longitude: null, magnitude: safeMag },
          },
        };
        mapRef.current?.setEpicenter(null, null);
        selectedRef.current = fallbackEew;
        setSelected(fallbackEew);
        setActiveEewHypoState(null, null, "", false);
      }
      for (const otherTrack of liveEewTracksRef.current.values()) {
        if (otherTrack.groupKey === liveEntry.groupKey) continue;
        const oh = otherTrack.eventSnapshot?.earthquake?.hypocenter || {};
        const olat = n(oh.latitude);
        const olon = n(oh.longitude);
        if (olat !== null && olon !== null && Math.abs(olat) <= 90 && Math.abs(olon) <= 180) {
          const oOrigin =
            otherTrack.eventSnapshot?.earthquake?.originTime ||
            otherTrack.eventSnapshot?.earthquake?.time ||
            otherTrack.eventSnapshot?.issue?.time ||
            "";
          mapRef.current?.addWave(
            "EEW_" + otherTrack.groupKey,
            olat,
            olon,
            n(oh.depth) ?? 10,
            oOrigin,
            false
          );
        }
      }
      setIntensityTagLabel("予測震度");
      setLayoutMode("eew");
      setSelectedEewKey(d.id);
      setPointPrecisionLabel(`${liveEntry.source} 先着採用 · ${matched}地点`);
      const rLabel = reportLabelOf({
        serial: liveEntry.serial,
        isFinal: liveEntry.isFinal,
        cancelled: false,
      });
      setStatusText(
        `ライブEEW(${liveEntry.isWarn ? "警報" : "予報"}) ${rLabel} 復帰 [${liveEntry.source}]`
      );
      return;
    }

    liveEewTracksRef.current.clear();
    liveEEWUntilRef.current = 0;
    activeEewMetaRef.current = null;
    activeLiveEewTrackRef.current = null;
    currentEewHypoRef.current = null;
    setCurrentEewHypo(null);
    setSelectedEewKey((prev) => (prev === null ? prev : null));
    setEventAnomalies((prev) => (prev.length ? [] : prev));
    mapRef.current?.clearWaves(true);
    const latestConsolidated =
      consolidateConfirmedHistoryList(historyRef.current)[0] || historyRef.current[0];
    if (latestConsolidated) {
      selectedRef.current = null;
      displayEarthquake(latestConsolidated, false);
      const isPromptLayout =
        latestConsolidated.issue?.type === "ScalePrompt" ||
        (latestConsolidated.issue?.type === "Destination" &&
          ((Array.isArray(latestConsolidated.points) && latestConsolidated.points.length > 0) ||
            (Array.isArray(latestConsolidated.areas) && latestConsolidated.areas.length > 0)));
      if (!isPromptLayout) {
        scheduleCameraMove(() => focusLatest(latestConsolidated));
      }
    } else {
      selectedRef.current = null;
      setSelected(null);
      mapRef.current?.clearEventMarkers(false);
      setStatusText(
        "リアルタイム監視中 " +
          new Date().toLocaleTimeString("ja-JP", {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })
      );
    }
    },
    [displayEarthquake, focusLatest, scheduleCameraMove, setActiveEewHypoState]
  );

  const finishPastEewReplayToLive = useCallback(
    (expectedRunId: number) => {
      const seq = pastEewRunRef.current;
      if (seq.runId !== expectedRunId) return;
      clearPastEewSequence();
      replayActiveRef.current = false;
      setReplayActive(false);
      replayTestHoldRef.current = false;
      replayElapsedRef.current = 0;
      setIsPaused((prev) => (prev ? false : prev));
      setSelectedEewKey((prev) => (prev === null ? prev : null));
      setEventAnomalies((prev) => (prev.length ? [] : prev));
      currentEewHypoRef.current = null;
      setCurrentEewHypo(null);
      mapRef.current?.clearWaves(true);
      mapRef.current?.clearIntensity();
      setFollowLatest(true);
      followLatestRef.current = true;
      replayClockStore.set("ライブ監視中");
      restoreLiveMonitorScreen();
    },
    [clearPastEewSequence, restoreLiveMonitorScreen]
  );

  const schedulePastEewPhaseTimer = useCallback(
    (
      expectedRunId: number,
      phase: "waiting_prompt" | "prompt" | "dest" | "detail",
      clockPrefix: string,
      realDelayMs: number,
      onAdvance: (runId: number) => void
    ) => {
      const seq = pastEewRunRef.current;
      if (!seq.active || seq.runId !== expectedRunId) return;
      if (seq.timer) {
        clearTimeout(seq.timer);
        seq.timer = null;
      }
      if (seq.promptInterval) {
        clearInterval(seq.promptInterval);
        seq.promptInterval = null;
      }
      const clampedRealMs = Math.max(0, realDelayMs);
      const speed = replaySpeedRef.current > 0 ? replaySpeedRef.current : 1;
      seq.phase = phase;
      seq.paused = false;
      seq.promptRemainingMs = clampedRealMs;
      seq.promptStartedAt = Date.now();
      seq.phaseActiveSpeed = speed;
      seq.phaseClockPrefix = clockPrefix;
      seq.phaseOnAdvance = onAdvance;

      const wallDelayMs = computeScaledPhaseDelayMs(clampedRealMs, speed, 120);
      if (clampedRealMs >= 3000) {
        replayClockStore.set(`${clockPrefix} ${Math.ceil(wallDelayMs / 1000)}s`);
        seq.promptInterval = setInterval(() => {
          const cur = pastEewRunRef.current;
          if (!cur.active || cur.runId !== expectedRunId || cur.phase !== phase || cur.paused) {
            return;
          }
          const curSpeed = replaySpeedRef.current > 0 ? replaySpeedRef.current : 1;
          const remainReal = recomputeRemainingRealMs(
            cur.promptRemainingMs,
            cur.promptStartedAt,
            cur.phaseActiveSpeed,
            Date.now()
          );
          const remainWallSec = Math.max(0, Math.ceil(remainReal / curSpeed / 1000));
          replayClockStore.set(`${clockPrefix} ${remainWallSec}s`);
        }, 250);
      } else {
        replayClockStore.set(clockPrefix);
      }

      seq.timer = setTimeout(() => {
        const cur = pastEewRunRef.current;
        if (!cur.active || cur.runId !== expectedRunId || cur.phase !== phase) return;
        if (cur.timer) {
          clearTimeout(cur.timer);
          cur.timer = null;
        }
        if (cur.promptInterval) {
          clearInterval(cur.promptInterval);
          cur.promptInterval = null;
        }
        cur.phaseOnAdvance = null;
        onAdvance(expectedRunId);
      }, wallDelayMs);
    },
    []
  );

  const transitionPastEewToDetail = useCallback(
    (expectedRunId: number) => {
      const seq = pastEewRunRef.current;
      if (
        !seq.active ||
        seq.runId !== expectedRunId ||
        (seq.phase !== "prompt" && seq.phase !== "dest" && seq.phase !== "waiting_prompt") ||
        !seq.entry
      ) {
        return;
      }
      if (seq.timer) {
        clearTimeout(seq.timer);
        seq.timer = null;
      }
      if (seq.promptInterval) {
        clearInterval(seq.promptInterval);
        seq.promptInterval = null;
      }
      const sourceEntry = seq.entry;
      const holdSec = seq.detailHoldSec > 0 ? seq.detailHoldSec : 10;
      const targets = resolvePastEewReplayTargets(sourceEntry.data, historyRef.current);
      const finalEv = targets.detailEvent;
      if (!finalEv) {
        finishPastEewReplayToLive(expectedRunId);
        return;
      }

      const consolidatedAll = consolidateConfirmedHistoryList(historyRef.current);
      const latestItem = consolidatedAll[0] || historyRef.current[0];
      const isLatestEvent = Boolean(
        latestItem &&
          ((idOf(finalEv) && idOf(finalEv) === idOf(latestItem)) || areConfirmedSiblingReports(finalEv, latestItem))
      );
      setFollowLatest((prev) => (prev === isLatestEvent ? prev : isLatestEvent));
      followLatestRef.current = isLatestEvent;

      replayActiveRef.current = false;
      setReplayActive((prev) => (prev ? false : prev));
      replayElapsedRef.current = 0;
      setIsPaused((prev) => (prev ? false : prev));
      setSelectedEewKey((prev) => (prev === null ? prev : null));
      setEventAnomalies([]);

      const confirmedList: ConfirmedSideReportItem[] = [
        {
          key: "REPLAY_DETAIL",
          stage: "detail",
          label: `各地震度 震度${qmShortScale(finalEv.earthquake?.maxScale)}`,
          event: finalEv,
        },
        ...(targets.destinationEvent
          ? [
              {
                key: "REPLAY_DEST",
                stage: "destination" as const,
                label: "震源情報",
                event: targets.destinationEvent,
              },
            ]
          : []),
        ...(targets.promptEvent
          ? [
              {
                key: "REPLAY_PROMPT",
                stage: "prompt" as const,
                label: `震度速報 震度${qmShortScale(targets.promptEvent.earthquake?.maxScale)}`,
                event: targets.promptEvent,
              },
            ]
          : []),
      ];
      setPastEewReplayState((prev) =>
        prev
          ? {
              ...prev,
              confirmedReports: confirmedList,
              activeConfirmedKey: "REPLAY_DETAIL",
            }
          : prev
      );

      displayEarthquake(finalEv, false);
      replayTestHoldRef.current = true;
      if (autoFollowRef.current) {
        if ((finalEv.points?.length || 0) > 0) {
          scheduleCameraMove(() => mapRef.current?.fitBoundsToPlots());
        } else {
          scheduleCameraMove(() => focusLatest(finalEv));
        }
      }
      soundCtrlRef.current.stop();
        playNotificationSound(
        "detailScale",
        finalEv.earthquake?.maxScale,
        "",
        "各地の震度情報が発表されました",
        { interrupt: true }
      );


      const holdMs = Math.max(1000, Math.round(holdSec * 1000));
      schedulePastEewPhaseTimer(expectedRunId, "detail", "各地の震度", holdMs, () => {
        finishPastEewReplayToLive(expectedRunId);
      });
    },
    [
      displayEarthquake,
      finishPastEewReplayToLive,
      focusLatest,
      playNotificationSound,
      scheduleCameraMove,
      schedulePastEewPhaseTimer,
    ]
  );

  const emitPastEewStep = useCallback(
    (step: PastEewTimelineStep, isInitialStep: boolean, currentElapsedSec: number) => {
      if (step.cancelled) {
        triggerCancelTest(null, step.entry.data);
        return;
      }
      const seq = pastEewRunRef.current;
      const rep = step.entry;
      const d = rep.data;
      const h = d.earthquake?.hypocenter || {};
      const max = eewMaxScale(d);
      const rLabel = reportLabelOf({
        serial: rep.serial,
        isFinal: rep.isFinal,
        cancelled: false,
      });
      const kindText = rep.isWarn ? "警報" : "予報";
      const eventOrigin = d.earthquake?.originTime || d.earthquake?.time || d.time;

      const isAssumption = Boolean(
        d.isAssumption ||
          (d as any).earthquake?.condition?.includes?.("仮定") ||
          (h.magnitude !== undefined && h.magnitude !== null && h.magnitude <= 1.0 && max >= 30)
      );

      const parsedHMag = n(h.magnitude);
      const safeHMag = parsedHMag !== null && parsedHMag > 1.0 ? parsedHMag : null;
      let realMag: number | null;
      if (step.isSynthetic) {
        realMag = isAssumption ? null : safeHMag;
      } else {
        const related = findRelatedQuakeInfo(d, historyRef.current, eewEntriesRef.current);
        realMag =
          related.magnitude !== null && related.magnitude > 1.0
            ? related.magnitude
            : isAssumption
              ? null
              : safeHMag;
      }

      const effectiveH = {
        ...h,
        magnitude: realMag,
      };

      setEventAnomalies(
        detectHypocenterAnomalies({
          lat: n(h.latitude),
          lon: n(h.longitude),
          depth: n(h.depth),
          magnitude: realMag,
          originTime: eventOrigin,
          isReplay: true,
          isAssumption,
        })
      );

      const sourceEntry = seq.entry || rep;
      const sourceId = sourceEntry.data.id || sourceEntry.data.time;
      const fake: QuakeEvent = {
        id: "PAST_EEW_" + sourceId,
        time: d.time,
        test: true,
        isAssumption,
        isOnePoint: Boolean(d.isOnePoint),
        detectedStations: d.detectedStations ?? null,
        receivedVia: rep.source,
        isWarn: rep.isWarn,
        isFinal: rep.isFinal,
        issue: {
          type: "EEW",
          time: d.issue?.time,
          serial: rep.serial,
          isFinal: rep.isFinal,
        },
        earthquake: { time: eventOrigin, maxScale: max, hypocenter: effectiveH },
      };

      if (isInitialStep) {
        soundCtrlRef.current.unlock();
        soundCtrlRef.current.stop();
        seq.warned = Boolean(rep.isWarn);
        playSound(rep.isWarn ? "eewWarn" : "eewForecast");
        mapRef.current?.clearWaves(true);
        mapRef.current?.clearEventMarkers(true);
      } else {
        if (!seq.warned && rep.isWarn) {
          seq.warned = true;
          soundCtrlRef.current.stop();
          playSound("eewWarn");
        } else {
          playSound("eewUpdate");
        }
        mapRef.current?.clearEventMarkers(true, true);
      }

      selectedRef.current = fake;
      setSelected(fake);
      setLayoutMode("eew");
      setIntensityTagLabel("予測震度");

      const trainingAreas = buildTrainingEewAreas(effectiveH, max, d.areas || [], {
        stationList: stationRegistryRef.current.list,
      });
      const count =
        mapRef.current?.renderEewZones(
          trainingAreas,
          effectiveH,
          max,
          true,
          stationRegistryRef.current,
          { training: true }
        ) || 0;

      setPointPrecisionLabel(
        count > 0
          ? `${rep.source} · 訓練シミュレーション ${count}区域`
          : `${rep.source} · 予想区域なし`
      );

      const lat = n(h.latitude);
      const lon = n(h.longitude);
      const depthKm = Math.max(0, n(h.depth) ?? 10);
      if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        mapRef.current?.setEpicenter(lat, lon, h.name || "震源地");
        mapRef.current?.addWave(
          fake.id,
          lat,
          lon,
          depthKm,
          eventOrigin,
          true,
          currentElapsedSec
        );
        if (autoFollowRef.current && !autoFollowPausedRef.current) {
          if (isInitialStep) {
            scheduleCameraMove(() => mapRef.current?.flyTo(lat, lon, 5.6, 1.0));
          } else {
            const pf = travelWaveFront(depthKm, currentElapsedSec, "P");
            const sf = travelWaveFront(depthKm, currentElapsedSec, "S");
            const waveRadiusKm = Math.max(pf?.radiusKm ?? 0, sf?.radiusKm ?? 0) || null;
            mapRef.current?.optimizeEewView({
              lat,
              lon,
              isInitial: false,
              waveRadiusKm,
            });
          }
        }
      } else {
        mapRef.current?.setEpicenter(null, null);
      }

      const gKey = seq.selectedGroupKey || rep.groupKey;
      if (isInitialStep) {
        setPastEewReplayState({
          groupKey: gKey,
          reports: [rep],
          activeKey: rep.key,
        });
      } else {
        setPastEewReplayState((prev) => {
          const prevReports = prev && prev.groupKey === gKey ? prev.reports : [];
          const filtered = prevReports.filter((r) => r.key !== rep.key);
          return {
            groupKey: gKey,
            reports: [rep, ...filtered],
            activeKey: rep.key,
          };
        });
      }

      setActiveEewHypoState(effectiveH, max, eventOrigin, true, isAssumption, d.areas);
      setStatusText(`EEW(${kindText}) ${h.name || ""} ${rLabel} (${count}地点)`);
    },
    [playSound, scheduleCameraMove, setActiveEewHypoState, triggerCancelTest]
  );

  const transitionPastEewToDestination = useCallback(
    (expectedRunId: number) => {
      const seq = pastEewRunRef.current;
      if (
        !seq.active ||
        seq.runId !== expectedRunId ||
        (seq.phase !== "prompt" && seq.phase !== "waiting_prompt") ||
        !seq.entry
      ) {
        return;
      }
      const targets = resolvePastEewReplayTargets(seq.entry.data, historyRef.current);
      if (!targets.hasConfirmedMatch || !targets.destinationEvent) {
        transitionPastEewToDetail(expectedRunId);
        return;
      }

      seq.phase = "dest";
      seq.paused = false;
      if (seq.timer) {
        clearTimeout(seq.timer);
        seq.timer = null;
      }
      if (seq.promptInterval) {
        clearInterval(seq.promptInterval);
        seq.promptInterval = null;
      }
      setSelectedEewKey((prev) => (prev === null ? prev : null));

      const confirmedList: ConfirmedSideReportItem[] = [
        {
          key: "REPLAY_DEST",
          stage: "destination",
          label: "震源情報",
          event: targets.destinationEvent,
        },
        ...(targets.promptEvent
          ? [
              {
                key: "REPLAY_PROMPT",
                stage: "prompt" as const,
                label: `震度速報 震度${qmShortScale(targets.promptEvent.earthquake?.maxScale)}`,
                event: targets.promptEvent,
              },
            ]
          : []),
      ];
      setPastEewReplayState((prev) =>
        prev
          ? {
              ...prev,
              confirmedReports: confirmedList,
              activeConfirmedKey: "REPLAY_DEST",
            }
          : prev
      );

      displayEarthquake(targets.destinationEvent, false, false, {
        incremental: true,
        preserveZoom: true,
        preservePopup: true,
      });
       replayTestHoldRef.current = true;
      soundCtrlRef.current.stop();
      playNotificationSound(
        "destination",
        targets.destinationEvent.earthquake?.maxScale,
        targets.destinationEvent.earthquake?.domesticTsunami ||
          targets.destinationEvent.earthquake?.tsunamiNotice,
        "震源情報が発表されました"
      );

      const fallbackDestToDetail = Math.max(
        5,
        (seq.promptToDetailDelaySec || 75) - (seq.promptToDestDelaySec || 25)
      );
      const delayMs = Math.max(
        1000,
        Math.round((seq.destToDetailDelaySec || fallbackDestToDetail) * 1000)
      );
      schedulePastEewPhaseTimer(expectedRunId, "dest", "震源情報", delayMs, () => {
        transitionPastEewToDetail(expectedRunId);
      });
    },
    [displayEarthquake, playNotificationSound, schedulePastEewPhaseTimer, transitionPastEewToDetail]
  );

  const transitionPastEewToPrompt = useCallback(
    (expectedRunId: number) => {
      const seq = pastEewRunRef.current;
      if (
        !seq.active ||
        seq.runId !== expectedRunId ||
        (seq.phase !== "eew" && seq.phase !== "waiting_prompt") ||
        !seq.entry
      ) {
        return;
      }
      const targets = resolvePastEewReplayTargets(seq.entry.data, historyRef.current);
      if (!targets.hasConfirmedMatch || !targets.promptEvent) {
        finishPastEewReplayToLive(expectedRunId);
        return;
      }

      seq.phase = "prompt";
      seq.paused = false;
      if (seq.timer) {
        clearTimeout(seq.timer);
        seq.timer = null;
      }
      if (seq.promptInterval) {
        clearInterval(seq.promptInterval);
        seq.promptInterval = null;
      }
      setSelectedEewKey((prev) => (prev === null ? prev : null));
      mapRef.current?.clearWaves(true);

      const confirmedList: ConfirmedSideReportItem[] = [
        {
          key: "REPLAY_PROMPT",
          stage: "prompt",
          label: `震度速報 震度${qmShortScale(targets.promptEvent.earthquake?.maxScale)}`,
          event: targets.promptEvent,
        },
      ];
      setPastEewReplayState((prev) =>
        prev
          ? {
              ...prev,
              confirmedReports: confirmedList,
              activeConfirmedKey: "REPLAY_PROMPT",
            }
          : prev
      );

      displayEarthquake(targets.promptEvent, false);
      replayTestHoldRef.current = true;
      const curPromptScale = scaleValue(targets.promptEvent.earthquake?.maxScale);
      const shouldPlayPromptSound =
        seq.lastPromptMaxScale < 0 ||
        (curPromptScale !== null && curPromptScale !== seq.lastPromptMaxScale);
      if (shouldPlayPromptSound) {
        if (curPromptScale !== null) seq.lastPromptMaxScale = curPromptScale;
        soundCtrlRef.current.stop();
        playScalePromptNotification({
          maxScale: targets.promptEvent.earthquake?.maxScale,
          tsunamiText:
            targets.promptEvent.earthquake?.domesticTsunami ||
            targets.promptEvent.earthquake?.tsunamiNotice,
          prefs: soundPrefsRef.current,
          files: soundFilesRef.current,
          soundCtrl: soundCtrlRef.current,
          replaySpeed: replaySpeedRef.current,
        });
      }

      const hasDestStage = Boolean(targets.destinationEvent && (seq.promptToDestDelaySec || 0) > 0);
      const delayMs = hasDestStage
        ? Math.max(1000, Math.round(seq.promptToDestDelaySec * 1000))
        : Math.max(1000, Math.round((seq.promptToDetailDelaySec || 75) * 1000));
      schedulePastEewPhaseTimer(expectedRunId, "prompt", "震度速報", delayMs, () => {
        if (hasDestStage) {
          transitionPastEewToDestination(expectedRunId);
        } else {
          transitionPastEewToDetail(expectedRunId);
        }
      });
    },
    [
      displayEarthquake,
      finishPastEewReplayToLive,
      schedulePastEewPhaseTimer,
      transitionPastEewToDestination,
      transitionPastEewToDetail,
    ]
  );

  const transitionPastEewToWaitingPrompt = useCallback(
    (expectedRunId: number) => {
      const seq = pastEewRunRef.current;
      if (!seq.active || seq.runId !== expectedRunId || seq.phase !== "eew" || !seq.entry) {
        return;
      }
      if (seq.timer) {
        clearTimeout(seq.timer);
        seq.timer = null;
      }
      if (seq.promptInterval) {
        clearInterval(seq.promptInterval);
        seq.promptInterval = null;
      }
      seq.phase = "waiting_prompt";
      seq.paused = false;
      replayActiveRef.current = false;
      setReplayActive((prev) => (prev ? false : prev));
      setIsPaused((prev) => (prev ? false : prev));
      replayTestHoldRef.current = true;
      setSelectedEewKey((prev) => (prev === null ? prev : null));

      mapRef.current?.clearWaves(true);
      mapRef.current?.clearIntensity();
      currentEewHypoRef.current = null;
      setCurrentEewHypo(null);

      const repData = seq.entry.data;
      const h = repData.earthquake?.hypocenter || {};
      const max = eewMaxScale(repData);
      const eventOrigin =
        repData.earthquake?.originTime || repData.earthquake?.time || repData.time;
      const related = findRelatedQuakeInfo(repData, historyRef.current, eewEntriesRef.current);
      const parsedMag = n(h.magnitude);
      const safeMag =
        related.magnitude !== null && related.magnitude > 1.0
          ? related.magnitude
          : parsedMag !== null && parsedMag > 1.0
            ? parsedMag
            : null;
      const waitingEvent: QuakeEvent = {
        id: `HIST_WAIT_${repData.id || repData.time}`,
        time: repData.time,
        test: true,
        receivedVia: seq.entry.source,
        issue: {
          type: "Destination",
          time: repData.issue?.time || repData.time,
        },
        earthquake: {
          time: eventOrigin,
          originTime: eventOrigin,
          maxScale: max,
          hypocenter: {
            ...h,
            magnitude: safeMag,
          },
        },
        points: [],
      };
      displayEarthquake(waitingEvent, false);
      replayTestHoldRef.current = true;
      setStatusText(`${h.name || "地震情報"} 震度速報待機中`);

      const waitMs = Math.max(1000, Math.round(seq.waitForPromptSec * 1000));
      schedulePastEewPhaseTimer(expectedRunId, "waiting_prompt", "震度速報待ち", waitMs, () => {
        transitionPastEewToPrompt(expectedRunId);
      });
    },
    [displayEarthquake, schedulePastEewPhaseTimer, transitionPastEewToPrompt]
  );

  const transitionPastEewToPromptOrFinish = useCallback(
    (expectedRunId: number) => {
      const seq = pastEewRunRef.current;
      if (!seq.active || seq.runId !== expectedRunId || seq.phase !== "eew" || !seq.entry) {
        return;
      }
      const targets = resolvePastEewReplayTargets(seq.entry.data, historyRef.current);
      replayActiveRef.current = false;
      setReplayActive((prev) => (prev ? false : prev));
      setIsPaused((prev) => (prev ? false : prev));

      if (!targets.hasConfirmedMatch) {
        finishPastEewReplayToLive(expectedRunId);
        return;
      }
      if (!targets.promptEvent) {
        if (targets.detailEvent) {
          transitionPastEewToDetail(expectedRunId);
          return;
        }
        finishPastEewReplayToLive(expectedRunId);
        return;
      }

      if (seq.waitForPromptSec > 0.2) {
        transitionPastEewToWaitingPrompt(expectedRunId);
        return;
      }

      transitionPastEewToPrompt(expectedRunId);
    },
    [finishPastEewReplayToLive, transitionPastEewToPrompt, transitionPastEewToWaitingPrompt, transitionPastEewToDetail]
  );

  const handleReplayProgress = useCallback(
    (elapsedSec: number) => {
      const wd = replayWatchdogRef.current;
      const now = Date.now();
      if (elapsedSec + 0.05 < wd.lastElapsed) {
        setReplayHealthIssues([
          {
            code: "replay_backward",
            severity: "error",
            message: `再生経過時刻が逆行(${wd.lastElapsed.toFixed(1)}s→${elapsedSec.toFixed(1)}s)`,
          },
        ]);
      } else if (elapsedSec > wd.lastElapsed) {
        wd.lastAdvanceWallMs = now;
        setReplayHealthIssues((prev) => (prev.length ? [] : prev));
      }
      wd.lastElapsed = elapsedSec;

      const run = historicalRunRef.current;
      const event = run.event;
      if (!event) {
        const pastSeq = pastEewRunRef.current;
        if (!pastSeq.active || pastSeq.phase !== "eew" || pastSeq.paused) return;

        let lastEmittedStep: PastEewTimelineStep | null = null;
        while (
          pastSeq.stepIndex < pastSeq.steps.length &&
          elapsedSec >= pastSeq.initialElapsedSec + pastSeq.steps[pastSeq.stepIndex].offsetFromClickSec
        ) {
          const nextStep = pastSeq.steps[pastSeq.stepIndex];
          pastSeq.stepIndex += 1;
          lastEmittedStep = nextStep;
          emitPastEewStep(nextStep, false, elapsedSec);
          if (nextStep.cancelled) {
            return;
          }
        }

        if (elapsedSec >= pastSeq.phase1EndElapsedSec) {
          transitionPastEewToPromptOrFinish(pastSeq.runId);
          return;
        }
        const sinceClickSec = Math.max(0, elapsedSec - pastSeq.initialElapsedSec);
        const totalPhase1Sec = Math.max(
          1,
          pastSeq.phase1EndElapsedSec - pastSeq.initialElapsedSec
        );
        const wholeSec = Math.floor(sinceClickSec);
        if (lastEmittedStep || wholeSec !== pastSeq.lastClockSec) {
          pastSeq.lastClockSec = wholeSec;
          const activeStep = pastSeq.steps[Math.max(0, pastSeq.stepIndex - 1)];
          const stepLabel = activeStep
            ? reportLabelOf({
                serial: activeStep.entry.serial,
                isFinal: activeStep.entry.isFinal,
                cancelled: activeStep.cancelled,
              })
            : "";
          replayClockStore.set(
            `EEW再現 ${stepLabel ? stepLabel + " " : ""}${wholeSec}/${Math.ceil(totalPhase1Sec)}s`
          );
        }
        return;
      }
      if (run.paused || run.phase !== "eew") return;

      if (!event.cancelTest && elapsedSec >= run.targetSec) {
        transitionHistoricalToPrompt(event);
        return;
      }

      let advanced = false;
      while (
        run.index < event.reports.length &&
        elapsedSec >= event.reports[run.index].elapsed &&
        (event.cancelTest || event.reports[run.index].elapsed < run.targetSec)
      ) {
        const nextRep = event.reports[run.index];
        emitHistoricalEewReport(event, nextRep);
        run.index++;
        advanced = true;
      }
      if (advanced) {
        setHistoricalRunState({
          event,
          index: run.index,
          phase: "eew",
          paused: false,
        });
      }

      if (event.cancelTest) {
        const cancelAt = event.cancelElapsed ?? 17;
        if (elapsedSec >= cancelAt) {
          triggerCancelTest(event);
          return;
        }
        const wholeSec = Math.floor(elapsedSec);
        if (wholeSec !== run.lastClockSec) {
          run.lastClockSec = wholeSec;
          const isWarnCancel = event.reports
            .slice(0, Math.max(1, run.index))
            .some((r) => r.warning);
          replayClockStore.set(
            `${isWarnCancel ? "警報" : "予報"}発令 ${wholeSec}/${Math.ceil(cancelAt)}s`
          );
        }
      } else if (run.index >= event.reports.length) {
        const targetSec = run.targetSec;
        const wholeSec = Math.floor(elapsedSec);
        if (wholeSec !== run.lastClockSec) {
          run.lastClockSec = wholeSec;
          replayClockStore.set(`伝播中 ${wholeSec}/${Math.ceil(targetSec)}s`);
        }
      }
    },
    [
      emitHistoricalEewReport,
      emitPastEewStep,
      transitionHistoricalToPrompt,
      transitionPastEewToPromptOrFinish,
      triggerCancelTest,
    ]
  );

  const startHistoricalReplay = useCallback(
    (id: string) => {
      const event = PAST_EVENTS[id];
      if (!event || !event.reports.length) return;
      clearPastEewSequence();
      cancelScheduledCameraMove();
      resetTsunamiSoundCache();
      autoFollowPausedRef.current = false;
      setAutoFollowPaused(false);
      optimizedEewGroupRef.current = null;
      soundCtrlRef.current.unlock();
      soundCtrlRef.current.stop({ clearTsunami: true });
      clearCancelState();
      isDemoFallbackRef.current = false;
      setSelectedEewKey(null);
      setReplayHealthIssues((prev) => (prev.length ? [] : prev));
      setEventAnomalies(detectPastEventAnomalies(event));
      testEewSoundStateRef.current = { started: false, warned: false };

      const firstReport = event.reports[0];
      const targetInfo = computeReplayTargetElapsed(event, userLocRef.current);

      replayElapsedRef.current = firstReport.elapsed;
      replayLastRef.current = performance.now();
      replayWatchdogRef.current = {
        lastElapsed: firstReport.elapsed,
        lastAdvanceWallMs: Date.now(),
        lastCheckElapsed: firstReport.elapsed,
        lastCheckWallMs: Date.now(),
      };
      replayTestHoldRef.current = true;
      replayActiveRef.current = true;
      setReplayActive(true);

      resetHistoricalRunState({
        event,
        index: 1,
        phase: "eew",
        targetSec: targetInfo.targetSec,
        lastClockSec: Math.floor(firstReport.elapsed),
      });
      setHistoricalRunState({ event, index: 1, phase: "eew", paused: false });
      setIsPaused(false);
      mapRef.current?.clearWaves(true);

      emitHistoricalEewReport(event, firstReport, true);

      const firstLat = n(firstReport.latitude) ?? event.latitude;
      const firstLon = n(firstReport.longitude) ?? event.longitude;
      const pf = travelWaveFront(event.depth, firstReport.elapsed, "P");
      const sf = travelWaveFront(event.depth, firstReport.elapsed, "S");
      const waveRadiusKm = Math.max(pf?.radiusKm ?? 0, sf?.radiusKm ?? 0) || null;
      optimizedEewGroupRef.current = `HIST_${event.id}`;
      if (Number.isFinite(firstLat) && Number.isFinite(firstLon) && autoFollowRef.current) {
        mapRef.current?.optimizeEewView({
          lat: firstLat,
          lon: firstLon,
          isInitial: true,
          waveRadiusKm,
        });
      }
    },
    [
      cancelScheduledCameraMove,
      clearCancelState,
      clearPastEewSequence,
      emitHistoricalEewReport,
      resetHistoricalRunState,
    ]
  );

  const showTestReportAt = useCallback(
    (event: PastEvent, idx: number) => {
      const r = event.reports[idx];
      if (!r) return;
      clearPastEewSequence();
      cancelScheduledCameraMove();
      clearCancelState();
      isDemoFallbackRef.current = false;
      const targetInfo = computeReplayTargetElapsed(event, userLocRef.current);
      resetHistoricalRunState({
        event,
        index: idx + 1,
        phase: "eew",
        paused: true,
        targetSec: targetInfo.targetSec,
        lastClockSec: Math.floor(r.elapsed),
      });
      setHistoricalRunState({
        event,
        index: idx + 1,
        phase: "eew",
        paused: true,
      });
      replayActiveRef.current = false;
      replayTestHoldRef.current = true;
      setReplayActive(false);
      replayElapsedRef.current = r.elapsed;
      replayWatchdogRef.current = {
        lastElapsed: r.elapsed,
        lastAdvanceWallMs: Date.now(),
        lastCheckElapsed: r.elapsed,
        lastCheckWallMs: Date.now(),
      };
      setReplayHealthIssues([]);
      setIsPaused(true);

      const data = historicalBaseData(event, "EEW", r.time, r);
      if (data.earthquake) data.earthquake.maxScale = r.maxScale;
      displayEarthquake(data, false, true);
      mapRef.current?.addWave(
        `HIST_WAVE_${event.id}`,
        event.latitude,
        event.longitude,
        event.depth,
        event.originTime,
        true,
        r.elapsed
      );
      setActiveEewHypoState(
        data.earthquake?.hypocenter,
        r.maxScale,
        event.originTime,
        true,
        false,
        r.areas
      );
      setEventAnomalies(
        detectHypocenterAnomalies({
          lat: n(r.latitude),
          lon: n(r.longitude),
          depth: n(r.depth),
          magnitude: n(r.magnitude),
          originTime: event.originTime,
          isReplay: true,
        })
      );
      const rLabel = reportLabelOf({ serial: r.serial, isFinal: r.isFinal, cancelled: false });
      setIntensityTagLabel("予測震度");
      const trainingAreas = buildTrainingEewAreas(
        data.earthquake?.hypocenter,
        r.maxScale,
        r.areas || [],
        { stationList: stationRegistryRef.current.list }
      );
      const count =
        mapRef.current?.renderEewZones(
          trainingAreas,
          data.earthquake?.hypocenter,
          r.maxScale,
          true,
          stationRegistryRef.current,
          { training: true }
        ) || 0;
      setPointPrecisionLabel(`訓練シミュレーション ${count}区域`);
      setStatusText(`${event.label} ${rLabel} (${count}点)`);
      replayClockStore.set(rLabel);
    },
    [
      cancelScheduledCameraMove,
      clearCancelState,
      clearPastEewSequence,
      displayEarthquake,
      historicalBaseData,
      setActiveEewHypoState,
    ]
  );

  const showHistoricalEvent = useCallback(
    (event: PastEvent, withSound = false, isDemo = false) => {
      clearPastEewSequence();
      cancelScheduledCameraMove();
      resetTsunamiSoundCache();
      clearCancelState();
      setSelectedEewKey((prev) => (prev === null ? prev : null));
      setReplayHealthIssues((prev) => (prev.length ? [] : prev));
      setEventAnomalies(detectPastEventAnomalies(event));
      if (isDemo) {
        isDemoFallbackRef.current = true;
        resetHistoricalRunState();
        setHistoricalRunState((prev) =>
          !prev.event && prev.index === 0 && !prev.phase && !prev.paused
            ? prev
            : { event: null, index: 0, phase: "", paused: false }
        );
        replayActiveRef.current = false;
        setReplayActive((prev) => (prev ? false : prev));
        replayTestHoldRef.current = false;
      } else {
        isDemoFallbackRef.current = false;
        setFollowLatest((prev) => (prev ? false : prev));
        followLatestRef.current = false;
        resetHistoricalRunState({
          event,
          phase: "detail",
        });
        setHistoricalRunState({ event, index: 0, phase: "detail", paused: false });
        replayActiveRef.current = false;
        setReplayActive((prev) => (prev ? false : prev));
        setIsPaused((prev) => (prev ? false : prev));
        replayTestHoldRef.current = true;
      }
      mapRef.current?.clearWaves(true);
      const built = buildTestDetailPoints(
        event,
        stationRegistryRef.current.list,
        mapRef.current?.getEewGrid() || []
      );
      displayEarthquake(
        historicalBaseData(
          event,
          "DetailScale",
          event.originTime,
          null,
          built.points,
          built.panelPoints
        ),
        false
      );
      if (withSound) playSound("detailScale");
      if (autoFollowRef.current) {
        scheduleCameraMove(() => mapRef.current?.fitBoundsToPlots());
      }
    },
    [
      cancelScheduledCameraMove,
      clearCancelState,
      clearPastEewSequence,
      displayEarthquake,
      historicalBaseData,
      playSound,
      resetHistoricalRunState,
      scheduleCameraMove,
    ]
  );

  const showHistoricalEEW = useCallback(
    (entry: EewEntry, groupKey?: string) => {
      clearPastEewSequence();
      cancelScheduledCameraMove();
      resetTsunamiSoundCache();
      const data = entry.data;
      resetHistoricalRunState();
      setHistoricalRunState((prev) =>
        !prev.event && prev.index === 0 && !prev.phase && !prev.paused
          ? prev
          : { event: null, index: 0, phase: "", paused: false }
      );
      isDemoFallbackRef.current = false;
      setFollowLatest((prev) => (prev ? false : prev));
      followLatestRef.current = false;
      replayTestHoldRef.current = true;
      setSelectedEewKey(data.id);
      setReplayHealthIssues((prev) => (prev.length ? [] : prev));

      if (data.cancelled) {
        triggerCancelTest(null, data);
        return;
      }

      clearCancelState();
      autoFollowPausedRef.current = false;
      setAutoFollowPaused(false);
      optimizedEewGroupRef.current = null;

      const targetGroupKey = groupKey || entry.groupKey;
      const groupEntries = eewEntriesRef.current.filter((x) => x.groupKey === targetGroupKey);
      const resolvedEntry =
        entry.key.endsWith("_SYN_1") || entry.key.endsWith("_SYN_2")
          ? groupEntries.find((x) => x.data.id === entry.data.id) || groupEntries[0] || entry
          : entry;
      const steps = buildPastEewTimelineSteps(resolvedEntry, groupEntries);
      const targets = resolvePastEewReplayTargets(resolvedEntry.data, historyRef.current);

      const h = resolvedEntry.data.earthquake?.hypocenter || {};
      const lat = n(h.latitude);
      const lon = n(h.longitude);
      const depthKm = Math.max(0, n(h.depth) ?? 10);
      const plan = computePastEewTimeline({
        eewData: resolvedEntry.data,
        steps,
        targets,
        depthKm,
        hypoLat: lat,
        hypoLon: lon,
        userLoc: userLocRef.current,
      });

      setIsPaused(false);

      const startElapsed = plan.initialElapsedSec;
      replayElapsedRef.current = startElapsed;
      replayLastRef.current = performance.now();
      replayWatchdogRef.current = {
        lastElapsed: startElapsed,
        lastAdvanceWallMs: Date.now(),
        lastCheckElapsed: startElapsed,
        lastCheckWallMs: Date.now(),
      };
      replayActiveRef.current = true;
      setReplayActive(true);

      const runId = pastEewRunRef.current.runId + 1;
      const firstStep = steps[0];
      const activeSpeed = replaySpeedRef.current > 0 ? replaySpeedRef.current : 1;
      pastEewRunRef.current = {
        runId,
        active: true,
        phase: "eew",
        timer: null,
        promptInterval: null,
        paused: false,
        promptRemainingMs: 0,
        promptStartedAt: 0,
        phaseActiveSpeed: activeSpeed,
        entry: resolvedEntry,
        selectedGroupKey: targetGroupKey,
        selectedKey: resolvedEntry.data.id,
        steps,
        stepIndex: 1,
        initialElapsedSec: startElapsed,
        phase1EndElapsedSec: plan.phase1EndElapsedSec,
        waitForPromptSec: plan.waitForPromptSec,
        promptToDestDelaySec: plan.promptToDestDelaySec,
        destToDetailDelaySec: plan.destToDetailDelaySec,
        promptToDetailDelaySec: plan.promptToDetailDelaySec,
        detailHoldSec: plan.detailHoldSec,
        hasConfirmedMatch: targets.hasConfirmedMatch,
        warned: Boolean(firstStep?.entry.isWarn),
        lastPromptMaxScale: -1,
        lastClockSec: 0,
        phaseClockPrefix: "",
        phaseOnAdvance: null,
      };

      const firstStepLabel = firstStep
        ? reportLabelOf({
            serial: firstStep.entry.serial,
            isFinal: firstStep.entry.isFinal,
            cancelled: firstStep.cancelled,
          })
        : "";
      replayClockStore.set(
        `EEW再現 ${firstStepLabel ? firstStepLabel + " " : ""}0/${Math.ceil(plan.phase1DurationSec)}s`
      );

      if (firstStep) {
        emitPastEewStep(firstStep, true, startElapsed);
      }
    },
    [
      cancelScheduledCameraMove,
      clearCancelState,
      clearPastEewSequence,
      emitPastEewStep,
      resetHistoricalRunState,
      triggerCancelTest,
    ]
  );

  const syncLiveTrackAggregates = useCallback(() => {
    const now = Date.now();
    let newestTrack: {
      groupKey: string;
      canonicalKey: string;
      serialNum: number;
      isFinal: boolean;
      cancelled: boolean;
      firstActivatedAt: number;
      lastUpdateAt: number;
      originMs: number;
      expiresAt: number;
      waveId: string;
      eventSnapshot: QuakeEvent;
    } | null = null;
    let maxExpiresAt = 0;

    for (const [k, track] of liveEewTracksRef.current.entries()) {
      const matchedEntry = eewEntriesRef.current.find((x) => x.groupKey === track.groupKey);
      const expired = replayTestHoldRef.current
        ? now - track.expiresAt > 900_000
        : now >= track.expiresAt;
      if (track.cancelled || matchedEntry?.data?.cancelled || expired) {
        liveEewTracksRef.current.delete(k);
        continue;
      }
      if (track.expiresAt > maxExpiresAt) maxExpiresAt = track.expiresAt;
      if (!newestTrack || track.lastUpdateAt > newestTrack.lastUpdateAt) {
        newestTrack = track;
      }
    }

    liveEEWUntilRef.current = maxExpiresAt;
    activeLiveEewTrackRef.current = newestTrack;
    activeEewMetaRef.current = newestTrack
      ? { originMs: newestTrack.originMs, receivedAt: newestTrack.lastUpdateAt }
      : null;
  }, []);

  const expireLiveEewTracks = useCallback(() => {
    if (replayActiveRef.current || replayTestHoldRef.current || liveEewTracksRef.current.size === 0) {
      return;
    }
    const now = Date.now();
    let expiredAny = false;
    const expiredWaveIds: string[] = [];
    for (const [k, t] of liveEewTracksRef.current.entries()) {
      if (t.cancelled || now >= t.expiresAt) {
        mapRef.current?.removeWave(t.waveId);
        mapRef.current?.removeWave("EEW_" + t.groupKey);
        expiredWaveIds.push(t.waveId, "EEW_" + t.groupKey);
        liveEewTracksRef.current.delete(k);
        expiredAny = true;
      }
    }
    if (!expiredAny) return;
    syncLiveTrackAggregates();
    const curSel = selectedRef.current;
    const selectedIsLiveEew = Boolean(curSel?.issue?.type === "EEW" && !curSel.test);
    const selectedTrackExpired = Boolean(
      selectedIsLiveEew && curSel?.id && expiredWaveIds.includes(curSel.id)
    );
    if (liveEewTracksRef.current.size === 0 || selectedTrackExpired) {
      restoreLiveMonitorScreen();
    }
  }, [restoreLiveMonitorScreen, syncLiveTrackAggregates]);

  const isIntensityBearingConfirmedReport = useCallback((ev?: QuakeEvent | null): boolean => {
    if (!ev) return false;
    const t = ev.issue?.type;
    if (t === "EEW" || ev.code === 556) return false;
    if (t === "ScalePrompt" || t === "DetailScale" || t === "ScaleAndDestination") return true;
    if (Array.isArray(ev.points) && ev.points.length > 0) return true;
    const maxS = n(ev.earthquake?.maxScale);
    return maxS !== null && maxS >= 10;
  }, []);

  const handleIncomingEew = useCallback(
    (
      rawData: QuakeEvent,
      source: "DMDATA" | "WOLFX" | "P2P",
      activateScreen = true,
      receivedAtMs?: number
    ) => {
      if (isTestOrTrainingTelegram(rawData as Record<string, any>)) {
        return;
      }
      const normalizedInput = source === "P2P" ? normalizeP2pEvent(rawData) : rawData;
      if (normalizedInput.test) {
        return;
      }
      const storeRes = ingestIntoEventStore(
        eventStoreRef.current,
        normalizedInput,
        source,
        receivedAtMs
      );
      const prevList = eewEntriesRef.current;
      const res = ingestEewEntry(prevList, normalizedInput, source);
      eewEntriesRef.current = res.nextList;
      setEewEntries(res.nextList);
      if (res.nextList !== prevList) {
        saveEewEntriesStorage(res.nextList);
      }

      const rawH = normalizedInput.earthquake?.hypocenter || {};
      const rawOrigin =
        normalizedInput.earthquake?.originTime ||
        normalizedInput.earthquake?.time ||
        normalizedInput.issue?.time ||
        normalizedInput.time;
      const incomingSerialNum = Number(normalizedInput.issue?.serial ?? normalizedInput.issue?.report ?? "") || 0;
      const serialRegressed =
        res.decision === "ignore" &&
        incomingSerialNum > 0 &&
        storeRes.status !== "duplicate";

      const entry = res.entry;
      const data = entry.data;
      const cKey = entry.canonicalKey || canonicalEventKey(data);

      const eventOrigin =
        data.earthquake?.originTime || data.earthquake?.time || data.issue?.time || entry.time;
      const originMs = parseJstTimeMs(eventOrigin);

      // If a confirmed earthquake report (ScalePrompt, Destination, DetailScale) already exists
      // for this exact earthquake, the EEW phase is already superseded. Do not hijack the screen.
      const hasConfirmedForThisEvent = historyRef.current.some(
        (c) =>
          areSameEarthquake(c, data) ||
          (isIntensityBearingConfirmedReport(c) && matchesLiveEewForConfirmedTransition(data, c))
      );
      const alreadyAnnouncedGroup = announcedEewGroupsRef.current.has(entry.groupKey);
      const eewDecision = evaluateLiveEewActivation({
        activateScreen,
        decision: res.decision,
        storeStatus: storeRes.status,
        serialRegressed,
        alreadyAnnouncedGroup,
        shouldUpgradeWarnSound: res.shouldUpgradeWarnSound,
        hasConfirmedForThisEvent,
        selectedIsEew: Boolean(selectedRef.current?.issue?.type === "EEW" && !selectedRef.current?.test),
        hasSelectedEvent: Boolean(selectedRef.current),
        isCancelled: Boolean(data.cancelled || res.decision === "cancel"),
        isRecentForNewActivation: isLiveEewWithinWindow(data, 300_000),
        isRecentForOngoingUpdate: recentEnough(data),
      });

      const replayRunning =
        pastEewRunRef.current.active || replayActiveRef.current || replayTestHoldRef.current;

      const syncSilentTrackState = (cancelledUpdate: boolean) => {
        if (cancelledUpdate) {
          const cancelledTrack = liveEewTracksRef.current.get(entry.groupKey);
          if (cancelledTrack) {
            if (!replayRunning) {
              mapRef.current?.removeWave(cancelledTrack.waveId);
            }
            liveEewTracksRef.current.delete(entry.groupKey);
          }
          if (!replayRunning) {
            mapRef.current?.removeWave("EEW_" + entry.groupKey);
            mapRef.current?.removeWave("EEW_" + eventOrigin);
          }
          syncLiveTrackAggregates();
          return;
        }
        const existingTrack = liveEewTracksRef.current.get(entry.groupKey);
        if (!existingTrack) {
          // Polling-first detection during training/replay (or any silent
          // path) must still create a live track without stealing the
          // screen, so restoreLiveMonitorScreen can show it afterwards.
          if (
            hasConfirmedForThisEvent ||
            data.cancelled ||
            res.decision === "cancel" ||
            !isLiveEewWithinWindow(data, 300_000)
          ) {
            return;
          }
          const now0 = receivedAtMs ?? Date.now();
          const effOrigin0 = Number.isFinite(originMs) ? originMs : now0;
          const trackH0 = data.earthquake?.hypocenter || {};
          liveEewTracksRef.current.set(entry.groupKey, {
            groupKey: entry.groupKey,
            canonicalKey: cKey,
            serialNum: entry.serialNum,
            isFinal: entry.isFinal,
            cancelled: false,
            firstActivatedAt: now0,
            lastUpdateAt: now0,
            originMs: effOrigin0,
            expiresAt: computeLiveEewExpiresAt({
              firstActivatedAtMs: now0,
              lastUpdateAtMs: now0,
              originMs: effOrigin0,
              depthKm: n(trackH0.depth) ?? 10,
              hypoLat: n(trackH0.latitude),
              hypoLon: n(trackH0.longitude),
              userLoc: userLocRef.current,
              nowMs: now0,
            }),
            waveId: "EEW_" + entry.groupKey,
            eventSnapshot: data,
          });
          syncLiveTrackAggregates();
          return;
        }
        if (existingTrack) {
          const now = receivedAtMs ?? Date.now();
          const effOriginMs = Number.isFinite(originMs) ? originMs : existingTrack.originMs;
          const trackH = data.earthquake?.hypocenter || {};
          const expiresAt = computeLiveEewExpiresAt({
            firstActivatedAtMs: existingTrack.firstActivatedAt,
            lastUpdateAtMs: now,
            originMs: effOriginMs,
            depthKm: n(trackH.depth) ?? 10,
            hypoLat: n(trackH.latitude),
            hypoLon: n(trackH.longitude),
            userLoc: userLocRef.current,
            nowMs: now,
          });
          liveEewTracksRef.current.set(entry.groupKey, {
            ...existingTrack,
            canonicalKey: cKey,
            serialNum: Math.max(existingTrack.serialNum, entry.serialNum),
            isFinal: existingTrack.isFinal || entry.isFinal,
            cancelled: false,
            lastUpdateAt: now,
            originMs: effOriginMs,
            expiresAt,
            eventSnapshot: data,
          });
          syncLiveTrackAggregates();
        }
      };

      if (eewDecision.shouldDropAsDuplicateOrIgnore) {
        if (res.decision === "cancel" || data.cancelled) {
          syncSilentTrackState(true);
        } else if (!activateScreen) {
          // Background polling (activateScreen=false): create/update the
          // silent live track without switching the screen or sounding.
          syncSilentTrackState(false);
        }
        if (serialRegressed && activateScreen) {
          setEventAnomalies((prev) => {
            const next = detectHypocenterAnomalies({
              lat: n(rawH.latitude),
              lon: n(rawH.longitude),
              depth: n(rawH.depth),
              magnitude: n(rawH.magnitude),
              originTime: rawOrigin,
              isReplay: false,
              isAssumption: Boolean(normalizedInput.isAssumption),
              serialRegression: true,
            });
            return next.length ? next : prev;
          });
        }
        return;
      }

      if (eewDecision.shouldSuppressScreenSwitch) {
        if (res.decision === "cancel" || data.cancelled) {
          syncSilentTrackState(true);
        } else if (hasConfirmedForThisEvent) {
          const oldTrack = liveEewTracksRef.current.get(entry.groupKey);
          if (oldTrack) {
            if (!replayRunning) {
              mapRef.current?.removeWave(oldTrack.waveId);
            }
            liveEewTracksRef.current.delete(entry.groupKey);
            syncLiveTrackAggregates();
          }
        } else {
          syncSilentTrackState(false);
        }
        return;
      }

      if (
        replayRunning &&
        (alreadyAnnouncedGroup || data.cancelled || res.decision === "cancel") &&
        !res.shouldUpgradeWarnSound
      ) {
        syncSilentTrackState(Boolean(data.cancelled || res.decision === "cancel"));
        return;
      }

      // Cancel any pending confirmed-intensity camera move and test replay when real live EEW arrives
      clearPastEewSequence();
      cancelScheduledCameraMove();
      resetHistoricalRunState();
      setHistoricalRunState({ event: null, index: 0, phase: "", paused: false });
      replayActiveRef.current = false;
      setReplayActive(false);
      replayTestHoldRef.current = false;
      isDemoFallbackRef.current = false;
      setReplayHealthIssues([]);
      setIsPaused(false);
      replayClockStore.set("ライブ監視中");

      if (res.decision === "cancel") {
        // Remove ONLY this earthquake's live track & wave; preserve concurrent other live earthquakes!
        const cancelledTrack = liveEewTracksRef.current.get(entry.groupKey);
        if (cancelledTrack) {
          mapRef.current?.removeWave(cancelledTrack.waveId);
          liveEewTracksRef.current.delete(entry.groupKey);
        }
        mapRef.current?.removeWave("EEW_" + entry.groupKey);
        mapRef.current?.removeWave("EEW_" + eventOrigin);
        syncLiveTrackAggregates();
        const hasRemainingLive = liveEewTracksRef.current.size > 0;
        setEventAnomalies([]);
        setSelectedEewKey(data.id);
        triggerCancelTest(null, data, hasRemainingLive);
        return;
      }

      // Sound dedup across Wolfx + P2P and reconnect redeliveries
      const serialKey = String(entry.serial || entry.time);
      let rec = announcedEewGroupsRef.current.get(entry.groupKey);
      if (!rec) {
        rec = {
          warned: entry.isWarn,
          soundedSerials: new Set([serialKey]),
          maxSerial: entry.serialNum,
        };
        if (announcedEewGroupsRef.current.size >= 200) {
          const oldestKey = announcedEewGroupsRef.current.keys().next().value;
          if (oldestKey !== undefined) announcedEewGroupsRef.current.delete(oldestKey);
        }
        announcedEewGroupsRef.current.set(entry.groupKey, rec);
        playSound(entry.isWarn ? "eewWarn" : "eewForecast");
      } else {
        const alreadyNewer = entry.serialNum > 0 && rec.maxSerial > entry.serialNum;
        if (res.decision === "merge") {
          if (res.shouldUpgradeWarnSound && !rec.warned) {
            rec.warned = true;
            playSound("eewWarn");
          }
        } else if (!rec.soundedSerials.has(serialKey) && !alreadyNewer) {
          rec.soundedSerials.add(serialKey);
          if (entry.serialNum > rec.maxSerial) rec.maxSerial = entry.serialNum;
          if (!rec.warned && entry.isWarn) {
            rec.warned = true;
            playSound("eewWarn");
          } else {
            playSound("eewUpdate");
          }
        } else if (res.shouldUpgradeWarnSound && !rec.warned) {
          rec.warned = true;
          playSound("eewWarn");
        }
      }

      clearCancelState();
      const now = receivedAtMs ?? Date.now();
      const existingTrack = liveEewTracksRef.current.get(entry.groupKey);
      const firstActivatedAt = existingTrack?.firstActivatedAt ?? now;
      const effOriginMs = Number.isFinite(originMs) ? originMs : syncedNowMs();
      const trackH = data.earthquake?.hypocenter || {};
      const expiresAt = computeLiveEewExpiresAt({
        firstActivatedAtMs: firstActivatedAt,
        lastUpdateAtMs: now,
        originMs: effOriginMs,
        depthKm: n(trackH.depth) ?? 10,
        hypoLat: n(trackH.latitude),
        hypoLon: n(trackH.longitude),
        userLoc: userLocRef.current,
        nowMs: now,
      });
      const waveId = "EEW_" + entry.groupKey;
      const track = {
        groupKey: entry.groupKey,
        canonicalKey: cKey,
        serialNum: entry.serialNum,
        isFinal: entry.isFinal,
        cancelled: false,
        firstActivatedAt,
        lastUpdateAt: now,
        originMs: effOriginMs,
        expiresAt,
        waveId,
        eventSnapshot: data,
      };
      liveEewTracksRef.current.set(entry.groupKey, track);
      syncLiveTrackAggregates();
      setSelectedEewKey(data.id);
      setFollowLatest((prev) => (prev ? prev : true));
      followLatestRef.current = true;

      const h = data.earthquake?.hypocenter || {};
      const max = eewMaxScale(data);
      const isAssumption = Boolean(
        data.isAssumption ||
          (data as any).earthquake?.condition?.includes?.("仮定") ||
          (rawData as any).earthquake?.condition?.includes?.("仮定") ||
          (n(h.magnitude) !== null && n(h.magnitude)! <= 1.0 && max >= 30)
      );
      const safeMag = isAssumption && n(h.magnitude) !== null && n(h.magnitude)! <= 1.0 ? null : n(h.magnitude);
      const liveAnomalies = detectHypocenterAnomalies({
        lat: n(h.latitude),
        lon: n(h.longitude),
        depth: n(h.depth),
        magnitude: safeMag,
        originTime: eventOrigin,
        isReplay: false,
        isAssumption,
      });
      setEventAnomalies(liveAnomalies);

      const prevSelected = selectedRef.current;
      const prevEventId = prevSelected?.eventId || prevSelected?.issue?.eventId || null;
      const nextEventId = data.eventId || data.issue?.eventId || null;
      const prevGroupOrKey = prevSelected?.canonicalKey || (prevSelected ? idOf(prevSelected) : null);
      const isNewEewEvent =
        optimizedEewGroupRef.current !== entry.groupKey ||
        !prevSelected ||
        prevSelected.issue?.type !== "EEW" ||
        (nextEventId && prevEventId
          ? nextEventId !== prevEventId
          : prevGroupOrKey !== cKey && !areSameEarthquake(prevSelected, data));

      const matched =
        mapRef.current?.renderEewZones(
          data.areas || [],
          { ...h, magnitude: safeMag },
          max,
          true,
          stationRegistryRef.current,
          { preservePopup: !isNewEewEvent }
        ) || 0;

      const rLabel = reportLabelOf({
        serial: entry.serial,
        isFinal: entry.isFinal,
        cancelled: false,
      });
      const kindText = entry.isWarn ? "警報" : "予報";
      setIntensityTagLabel("予測震度");
      setLayoutMode("eew");
      setPointPrecisionLabel(`${entry.source} 先着採用 · 公式予想区域 ${matched}区域`);
      setStatusText(`ライブEEW(${kindText}) ${rLabel} (${matched}地点) [${entry.source}]`);

      const lat = n(h.latitude);
      const lon = n(h.longitude);
      if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        const fake: QuakeEvent = {
          id: waveId,
          canonicalKey: cKey,
          eventId: data.eventId || data.issue?.eventId,
          time: data.time,
          isAssumption,
          isOnePoint: Boolean(data.isOnePoint),
          detectedStations: data.detectedStations ?? null,
          receivedVia: data.receivedVia || entry.source,
          conflicts: entry.conflicts,
          isWarn: entry.isWarn,
          isFinal: entry.isFinal,
          issue: {
            type: "EEW",
            time: entry.time,
            eventId: data.issue?.eventId,
            serial: entry.serial,
            isFinal: entry.isFinal,
          },
          earthquake: {
            time: eventOrigin,
            originTime: eventOrigin,
            maxScale: max,
            condition: (data as any).earthquake?.condition,
            hypocenter: { ...h, magnitude: safeMag },
          },
        };
        if (res.decision === "activate") {
          // Clear only stale replay waves & event markers; preserve concurrent other live earthquakes' waves!
          mapRef.current?.clearWaves(true);
          mapRef.current?.clearEventMarkers(true, false, !isNewEewEvent);
        }
        selectedRef.current = fake;
        setSelected(fake);
        mapRef.current?.setEpicenter(lat, lon, h.name || "震源地");
        mapRef.current?.addWave(waveId, lat, lon, n(h.depth) ?? 10, eventOrigin, false);
        setActiveEewHypoState(
          { ...h, magnitude: safeMag },
          max,
          eventOrigin,
          false,
          isAssumption,
          data.areas
        );

        if (isNewEewEvent && autoFollowRef.current) {
          autoFollowPausedRef.current = false;
          setAutoFollowPaused(false);
        }
        if (autoFollowRef.current && (isNewEewEvent || !autoFollowPausedRef.current)) {
          optimizedEewGroupRef.current = entry.groupKey;
          const depthKm = n(h.depth) ?? 10;
          const elapsedSec = Number.isFinite(originMs)
            ? Math.max(0.5, (syncedNowMs() - originMs) / 1000)
            : 3;
          const pf = travelWaveFront(depthKm, elapsedSec, "P");
          const sf = travelWaveFront(depthKm, elapsedSec, "S");
          const waveRadiusKm = Math.max(pf?.radiusKm ?? 0, sf?.radiusKm ?? 0) || null;
          mapRef.current?.optimizeEewView({
            lat,
            lon,
            isInitial: isNewEewEvent,
            waveRadiusKm,
          });
        }
      } else {
        const fallbackEew: QuakeEvent = {
          id: waveId,
          canonicalKey: cKey,
          eventId: data.eventId || data.issue?.eventId,
          time: data.time,
          isAssumption,
          isOnePoint: Boolean(data.isOnePoint),
          detectedStations: data.detectedStations ?? null,
          receivedVia: data.receivedVia || entry.source,
          conflicts: entry.conflicts,
          isWarn: entry.isWarn,
          isFinal: entry.isFinal,
          issue: {
            type: "EEW",
            time: entry.time,
            eventId: data.issue?.eventId,
            serial: entry.serial,
            isFinal: entry.isFinal,
          },
          earthquake: {
            time: eventOrigin,
            originTime: eventOrigin,
            maxScale: max,
            condition: (data as any).earthquake?.condition,
            hypocenter: { ...h, latitude: null, longitude: null, magnitude: safeMag },
          },
        };
        if (res.decision === "activate") {
          mapRef.current?.clearWaves(true);
          mapRef.current?.clearEventMarkers(true, false, !isNewEewEvent);
        }
        mapRef.current?.setEpicenter(null, null);
        selectedRef.current = fallbackEew;
        setSelected(fallbackEew);
        setActiveEewHypoState(null, null, "", false);
      }
    },
    [
      cancelScheduledCameraMove,
      clearCancelState,
      clearPastEewSequence,
      isIntensityBearingConfirmedReport,
      playSound,
      setActiveEewHypoState,
      syncLiveTrackAggregates,
      triggerCancelTest,
    ]
  );

  const maybeReleaseEewLockForQuake = useCallback(
    (d: QuakeEvent): { changed: boolean; releasedSelected: boolean } => {
      if (replayActiveRef.current || replayTestHoldRef.current) {
        return { changed: false, releasedSelected: false };
      }
      const now = Date.now();
      let changed = false;
      let releasedSelected = false;
      const canReleaseEew = isIntensityBearingConfirmedReport(d);
      const curSelected = selectedRef.current;

      for (const [key, track] of liveEewTracksRef.current.entries()) {
        const matched = canReleaseEew && matchesLiveEewForConfirmedTransition(track.eventSnapshot, d);
        if (matched || now >= track.expiresAt) {
          mapRef.current?.removeWave(track.waveId);
          mapRef.current?.removeWave("EEW_" + track.groupKey);
          liveEewTracksRef.current.delete(key);
          changed = true;
          if (
            matched &&
            curSelected?.issue?.type === "EEW" &&
            (curSelected.id === track.waveId ||
              matchesLiveEewForConfirmedTransition(curSelected, d))
          ) {
            releasedSelected = true;
          }
        }
      }

      if (
        canReleaseEew &&
        !releasedSelected &&
        curSelected?.issue?.type === "EEW" &&
        matchesLiveEewForConfirmedTransition(curSelected, d)
      ) {
        releasedSelected = true;
        changed = true;
        if (curSelected.id) {
          mapRef.current?.removeWave(curSelected.id);
        }
      }

      if (changed) {
        syncLiveTrackAggregates();
        if (liveEewTracksRef.current.size === 0 || releasedSelected) {
          if (liveEewTracksRef.current.size === 0) {
            liveEEWUntilRef.current = 0;
            activeLiveEewTrackRef.current = null;
            activeEewMetaRef.current = null;
            currentEewHypoRef.current = null;
            setCurrentEewHypo((prev) => (prev === null ? prev : null));
          }
          if (releasedSelected) {
            setFollowLatest((prev) => (prev ? prev : true));
            followLatestRef.current = true;
            setSelectedEewKey((prev) => (prev === null ? prev : null));
          } else if (followLatestRef.current && liveEewTracksRef.current.size === 0) {
            setSelectedEewKey((prev) => (prev === null ? prev : null));
          }
        }
      }
      return { changed, releasedSelected };
    },
    [isIntensityBearingConfirmedReport, syncLiveTrackAggregates]
  );

  const maybePlayConfirmedSound = useCallback(
    (d: QuakeEvent, currentHistory: QuakeEvent[]) => {
      // Full tsunami cancellation: immediately discard any pending
      // tsunami TTS/timers and reset the suppression cache, even when
      // this report itself produces no new sound.
      if (
        d.earthquake?.tsunamiCancelled === true ||
        hasExplicitTsunamiCancellation(d.earthquake?.tsunamiNotice)
      ) {
        soundCtrlRef.current.stop({ clearTsunami: true });
        resetTsunamiSoundCache();
        setTsunamiBannerText("");
      }
      const decision = evaluateConfirmedSoundDecision(
        confirmedSoundTrackerRef.current,
        d,
        currentHistory
      );
      if (decision.action === "none") return;

      if (decision.action === "scalePrompt") {
        soundCtrlRef.current.stop();
        playScalePromptNotification({
          maxScale: decision.maxScale,
          tsunamiText: decision.tsunamiText,
          prefs: soundPrefsRef.current,
          files: soundFilesRef.current,
          soundCtrl: soundCtrlRef.current,
        });
      } else if (decision.action === "destination") {
        soundCtrlRef.current.stop();
        playNotificationSound(
          "destination",
          decision.maxScale,
          decision.tsunamiText,
          "震源情報が発表されました"
        );
      } else if (decision.action === "detailScale") {
        soundCtrlRef.current.stop();
        playNotificationSound(
          "detailScale",
          decision.maxScale,
          decision.tsunamiText,
          decision.defaultTtsText,
          { interrupt: decision.interruptSpeech }
        );
      }
    },
    [playNotificationSound]
  );


  const ingestConfirmedEvents = useCallback(
    (
      incoming: QuakeEvent[],
      isInitialBoot = false,
      receivedAtMs?: number,
      receivedAtByEvent?: WeakMap<QuakeEvent, number>
    ) => {
      if (!incoming.length) return;
      const validIncoming = incoming.filter(
        (ev) => !ev.test && !isTestOrTrainingTelegram(ev as Record<string, any>)
      );
      if (!validIncoming.length) return;
      if (isDemoFallbackRef.current) {
        isDemoFallbackRef.current = false;
        selectedRef.current = null;
        setSelected(null);
        resetHistoricalRunState();
        setHistoricalRunState({ event: null, index: 0, phase: "", paused: false });
      }

      const normalizedIncoming = validIncoming.map((ev) => {
        const src = ev.source || "P2P";
        let normEv = src === "JMA" ? normalizeJmaEvent(ev) : src === "P2P" ? normalizeP2pEvent(ev) : ev;
        if (src !== "JMA" && src !== "P2P" && normEv.earthquake) {
          const tsunamiPair = resolveNormalizedTsunamiPair(
            normEv.earthquake.domesticTsunami,
            normEv.earthquake.tsunamiNotice
          );
          normEv = {
            ...normEv,
            earthquake: {
              ...normEv.earthquake,
              ...(tsunamiPair.domesticTsunami !== undefined
                ? { domesticTsunami: tsunamiPair.domesticTsunami }
                : {}),
              ...(tsunamiPair.tsunamiNotice !== undefined
                ? { tsunamiNotice: tsunamiPair.tsunamiNotice }
                : {}),
            },
          };
        }
        ingestIntoEventStore(
          eventStoreRef.current,
          normEv,
          src,
          receivedAtByEvent?.get(ev) ?? receivedAtMs
        );
        return normEv;
      });

      const { merged, newlyAdded, updatedEvents } = mergeConfirmedEvents(
        historyRef.current,
        normalizedIncoming
      );
      historyRef.current = merged;
      setHistory(merged);

      const hasLiveEew =
        liveEewTracksRef.current.size > 0 ||
        Date.now() < liveEEWUntilRef.current ||
        selectedRef.current?.issue?.type === "EEW";
      let releasedEewSelection = false;
      const shouldCheckEewRelease = !isInitialBoot && historyBootedRef.current;

      if (isInitialBoot || !historyBootedRef.current) {
        seedConfirmedSoundTracker(confirmedSoundTrackerRef.current, merged);
        if (hasLiveEew) {
          for (const item of normalizedIncoming) {
            if (recentEnough(item)) {
              const rel = maybeReleaseEewLockForQuake(item);
              if (rel.releasedSelected) releasedEewSelection = true;
            }
          }
        }
      } else {
        for (const item of normalizedIncoming) {
          const rel = maybeReleaseEewLockForQuake(item);
          if (rel.releasedSelected) releasedEewSelection = true;
        }
        const newlyAddedSet = new Set(newlyAdded);
        const soundCandidates = [
          ...newlyAdded,
          ...updatedEvents.filter((u) => !newlyAddedSet.has(u)),
        ].sort((a, b) => {
          const rank = (ev: QuakeEvent) => {
            const t = ev.issue?.type || "";
            if (t === "DetailScale" || t === "ScaleAndDestination") return 0;
            if (t === "Destination") return 1;
            if (t === "ScalePrompt") return 2;
            return 3;
          };
          return rank(a) - rank(b);
        });
        for (const cItem of soundCandidates) {
          const rel = maybeReleaseEewLockForQuake(cItem);
          if (rel.releasedSelected) releasedEewSelection = true;
          maybePlayConfirmedSound(cItem, merged);
        }
        if (merged[0]) {
          const rel = maybeReleaseEewLockForQuake(merged[0]);
          if (rel.releasedSelected) releasedEewSelection = true;
        }
      }

      const consolidated = consolidateConfirmedHistoryList(merged);
      if ((shouldCheckEewRelease || hasLiveEew) && consolidated[0] && recentEnough(consolidated[0])) {
        const rel = maybeReleaseEewLockForQuake(consolidated[0]);
        if (rel.releasedSelected) releasedEewSelection = true;
      }

      const latest =
        consolidated[0] ||
        merged.find((ev) => ev.issue?.type !== "Destination" || (n(ev.earthquake?.maxScale) ?? -1) >= 10) ||
        merged[0];
      // Other EEW events may still be live even when this confirmed report
      // released the selected one. Switching to the confirmed report then
      // would overwrite the remaining EEW display, so restore the live EEW
      // screen instead and skip the confirmed switch.
      const nowForEewGuard = Date.now();
      const hasRemainingLiveEew = Array.from(liveEewTracksRef.current.values()).some(
        (track) => !track.cancelled && nowForEewGuard < track.expiresAt
      );
      if (
        releasedEewSelection &&
        hasRemainingLiveEew &&
        followLatestRef.current &&
        !replayActiveRef.current &&
        !replayTestHoldRef.current
      ) {
        restoreLiveMonitorScreen({ preserveTsunamiSoundCache: true });
      }
      const selectedIsEew = selectedRef.current?.issue?.type === "EEW";
      const canSwitchConfirmed =
        Boolean(latest) &&
        followLatestRef.current &&
        !replayActiveRef.current &&
        !replayTestHoldRef.current &&
        !(hasRemainingLiveEew && (releasedEewSelection || selectedIsEew)) &&
        (releasedEewSelection || Date.now() >= liveEEWUntilRef.current);
      if (canSwitchConfirmed && latest) {
        const prev = selectedRef.current;
        const sameId = Boolean(prev && idOf(prev) && idOf(prev) === idOf(latest));
        const changed =
          !prev ||
          !sameId ||
          prev.points !== latest.points ||
          (prev.points?.length || 0) !== (latest.points?.length || 0) ||
          prev.serial !== latest.serial ||
          prev.issue?.serial !== latest.issue?.serial ||
          prev.issue?.time !== latest.issue?.time ||
          prev.receivedVia !== latest.receivedVia ||
          prev.earthquake?.maxScale !== latest.earthquake?.maxScale ||
          prev.earthquake?.hypocenter?.name !== latest.earthquake?.hypocenter?.name ||
          prev.earthquake?.hypocenter?.latitude !== latest.earthquake?.hypocenter?.latitude ||
          prev.earthquake?.hypocenter?.longitude !== latest.earthquake?.hypocenter?.longitude ||
          prev.earthquake?.hypocenter?.depth !== latest.earthquake?.hypocenter?.depth ||
          prev.earthquake?.hypocenter?.magnitude !== latest.earthquake?.hypocenter?.magnitude ||
          prev.earthquake?.tsunamiNotice !== latest.earthquake?.tsunamiNotice ||
          prev.earthquake?.domesticTsunami !== latest.earthquake?.domesticTsunami;
        if (changed) {
          setEventAnomalies([]);
          const sameQuakeUpdate = Boolean(
            prev && (areSameEarthquake(prev, latest) || areConfirmedSiblingReports(prev, latest))
          );
          const incrementalPromptUpdate = Boolean(
            sameQuakeUpdate &&
              prev?.issue?.type === "ScalePrompt" &&
              latest.issue?.type === "ScalePrompt" &&
              latest.infoType !== "correction"
          );
          const destAfterPromptUpdate = Boolean(
            sameQuakeUpdate &&
              prev?.issue?.type === "ScalePrompt" &&
              latest.issue?.type === "Destination"
          );
          const incrementalDetailUpdate = Boolean(
            sameQuakeUpdate &&
              prev?.issue?.type === "DetailScale" &&
              latest.issue?.type === "DetailScale"
          );
          displayEarthquake(latest, false, false, {
            incremental: incrementalPromptUpdate || destAfterPromptUpdate,
            preserveZoom: sameQuakeUpdate && incrementalDetailUpdate,
            preservePopup: sameQuakeUpdate,
          });
          const isPromptLayoutLatest =
            latest.issue?.type === "ScalePrompt" ||
            (latest.issue?.type === "Destination" &&
              ((Array.isArray(latest.points) && latest.points.length > 0) ||
                (Array.isArray(latest.areas) && latest.areas.length > 0) ||
                destAfterPromptUpdate));
          if (
            !sameId &&
            !isPromptLayoutLatest &&
            !incrementalDetailUpdate &&
            autoFollowRef.current &&
            !autoFollowPausedRef.current
          ) {
            focusLatest(latest);
          }
        }
      }
    },
    [
      displayEarthquake,
      focusLatest,
      maybePlayConfirmedSound,
      maybeReleaseEewLockForQuake,
      restoreLiveMonitorScreen,
    ]
  );

  const fetchJmaFeed = useCallback(
    async (force = false, isInitialBoot = false) => {
      if (PUBLIC_DISTRIBUTION) return;
      if (jmaFetchBusyRef.current) return;
      jmaFetchBusyRef.current = true;
      try {
        const res = await fetchJsonResilient<{ events?: unknown }>(
          `/api/jma/quake-feed?limit=15${force ? "&force=1" : ""}`,
          fetchAbortRef.current?.signal,
          9000
        );
        if (!res.ok || !res.data) return;
        lastPollOkAtRef.current = Date.now();
        jmaLastMsgAtRef.current = Date.now();
        const rawEvents = res.data.events;
        if (Array.isArray(rawEvents) && rawEvents.length) {
          const filtered = (rawEvents as QuakeEvent[]).filter(
            (ev) => ev && typeof ev === "object" && !ev.test && !isTestOrTrainingTelegram(ev as Record<string, any>)
          );
          if (filtered.length) {
            ingestConfirmedEvents(filtered, isInitialBoot || !historyBootedRef.current);
          }
        }
      } catch {
        // ignore transient JMA poll failure or abort
      } finally {
        jmaFetchBusyRef.current = false;
      }
    },
    [ingestConfirmedEvents]
  );

  const fetchP2pHistory = useCallback(
    async (isInitialBoot = false) => {
      if (p2pFetchBusyRef.current) return;
      p2pFetchBusyRef.current = true;
      try {
        const res = await fetchJsonParallelRace<QuakeEvent[]>(
          [P2P_HISTORY_URL],
          fetchAbortRef.current?.signal,
          9000,
          (d): d is QuakeEvent[] => Array.isArray(d)
        );
        if (!res.ok) return;
        lastPollOkAtRef.current = Date.now();
        const list = res.data
          .filter(
            (x) =>
              x &&
              typeof x === "object" &&
              x.code === 551 &&
              !isTestOrTrainingTelegram(x as Record<string, any>)
          )
          .map((x) => ({ ...x, source: "P2P" as const, receivedVia: "P2P" }));
        ingestConfirmedEvents(list, isInitialBoot || !historyBootedRef.current);
        if (!replayBusy() && (!selectedRef.current || isDemoFallbackRef.current)) {
          setStatusText(
            "リアルタイム監視中 " +
              new Date().toLocaleTimeString("ja-JP", {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })
          );
        }
      } finally {
        p2pFetchBusyRef.current = false;
      }
    },
    [ingestConfirmedEvents, replayBusy]
  );

  const fetchInitialHistory = useCallback(async () => {
    try {
      await Promise.allSettled([fetchJmaFeed(false, true), fetchP2pHistory(true)]);
    } finally {
      historyBootedRef.current = true;
    }
    if (
      historyRef.current.length === 0 &&
      !selectedRef.current &&
      !replayBusy() &&
      !activeLiveEewTrackRef.current &&
      liveEewTracksRef.current.size === 0
    ) {
      showHistoricalEvent(PAST_EVENTS.osaka2018, false, true);
      setStatusText("デモ表示中（API接続不可環境）");
    }
  }, [fetchJmaFeed, fetchP2pHistory, replayBusy, showHistoricalEvent]);

  const fetchEewHistory = useCallback(async () => {
    if (eewFetchBusyRef.current) return;
    eewFetchBusyRef.current = true;
    try {
      const parentSignal = fetchAbortRef.current?.signal;
      await Promise.allSettled([
        (async () => {
          const res = await fetchJsonParallelRace<QuakeEvent[]>(
            [P2P_EEW_URL],
            parentSignal,
            9000,
            (d): d is QuakeEvent[] => Array.isArray(d)
          );
          if (!res.ok) return;
          lastPollOkAtRef.current = Date.now();
          const seenPollGroups = new Set<string>();
          res.data
            .filter(
              (d) =>
                d &&
                typeof d === "object" &&
                d.code === 556 &&
                !isTestOrTrainingTelegram(d as Record<string, any>)
            )
            .forEach((d) => {
              try {
                const incoming = {
                  ...d,
                  isAssumption: Boolean(
                    d.isAssumption || (d as any).earthquake?.condition?.includes?.("仮定")
                  ),
                };
                // Polling-first detection (WS/SSE degraded): a live EEW
                // seen here for the first time must sound the alarm, not
                // just create a silent track. Mirrors the Wolfx polling
                // activation rules; training/replay keeps the silent
                // track behavior so it is never interrupted by polling.
                const norm = normalizeP2pEvent(incoming);
                const groupKey = findMatchingEewGroupKey(norm, eewEntriesRef.current);
                const isFirstSerialForGroup = !seenPollGroups.has(groupKey);
                seenPollGroups.add(groupKey);
                const isKnown = announcedEewGroupsRef.current.has(groupKey);
                const hasConfirmed = historyRef.current.some(
                  (c) =>
                    areSameEarthquake(c, norm) ||
                    (isIntensityBearingConfirmedReport(c) &&
                      matchesLiveEewForConfirmedTransition(norm, c))
                );
                const shouldActivate =
                  isFirstSerialForGroup &&
                  !norm.cancelled &&
                  isLiveEewWithinWindow(norm, 300_000) &&
                  !isKnown &&
                  !hasConfirmed &&
                  !replayActiveRef.current &&
                  !replayTestHoldRef.current &&
                  !pastEewRunRef.current.active;
                handleIncomingEew(incoming, "P2P", shouldActivate);
              } catch {
                // isolate malformed entry
              }
            });
        })(),
        (async () => {
          const res = await fetchJsonParallelRace<Record<string, any>>(
            [WOLFX_HTTP_URL],
            parentSignal,
            8000,
            (d): d is Record<string, any> =>
              Boolean(d && typeof d === "object" && !Array.isArray(d))
          );
          if (!res.ok) return;
          lastPollOkAtRef.current = Date.now();
          const normW = normalizeWolfxEEW(res.data);
          if (normW && !normW.test) {
            const tMs = parseJstTimeMs(normW.time);
            const nowSynced = syncedNowMs();
            const isRecent =
              Number.isFinite(tMs) && nowSynced - tMs < 180000 && nowSynced - tMs > -60000;
            const matchedGroupKey = findMatchingEewGroupKey(normW, eewEntriesRef.current);
            const isKnown = announcedEewGroupsRef.current.has(matchedGroupKey);
            const hasConfirmed = historyRef.current.some(
              (c) =>
                areSameEarthquake(c, normW) ||
                (isIntensityBearingConfirmedReport(c) && matchesLiveEewForConfirmedTransition(normW, c))
            );
            const shouldActivate =
              isRecent &&
              !isKnown &&
              !hasConfirmed &&
              !replayActiveRef.current &&
              !replayTestHoldRef.current;
            handleIncomingEew(normW, "WOLFX", shouldActivate);
          }
        })(),
      ]);
    } finally {
      eewFetchBusyRef.current = false;
    }
  }, [handleIncomingEew, isIntensityBearingConfirmedReport]);

  // Apply a P2P 552 (tsunami forecast) telegram to the banner.
  // Telegrams older than the last applied one are ignored so a stale
  // packet can never resurrect a cleared banner.
  const applyTsunami552 = useCallback((d: any) => {
    if (!d || typeof d !== "object") return;
    const issueMs = parseJstTimeMs(d.issue?.time || d.time);
    if (Number.isFinite(issueMs)) {
      if (issueMs < lastTsunami552IssueMsRef.current) return;
      lastTsunami552IssueMsRef.current = issueMs;
    }
    if (d.cancelled) {
      setTsunamiBannerText("");
      if (!replayActiveRef.current && !replayTestHoldRef.current) {
        soundCtrlRef.current.stop({ clearTsunami: true });
        resetTsunamiSoundCache();
      }
      return;
    }
    const a = Array.isArray(d.areas)
      ? d.areas.filter((x: unknown) => Boolean(x && typeof x === "object"))
      : [];
    const hasActiveGrade = a.some(
      (x: any) =>
        x.grade === "MajorWarning" || x.grade === "Warning" || x.grade === "Watch"
    );
    if (!hasActiveGrade) {
      // Latest tsunami telegram has no active areas: any older
      // banner is stale and must not stay on screen.
      setTsunamiBannerText("");
    } else if (a.length) {
      const type = a.some((x: any) => x.grade === "MajorWarning")
        ? "大津波警報"
        : a.some((x: any) => x.grade === "Warning")
          ? "津波警報"
          : a.some((x: any) => x.grade === "Watch")
            ? "津波注意報"
            : "津波情報";
      setTsunamiBannerText(
        `${type}　${a.map((x: any) => x.name).filter(Boolean).slice(0, 5).join("・")}`
      );
    }
  }, []);

  // On boot/reload, sync the banner from the latest 552 telegram right
  // away instead of waiting for the next live telegram, so an ongoing
  // warning/advisory is shown immediately after a reload.
  const fetchInitialTsunamiBanner = useCallback(async () => {
    try {
      const res = await fetchJsonParallelRace<any[]>(
        [P2P_TSUNAMI_URL],
        fetchAbortRef.current?.signal,
        9000,
        (d): d is any[] => Array.isArray(d)
      );
      if (!res.ok) return;
      const list = res.data.filter(
        (x) =>
          x &&
          typeof x === "object" &&
          x.code === 552 &&
          !isTestOrTrainingTelegram(x as Record<string, any>)
      );
      if (!list.length) return;
      const latest = list.reduce((best: any, cur: any) => {
        const bestMs = parseJstTimeMs(best?.issue?.time || best?.time);
        const curMs = parseJstTimeMs(cur?.issue?.time || cur?.time);
        if (!Number.isFinite(curMs)) return best;
        if (!Number.isFinite(bestMs) || curMs > bestMs) return cur;
        return best;
      }, list[0]);
      applyTsunami552(latest);
    } catch {
      // ignore: live 552 telegrams will still update the banner
    }
  }, [applyTsunami552]);

  // Setup Stations, Audio, WakeLock, WebSockets & JMA SSE
  useEffect(() => {
    const abortController = new AbortController();
    fetchAbortRef.current = abortController;
    let closedByCleanup = false;
    const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
    const scheduleTrackedTimeout = (fn: () => void, ms: number) => {
      const t = setTimeout(() => {
        trackedTimers.delete(t);
        if (!closedByCleanup) fn();
      }, ms);
      trackedTimers.add(t);
      return t;
    };

    const unlock = () => {
      void requestWakeLock();
      soundCtrlRef.current.unlock();
    };
    window.addEventListener("pointerdown", unlock, { once: true, capture: true });
    window.addEventListener("keydown", unlock, { once: true, capture: true });

    loadSavedSoundsFromDb()
      .then((loaded) => {
        if (closedByCleanup) {
          Object.values(loaded).forEach((entry) => {
            if (entry?.url) URL.revokeObjectURL(entry.url);
          });
          return;
        }
        // Merge under any slot the user picked/cleared while the async
        // load was in flight; those newer choices always win.
        const merged: Partial<Record<SoundSlotKey, SoundFileEntry>> = {
          ...soundFilesRef.current,
        };
        (Object.keys(loaded) as SoundSlotKey[]).forEach((slotKey) => {
          const entry = loaded[slotKey];
          if (!entry) return;
          if (soundFilesTouchedRef.current.has(slotKey) || merged[slotKey]) {
            if (entry.url) URL.revokeObjectURL(entry.url);
            return;
          }
          merged[slotKey] = entry;
        });
        soundFilesRef.current = merged;
        setSoundFiles(merged);
      })
      .catch(() => {});

    const loadStations = async () => {
      if (closedByCleanup || stationsFetchBusyRef.current) return;
      stationsFetchBusyRef.current = true;
      try {
        const res = await fetchJsonParallelRace<unknown>(
          [
            "https://cdn.jsdelivr.net/gh/iku55/jma_int_stations@f9031ed8d7a2f421e17270559bca0d0d693a7a24/stations.json",
            "https://raw.githubusercontent.com/iku55/jma_int_stations/f9031ed8d7a2f421e17270559bca0d0d693a7a24/stations.json",
          ],
          abortController.signal,
          12000,
          (d): d is unknown => Array.isArray(d) || Boolean(d && typeof d === "object")
        );
        if (closedByCleanup || !res.ok || !res.data) return;
        const rows = Array.isArray(res.data)
          ? res.data
          : Object.values(res.data as Record<string, unknown>);
        const stations: Array<Record<string, unknown>> = [];
        const areaAcc = new Map<string, { code: string; name: string; sumLat: number; sumLon: number; count: number }>();
        const cityAcc = new Map<string, { code: string; name: string; pref: string; sumLat: number; sumLon: number; count: number }>();
        for (const item of rows as Array<Record<string, any>>) {
          if (!item || typeof item !== "object") continue;
          const name = String(item.name || item.Name || item.station || "").trim();
          const lat = Number(item.lat ?? item.latitude ?? item.Lat ?? item.latlon?.lat);
          const lon = Number(item.lon ?? item.lng ?? item.longitude ?? item.Lon ?? item.latlon?.lon ?? item.latlon?.lng);
          if (!name || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
          const pref = String(item.pref?.name || item.pref || "").trim();
          const city = String(item.city?.name || item.city || "").trim();
          const cityCode = String(item.city?.code || "").trim();
          const areaCode = String(item.area?.code || "").trim();
          const areaName = String(item.area?.name || "").trim();
          const code = String(item.code || "").trim();
          const arvRaw = Number(item.arv ?? item.ARV ?? item.arv400 ?? item.siteAmp);
          stations.push({ code, name, pref, city, areaCode, areaName, lat, lon, ...(Number.isFinite(arvRaw) && arvRaw > 0 ? { arv: arvRaw } : {}) });
          if (areaCode || areaName) {
            const key = areaCode || areaName;
            const cur = areaAcc.get(key) || { code: areaCode, name: areaName, sumLat: 0, sumLon: 0, count: 0 };
            cur.sumLat += lat; cur.sumLon += lon; cur.count += 1; areaAcc.set(key, cur);
          }
          if (cityCode || city) {
            const key = cityCode || `${pref}:${city}`;
            const cur = cityAcc.get(key) || { code: cityCode, name: city, pref, sumLat: 0, sumLon: 0, count: 0 };
            cur.sumLat += lat; cur.sumLon += lon; cur.count += 1; cityAcc.set(key, cur);
          }
        }
        const reg = buildStationRegistry({
          stations: stations as any,
          areaCentroids: [...areaAcc.values()].map((a) => ({ code: a.code, name: a.name, lat: a.sumLat / a.count, lon: a.sumLon / a.count })),
          cityCentroids: [...cityAcc.values()].map((c) => ({ code: c.code, name: c.name, pref: c.pref, lat: c.sumLat / c.count, lon: c.sumLon / c.count })),
        } as any);
        if (reg.list.length > 0 || stationRegistryRef.current.list.length === 0) {
          stationRegistryRef.current = reg;
          updateConnHealth({ stationCount: reg.list.length });
          if (selectedRef.current && !replayBusy() && !selectedRef.current.test) {
            displayEarthquake(selectedRef.current, false, false, {
              preserveZoom: true,
              preservePopup: true,
            });
          }
        }
      } finally {
        stationsFetchBusyRef.current = false;
      }
    };

    void loadStations();
    void fetchInitialHistory();
    void fetchEewHistory();
    void fetchInitialTsunamiBanner();

    // Sync user marker on mount after map mounts
    const markerTimer = setTimeout(() => {
      mapRef.current?.syncUserMarker(userLocRef.current);
    }, 300);

    // Inbound WS/SSE batcher: leading-edge microtask when idle (>=110ms) + trailing 120ms coalescing under bursts,
    // preserving exact synchronous receivedAtMs and packet order for hybrid first-come priority.
    type InboundPacket =
      | { kind: "p2p551"; data: QuakeEvent; receivedAtMs: number }
      | { kind: "p2p552"; data: any; receivedAtMs: number }
      | { kind: "p2p556"; data: QuakeEvent; receivedAtMs: number }
      | { kind: "wolfx"; data: QuakeEvent; receivedAtMs: number }
      | { kind: "jma"; data: QuakeEvent; receivedAtMs: number }
      | { kind: "dmdataEew"; data: QuakeEvent; receivedAtMs: number }
      | { kind: "dmdataQuake"; data: QuakeEvent; receivedAtMs: number };

    const inboundQueue: InboundPacket[] = [];
    let flushMicrotaskQueued = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let lastFlushWallMs = 0;

    const flushInboundQueue = () => {
      flushMicrotaskQueued = false;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (closedByCleanup || inboundQueue.length === 0) return;

      const batch = inboundQueue.splice(0, inboundQueue.length);
      lastFlushWallMs = Date.now();

      let confirmedBatch: QuakeEvent[] = [];
      const confirmedTimes = new WeakMap<QuakeEvent, number>();
      let latestConfirmedTs = 0;
      let needJmaCrossCheck = false;

      const flushConfirmedBatch = () => {
        if (confirmedBatch.length > 0) {
          ingestConfirmedEvents(
            confirmedBatch,
            false,
            latestConfirmedTs || undefined,
            confirmedTimes
          );
          confirmedBatch = [];
        }
      };

      for (const pkt of batch) {
        try {
          if (pkt.kind === "p2p551") {
            const item: QuakeEvent = {
              ...pkt.data,
              source: "P2P",
              receivedVia: "P2P",
            };
            confirmedTimes.set(item, pkt.receivedAtMs);
            confirmedBatch.push(item);
            latestConfirmedTs = pkt.receivedAtMs;
            needJmaCrossCheck = true;
          } else if (pkt.kind === "jma") {
            confirmedTimes.set(pkt.data, pkt.receivedAtMs);
            confirmedBatch.push(pkt.data);
            latestConfirmedTs = pkt.receivedAtMs;
          } else if (pkt.kind === "p2p552") {
            flushConfirmedBatch();
            applyTsunami552(pkt.data);
          } else if (pkt.kind === "p2p556") {
            flushConfirmedBatch();
            const d = pkt.data;
            if (d && typeof d === "object" && !isTestOrTrainingTelegram(d as Record<string, any>)) {
              handleIncomingEew(
                {
                  ...d,
                  isAssumption: Boolean(
                    d.isAssumption || (d as any).earthquake?.condition?.includes?.("仮定")
                  ),
                },
                "P2P",
                true,
                pkt.receivedAtMs
              );
            }
          } else if (pkt.kind === "wolfx") {
            flushConfirmedBatch();
            handleIncomingEew(pkt.data, "WOLFX", true, pkt.receivedAtMs);
          } else if (pkt.kind === "dmdataEew") {
            flushConfirmedBatch();
            const d = pkt.data;
            if (d && typeof d === "object" && !isTestOrTrainingTelegram(d as Record<string, any>)) {
              handleIncomingEew(d, "DMDATA", true, pkt.receivedAtMs);
            }
          } else if (pkt.kind === "dmdataQuake") {
            confirmedTimes.set(pkt.data, pkt.receivedAtMs);
            confirmedBatch.push(pkt.data);
            latestConfirmedTs = pkt.receivedAtMs;
            needJmaCrossCheck = true;
          }
        } catch {
          // isolate corrupted inbound packet so remaining queue keeps processing
        }
      }
      try {
        flushConfirmedBatch();
      } catch {
        // ignore
      }

      if (needJmaCrossCheck) {
        // Trigger immediate JMA official cross-check so exact latlon coordinates arrive ASAP
        scheduleTrackedTimeout(() => void fetchJmaFeed(true), 700);
      }
    };

    const enqueueInbound = (pkt: InboundPacket) => {
      if (closedByCleanup) return;
      // Bound the queue so a packet flood cannot grow it without limit
      // between flushes. Oldest non-urgent packets are dropped first;
      // EEW cancellations/warnings and tsunami cancellations are kept
      // unless the queue consists of nothing else.
      const MAX_INBOUND_QUEUE = 512;
      while (inboundQueue.length >= MAX_INBOUND_QUEUE) {
        const dropIdx = inboundQueue.findIndex((queued) => {
          if (queued.kind === "p2p552") return !queued.data?.cancelled;
          if (
            queued.kind === "wolfx" ||
            queued.kind === "p2p556" ||
            queued.kind === "dmdataEew"
          ) {
            return !(queued.data?.cancelled || queued.data?.isWarn);
          }
          return true;
        });
        inboundQueue.splice(dropIdx >= 0 ? dropIdx : 0, 1);
      }
      inboundQueue.push(pkt);
      const isImmediateConfirmedDuringEew =
        (pkt.kind === "p2p551" || pkt.kind === "jma" || pkt.kind === "dmdataQuake") &&
        (liveEewTracksRef.current.size > 0 ||
          Date.now() < liveEEWUntilRef.current ||
          selectedRef.current?.issue?.type === "EEW");
      const isUrgentEew =
        (pkt.kind === "wolfx" || pkt.kind === "p2p556" || pkt.kind === "dmdataEew") &&
        Boolean(pkt.data?.cancelled || pkt.data?.isWarn);
      const elapsed = lastFlushWallMs === 0 ? Infinity : Math.max(0, Date.now() - lastFlushWallMs);
      if (isImmediateConfirmedDuringEew || isUrgentEew || elapsed >= 110) {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (!flushMicrotaskQueued) {
          flushMicrotaskQueued = true;
          queueMicrotask(flushInboundQueue);
        }
      } else if (!flushTimer && !flushMicrotaskQueued) {
        flushTimer = setTimeout(flushInboundQueue, Math.max(16, 120 - elapsed));
      }
    };

    // P2PQuake WebSocket
    let p2pWs: WebSocket | null = null;
    let p2pRetry = 2000;
    let p2pRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let p2pConnectStartedAt = 0;
    let p2pOpenedAt = 0;
    let p2pHasConnectedOnce = false;
    // P2P sends no heartbeat, so a half-open socket (open but silent
    // forever) is indistinguishable from a quiet period. Bound it by
    // forcing a reconnect after 10 minutes without any message; the
    // reconnect also refetches history/EEW, so nothing is missed.
    const P2P_SILENCE_RECONNECT_MS = 600_000;

    const clearP2pRetryTimer = () => {
      if (p2pRetryTimer) {
        clearTimeout(p2pRetryTimer);
        p2pRetryTimer = null;
      }
    };

    const detachP2pSocket = (ws: WebSocket) => {
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    };

    const scheduleP2pReconnect = () => {
      if (closedByCleanup || p2pRetryTimer) return;
      const delay = p2pRetry;
      p2pRetry = Math.min(p2pRetry * 2, 30000);
      p2pRetryTimer = setTimeout(() => {
        p2pRetryTimer = null;
        connectP2p();
      }, delay);
    };

    const wsBootAt = Date.now();
    const connectP2p = (force = false) => {
      if (closedByCleanup) return;
      if (!force && p2pWs && (p2pWs.readyState === WebSocket.OPEN || p2pWs.readyState === WebSocket.CONNECTING)) {
        return;
      }
      clearP2pRetryTimer();
      if (p2pWs) {
        const old = p2pWs;
        p2pWs = null;
        detachP2pSocket(old);
      }
      p2pConnectStartedAt = Date.now();
      updateConnHealth({ p2pWs: "connecting" });
      try {
        const ws = new WebSocket(P2P_WS_URL);
        p2pWs = ws;
        ws.onopen = () => {
          if (p2pWs !== ws || closedByCleanup) return;
          p2pConnectStartedAt = 0;
          p2pOpenedAt = Date.now();
          p2pRetry = 2000;
          p2pLastMsgAtRef.current = Date.now();
          updateConnHealth({ p2pWs: "open" });
          if (p2pHasConnectedOnce) {
            void fetchP2pHistory();
            void fetchEewHistory();
            void fetchInitialTsunamiBanner();
          }
          p2pHasConnectedOnce = true;
        };
        ws.onmessage = (e) => {
          if (p2pWs !== ws || closedByCleanup) return;
          const receivedAtMs = Date.now();
          p2pLastMsgAtRef.current = receivedAtMs;
          try {
            const d = JSON.parse(e.data);
            if (!d || typeof d !== "object" || Array.isArray(d)) return;
            if (isTestOrTrainingTelegram(d)) return;
            if (d.code === 551) {
              enqueueInbound({ kind: "p2p551", data: d, receivedAtMs });
            } else if (d.code === 552) {
              enqueueInbound({ kind: "p2p552", data: d, receivedAtMs });
            } else if (d.code === 556) {
              enqueueInbound({ kind: "p2p556", data: d, receivedAtMs });
            }
          } catch {
            // ignore parse error
          }
        };
        ws.onclose = () => {
          if (p2pWs !== ws) return;
          detachP2pSocket(ws);
          p2pWs = null;
          p2pOpenedAt = 0;
          updateConnHealth({ p2pWs: "closed" });
          if (!closedByCleanup) {
            scheduleP2pReconnect();
          }
        };
        ws.onerror = () => {
          if (p2pWs !== ws) return;
          try {
            ws.close();
          } catch {
            // ignore
          }
        };
      } catch {
        p2pWs = null;
        updateConnHealth({ p2pWs: "closed" });
        scheduleP2pReconnect();
      }
    };

    // Wolfx EEW WebSocket (server sends ~60s heartbeats; distinguish open state from verified message reception)
    const WOLFX_STALE_WARN_MS = 95000;
    const WOLFX_STALE_RECONNECT_MS = 130000;
    let wolfxWs: WebSocket | null = null;
    let wolfxRetry = 3000;
    let wolfxRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let wolfxConnectStartedAt = 0;
    let wolfxOpenedAt = 0;
    let wolfxLastMsgAt = 0;
    let wolfxVerified = false;
    let wolfxAwaitingReconnectConfirm = false;
    let wolfxHasConnectedOnce = false;

    const clearWolfxRetryTimer = () => {
      if (wolfxRetryTimer) {
        clearTimeout(wolfxRetryTimer);
        wolfxRetryTimer = null;
      }
    };

    const detachWolfxSocket = (ws: WebSocket) => {
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    };

    const scheduleWolfxReconnect = () => {
      if (closedByCleanup) return;
      if (wolfxRetryTimer) return;
      const delay = wolfxRetry;
      wolfxRetry = Math.min(wolfxRetry * 2, 30000);
      wolfxRetryTimer = setTimeout(() => {
        wolfxRetryTimer = null;
        connectWolfx(false);
      }, delay);
    };

    const connectWolfx = (force = false) => {
      if (closedByCleanup) return;
      if (
        !force &&
        wolfxWs &&
        (wolfxWs.readyState === WebSocket.OPEN || wolfxWs.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      clearWolfxRetryTimer();
      if (wolfxWs) {
        const old = wolfxWs;
        wolfxWs = null;
        detachWolfxSocket(old);
      }
      wolfxConnectStartedAt = Date.now();
      wolfxOpenedAt = 0;
      wolfxVerified = false;
      updateConnHealth({ wolfxWs: "connecting", wolfxVerified: false });
      try {
        const ws = new WebSocket(WOLFX_WS_URL);
        wolfxWs = ws;
        ws.onopen = () => {
          if (wolfxWs !== ws || closedByCleanup) return;
          wolfxConnectStartedAt = 0;
          wolfxOpenedAt = Date.now();
          wolfxVerified = false;
          updateConnHealth({ wolfxWs: "open", wolfxVerified: false });
          if (wolfxHasConnectedOnce) {
            void fetchEewHistory();
            void fetchInitialTsunamiBanner();
          }
          wolfxHasConnectedOnce = true;
        };
        ws.onmessage = (e) => {
          if (wolfxWs !== ws || closedByCleanup) return;
          try {
            const d = JSON.parse(e.data);
            if (!d || typeof d !== "object" || Array.isArray(d)) return;
            const now = Date.now();
            wolfxLastMsgAt = now;
            wolfxLastMsgAtRef.current = now;
            wolfxRetry = 3000;
            const wasUnverified = !wolfxVerified || wolfxAwaitingReconnectConfirm;
            wolfxVerified = true;
            wolfxAwaitingReconnectConfirm = false;
            updateConnHealth({ wolfxWs: "open", wolfxVerified: true });
            if (wasUnverified) {
              setStreamIssues((prev) =>
                prev.some((x) => x.code === "stream_stale")
                  ? prev.filter((x) => x.code !== "stream_stale")
                  : prev
              );
            }
            if (d.type === "heartbeat") {
              if (ws.readyState === WebSocket.OPEN) ws.send("ping");
              return;
            }
            if (d.type === "pong") return;
            const normW = normalizeWolfxEEW(d);
            if (normW && !normW.test) enqueueInbound({ kind: "wolfx", data: normW, receivedAtMs: now });
          } catch {
            // ignore
          }
        };
        ws.onclose = () => {
          if (wolfxWs !== ws) return;
          detachWolfxSocket(ws);
          wolfxWs = null;
          wolfxOpenedAt = 0;
          wolfxVerified = false;
          wolfxAwaitingReconnectConfirm = true;
          updateConnHealth({ wolfxWs: "closed", wolfxVerified: false });
          if (!closedByCleanup) {
            scheduleWolfxReconnect();
          }
        };
        ws.onerror = () => {
          if (wolfxWs !== ws) return;
          try {
            ws.close();
          } catch {
            // ignore
          }
        };
      } catch {
        wolfxWs = null;
        wolfxOpenedAt = 0;
        wolfxVerified = false;
        wolfxAwaitingReconnectConfirm = true;
        updateConnHealth({ wolfxWs: "closed", wolfxVerified: false });
        scheduleWolfxReconnect();
      }
    };

    // JMA Official SSE & DMDATA relay via Express server (auto-recovers if EventSource hits CLOSED on 500/502/restart)
    let jmaEs: EventSource | null = null;
    let jmaSseLastMsgAt = 0;
    let jmaRetry = 2000;
    let jmaRetryTimer: ReturnType<typeof setTimeout> | null = null;

    let dmdataPushInFlight = false;
    let lastDmdataPushAt = 0;
    const pushDmdataKeyIfConfigured = async (forcePush = false) => {
      if (PUBLIC_DISTRIBUTION) return;
      const savedKey = loadInitialDmdataKey();
      if (!savedKey) return;
      const now = Date.now();
      if (!forcePush && (dmdataPushInFlight || now - lastDmdataPushAt < 1500)) return;
      dmdataPushInFlight = true;
      lastDmdataPushAt = now;
      try {
        updateConnHealth({ dmdataConfigured: true, dmdataWs: "connecting", dmdataError: null });
        const r = await fetch("/api/dmdata/config", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Quake-Client": "1" },
          body: JSON.stringify({ clientId: dmdataClientIdRef.current, apiKey: savedKey }),
          signal: abortController.signal,
        });
        if (!r.ok) return;
        const j = (await r.json()) as {
          configured?: boolean;
          status?: "idle" | "connecting" | "open" | "closed";
          errorHint?: string;
        };
        if (!closedByCleanup) {
          updateConnHealth({
            dmdataConfigured: Boolean(j.configured),
            dmdataWs: j.status || "connecting",
            dmdataError: j.errorHint || null,
          });
        }
      } catch {
        // ignore transient startup failure
      } finally {
        dmdataPushInFlight = false;
      }
    };

    const clearJmaRetryTimer = () => {
      if (jmaRetryTimer) {
        clearTimeout(jmaRetryTimer);
        jmaRetryTimer = null;
      }
    };

    const onJmaHeartbeat = () => {
      if (closedByCleanup) return;
      jmaSseLastMsgAt = Date.now();
    };

    const onJmaReady = (e: Event) => {
      if (closedByCleanup) return;
      jmaRetry = 2000;
      jmaSseLastMsgAt = Date.now();
      jmaLastMsgAtRef.current = Date.now();
      updateConnHealth({ jmaSse: "open" });
      void pushDmdataKeyIfConfigured();
      try {
        const raw = (e as MessageEvent).data;
        if (typeof raw === "string" && raw) {
          const parsed = JSON.parse(raw) as {
            serverNow?: number;
            appVersion?: string;
            lastUpdateEvent?: AppUpdateReadyPayload | null;
          };
          if (typeof parsed?.appVersion === "string") {
            syncServerAppVersion(parsed.appVersion);
          }
          if (
            bootServerNowRef.current === null &&
            typeof parsed?.serverNow === "number" &&
            Number.isFinite(parsed.serverNow)
          ) {
            bootServerNowRef.current = parsed.serverNow;
          }
          if (parsed?.lastUpdateEvent) {
            queueAppUpdateIfNew(parsed.lastUpdateEvent, false);
          }
        }
      } catch {
        // ignore
      }
    };

    const onAppUpdateReady = (e: Event) => {
      if (closedByCleanup) return;
      try {
        const payload = JSON.parse((e as MessageEvent).data) as AppUpdateReadyPayload;
        if (payload?.version) {
          syncServerAppVersion(payload.version);
        }
        queueAppUpdateIfNew(payload, true);
      } catch {
        // ignore malformed update event
      }
    };

    const onJmaQuake = (e: Event) => {
      if (closedByCleanup) return;
      const receivedAtMs = Date.now();
      jmaSseLastMsgAt = receivedAtMs;
      jmaLastMsgAtRef.current = receivedAtMs;
      try {
        const ev = JSON.parse((e as MessageEvent).data) as QuakeEvent;
        if (
          ev &&
          typeof ev === "object" &&
          !Array.isArray(ev) &&
          !ev.test &&
          !isTestOrTrainingTelegram(ev as Record<string, any>)
        ) {
          enqueueInbound({ kind: "jma", data: ev, receivedAtMs });
        }
      } catch {
        // ignore
      }
    };

    const onDmdataStatus = (e: Event) => {
      if (closedByCleanup) return;
      try {
        const d = JSON.parse((e as MessageEvent).data) as {
          configured?: boolean;
          status?: "idle" | "connecting" | "open" | "closed";
          errorHint?: string | null;
        };
        if (!d || typeof d !== "object") return;
        updateConnHealth({
          dmdataConfigured: Boolean(d.configured),
          dmdataWs: d.status || "idle",
          dmdataError: d.errorHint ?? null,
        });
      } catch {
        // ignore
      }
    };

    const onDmdataEew = (e: Event) => {
      if (closedByCleanup) return;
      const receivedAtMs = Date.now();
      try {
        const ev = JSON.parse((e as MessageEvent).data) as QuakeEvent;
        if (
          ev &&
          typeof ev === "object" &&
          !Array.isArray(ev) &&
          !ev.test &&
          !isTestOrTrainingTelegram(ev as Record<string, any>)
        ) {
          updateConnHealth({ dmdataConfigured: true, dmdataWs: "open", dmdataLastMsgAt: receivedAtMs });
          enqueueInbound({ kind: "dmdataEew", data: ev, receivedAtMs });
        }
      } catch {
        // ignore
      }
    };

    const onDmdataQuake = (e: Event) => {
      if (closedByCleanup) return;
      const receivedAtMs = Date.now();
      try {
        const ev = JSON.parse((e as MessageEvent).data) as QuakeEvent;
        if (
          ev &&
          typeof ev === "object" &&
          !Array.isArray(ev) &&
          !ev.test &&
          !isTestOrTrainingTelegram(ev as Record<string, any>)
        ) {
          updateConnHealth({ dmdataConfigured: true, dmdataWs: "open", dmdataLastMsgAt: receivedAtMs });
          enqueueInbound({ kind: "dmdataQuake", data: ev, receivedAtMs });
        }
      } catch {
        // ignore
      }
    };

    const detachJmaSse = (es: EventSource) => {
      es.removeEventListener("ready", onJmaReady);
      es.removeEventListener("heartbeat", onJmaHeartbeat);
      es.removeEventListener("app_update_ready", onAppUpdateReady);
      es.removeEventListener("jma_quake", onJmaQuake);
      es.removeEventListener("dmdata_status", onDmdataStatus);
      es.removeEventListener("dmdata_eew", onDmdataEew);
      es.removeEventListener("dmdata_quake", onDmdataQuake);
      es.onerror = null;
      try {
        es.close();
      } catch {
        // ignore
      }
    };

    const scheduleJmaReconnect = () => {
      if (PUBLIC_DISTRIBUTION) return;
      if (closedByCleanup || jmaRetryTimer) return;
      const delay = jmaRetry;
      jmaRetry = Math.min(jmaRetry * 2, 30000);
      jmaRetryTimer = setTimeout(() => {
        jmaRetryTimer = null;
        connectJmaSse(false);
      }, delay);
    };

    const connectJmaSse = (force = false) => {
      if (PUBLIC_DISTRIBUTION) return;
      if (closedByCleanup) return;
      if (!force && jmaEs && jmaEs.readyState !== EventSource.CLOSED) {
        return;
      }
      clearJmaRetryTimer();
      if (jmaEs) {
        const old = jmaEs;
        jmaEs = null;
        detachJmaSse(old);
      }
      updateConnHealth({ jmaSse: "connecting" });
      try {
        const es = new EventSource(
          `/api/jma/stream?clientId=${encodeURIComponent(dmdataClientIdRef.current)}`
        );
        jmaEs = es;
        es.addEventListener("ready", onJmaReady);
        es.addEventListener("heartbeat", onJmaHeartbeat);
        es.addEventListener("app_update_ready", onAppUpdateReady);
        es.addEventListener("jma_quake", onJmaQuake);
        es.addEventListener("dmdata_status", onDmdataStatus);
        es.addEventListener("dmdata_eew", onDmdataEew);
        es.addEventListener("dmdata_quake", onDmdataQuake);
        es.onerror = () => {
          if (jmaEs !== es || closedByCleanup) return;
          if (es.readyState === EventSource.CLOSED) {
            detachJmaSse(es);
            jmaEs = null;
            updateConnHealth({ jmaSse: "closed" });
            scheduleJmaReconnect();
          } else {
            updateConnHealth({
              jmaSse: es.readyState === EventSource.OPEN ? "open" : "connecting",
            });
          }
        };
      } catch {
        jmaEs = null;
        updateConnHealth({ jmaSse: "closed" });
        scheduleJmaReconnect();
      }
    };

    connectP2p();
    connectWolfx();
    connectJmaSse();
    void pushDmdataKeyIfConfigured();
    void syncServerClock(abortController.signal);

    const fetchAppVersionStatus = async () => {
      if (PUBLIC_DISTRIBUTION) return;
      if (closedByCleanup) return;
      try {
        const res = await fetchJsonResilient<{
          version?: string;
          serverNow?: number;
          lastUpdateEvent?: AppUpdateReadyPayload | null;
        }>("/api/app-version", abortController.signal, 5000);
        if (!closedByCleanup && res.ok && res.data) {
          if (typeof res.data.version === "string") {
            syncServerAppVersion(res.data.version);
          }
          if (
            bootServerNowRef.current === null &&
            typeof res.data.serverNow === "number" &&
            Number.isFinite(res.data.serverNow)
          ) {
            bootServerNowRef.current = res.data.serverNow;
          }
          if (res.data.lastUpdateEvent) {
            queueAppUpdateIfNew(res.data.lastUpdateEvent, false);
          }
        }
      } catch {
        // ignore
      }
    };

    void fetchAppVersionStatus();

    const syncAll = (clockMinIntervalMs = 300_000, forceWs = false) => {
      void requestWakeLock();
      void syncServerClock(abortController.signal, clockMinIntervalMs);
      if (stationRegistryRef.current.list.length === 0) {
        void loadStations();
      }
      connectP2p(forceWs);
      connectWolfx(forceWs);
      connectJmaSse(forceWs);
      void fetchP2pHistory();
      void fetchJmaFeed(false);
      void fetchEewHistory();
      void fetchInitialTsunamiBanner();
      void fetchAppVersionStatus();
    };

    const onOnline = () => {
      syncAll(15_000, true);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        replayLastRef.current = performance.now();
        soundCtrlRef.current.unlock();
        syncAll(300_000);

        const run = historicalRunRef.current;
        if (run.event && run.timer && run.promptTimerStartedAt > 0 && !run.paused) {
          const remainReal = recomputeRemainingRealMs(
            run.promptRemainingMs,
            run.promptTimerStartedAt,
            run.phaseTimerSpeed,
            Date.now()
          );
          if (remainReal <= 0) {
            clearHistoricalTimers(run);
            const onAdvance = run.phaseOnAdvance;
            run.phaseOnAdvance = null;
            if (onAdvance) onAdvance();
          } else {
            const speed = run.phaseTimerSpeed > 0 ? run.phaseTimerSpeed : 1;
            const wallDelayMs = computeScaledPhaseDelayMs(remainReal, speed, 120);
            if (run.timer) clearTimeout(run.timer);
            run.timer = setTimeout(() => {
              const cur = historicalRunRef.current;
              clearHistoricalTimers(cur);
              const fn = cur.phaseOnAdvance;
              cur.phaseOnAdvance = null;
              if (fn) fn();
            }, wallDelayMs);
          }
        }

        const pastSeq = pastEewRunRef.current;
        if (pastSeq.active && pastSeq.timer && pastSeq.promptStartedAt > 0 && !pastSeq.paused) {
          const remainReal = recomputeRemainingRealMs(
            pastSeq.promptRemainingMs,
            pastSeq.promptStartedAt,
            pastSeq.phaseActiveSpeed,
            Date.now()
          );
          if (remainReal <= 0) {
            if (pastSeq.timer) {
              clearTimeout(pastSeq.timer);
              pastSeq.timer = null;
            }
            if (pastSeq.promptInterval) {
              clearInterval(pastSeq.promptInterval);
              pastSeq.promptInterval = null;
            }
            const fn = pastSeq.phaseOnAdvance;
            pastSeq.phaseOnAdvance = null;
            if (fn) fn(pastSeq.runId);
          } else {
            const speed = pastSeq.phaseActiveSpeed > 0 ? pastSeq.phaseActiveSpeed : 1;
            const wallDelayMs = computeScaledPhaseDelayMs(remainReal, speed, 120);
            if (pastSeq.timer) clearTimeout(pastSeq.timer);
            pastSeq.timer = setTimeout(() => {
              const cur = pastEewRunRef.current;
              if (cur.timer) {
                clearTimeout(cur.timer);
                cur.timer = null;
              }
              if (cur.promptInterval) {
                clearInterval(cur.promptInterval);
                cur.promptInterval = null;
              }
              const fn = cur.phaseOnAdvance;
              cur.phaseOnAdvance = null;
              if (fn) fn(cur.runId);
            }, wallDelayMs);
          }
        }
      }
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);

    const clockTimer = setInterval(() => {
      void syncServerClock(abortController.signal, 300_000);
    }, 600_000);
    const versionPollTimer = setInterval(() => {
      void fetchAppVersionStatus();
    }, 180_000);
    const histTimer = setInterval(() => {
      void fetchP2pHistory();
      void fetchJmaFeed(false);
      void fetchInitialTsunamiBanner();
    }, 30000);
    const eewTimer = setInterval(() => {
      void fetchEewHistory();
    }, 60000);
    const liveEewExpiryTimer = setInterval(expireLiveEewTracks, 1000);
    const healthTimer = setInterval(() => {
      const now = Date.now();
      const ch = connHealthRef.current;
      const issues: AnomalyIssue[] = [];

      const wolfxSilenceMs =
        wolfxWs && wolfxWs.readyState === WebSocket.OPEN
          ? wolfxVerified && wolfxLastMsgAt >= wolfxOpenedAt && wolfxLastMsgAt > 0
            ? now - wolfxLastMsgAt
            : wolfxOpenedAt > 0
              ? now - wolfxOpenedAt
              : 0
          : 0;

      if (
        wolfxWs &&
        ((wolfxWs.readyState === WebSocket.OPEN && wolfxSilenceMs > WOLFX_STALE_RECONNECT_MS) ||
          (wolfxWs.readyState === WebSocket.CONNECTING &&
            wolfxConnectStartedAt > 0 &&
            now - wolfxConnectStartedAt > 20000) ||
          wolfxWs.readyState === WebSocket.CLOSING)
      ) {
        const staleWs = wolfxWs;
        wolfxWs = null;
        detachWolfxSocket(staleWs);
        wolfxConnectStartedAt = 0;
        wolfxOpenedAt = 0;
        wolfxVerified = false;
        wolfxAwaitingReconnectConfirm = true;
        updateConnHealth({ wolfxWs: "closed", wolfxVerified: false });
        connectWolfx(true);
      } else if ((!wolfxWs || wolfxWs.readyState === WebSocket.CLOSED) && !wolfxRetryTimer) {
        scheduleWolfxReconnect();
      }
      if (
        p2pWs &&
        ((p2pWs.readyState === WebSocket.CONNECTING &&
          p2pConnectStartedAt > 0 &&
          now - p2pConnectStartedAt > 20000) ||
          p2pWs.readyState === WebSocket.CLOSING ||
          (p2pWs.readyState === WebSocket.OPEN &&
            p2pOpenedAt > 0 &&
            now - Math.max(p2pOpenedAt, p2pLastMsgAtRef.current) >
              P2P_SILENCE_RECONNECT_MS))
      ) {
        const staleP2p = p2pWs;
        p2pWs = null;
        detachP2pSocket(staleP2p);
        p2pConnectStartedAt = 0;
        updateConnHealth({ p2pWs: "closed" });
        connectP2p(true);
      } else if ((!p2pWs || p2pWs.readyState === WebSocket.CLOSED) && !p2pRetryTimer) {
        scheduleP2pReconnect();
      }
      if (
        jmaEs &&
        jmaEs.readyState === EventSource.OPEN &&
        jmaSseLastMsgAt > 0 &&
        now - jmaSseLastMsgAt > 70_000
      ) {
        // Half-open SSE: server heartbeats every 20s, so 70s of silence
        // means the stream is dead even though it still looks open.
        const staleEs = jmaEs;
        jmaEs = null;
        jmaSseLastMsgAt = 0;
        detachJmaSse(staleEs);
        updateConnHealth({ jmaSse: "closed" });
        connectJmaSse(true);
      } else if ((!jmaEs || jmaEs.readyState === EventSource.CLOSED) && !jmaRetryTimer) {
        scheduleJmaReconnect();
      }

      if (now - wsBootAt > 12000 && ch.wolfxWs !== "open" && ch.p2pWs !== "open") {
        issues.push({
          code: "stream_down",
          severity: "error",
          message: "EEWストリーム全切断",
        });
      }
      if (wolfxWs && wolfxWs.readyState === WebSocket.OPEN && wolfxSilenceMs > WOLFX_STALE_WARN_MS) {
        issues.push({
          code: "stream_stale",
          severity: "warn",
          message: `Wolfx更新停止(${Math.round(wolfxSilenceMs / 1000)}s)`,
        });
      } else if (
        wolfxAwaitingReconnectConfirm &&
        wolfxWs &&
        wolfxWs.readyState === WebSocket.OPEN &&
        !wolfxVerified
      ) {
        issues.push({
          code: "stream_stale",
          severity: "warn",
          message: "Wolfx再接続後 受信確認待ち",
        });
      }
      const pollRefMs = lastPollOkAtRef.current || wsBootAt;
      if (now - pollRefMs > 45000) {
        issues.push({
          code: "poll_stale",
          severity: "warn",
          message: `API更新停滞(${Math.round((now - pollRefMs) / 1000)}s)`,
        });
      }

      if (!replayActiveRef.current && liveEewTracksRef.current.size > 0) {
        if (replayTestHoldRef.current) {
          let expiredAny = false;
          for (const t of liveEewTracksRef.current.values()) {
            if (t.cancelled || now - t.expiresAt > 900_000) {
              mapRef.current?.removeWave(t.waveId);
              mapRef.current?.removeWave("EEW_" + t.groupKey);
              expiredAny = true;
            }
          }
          if (expiredAny) {
            syncLiveTrackAggregates();
          }
        } else {
          expireLiveEewTracks();
        }
      }
      if (pendingAppUpdateRef.current) {
        tryExecutePendingAutoReload();
      }

      const track = activeLiveEewTrackRef.current;
      if (
        !replayActiveRef.current &&
        historicalRunRef.current.phase !== "eew" &&
        track &&
        !track.isFinal &&
        !track.cancelled &&
        now - track.lastUpdateAt > 30000 &&
        syncedNowMs() - track.originMs < 180000
      ) {
        issues.push({
          code: "eew_stalled",
          severity: "warn",
          message: `EEW続報途絶(${Math.round((now - track.lastUpdateAt) / 1000)}s)`,
        });
      }

      setStreamIssues((prev) => {
        if (
          prev.length === issues.length &&
          prev.every(
            (x, i) =>
              x.code === issues[i].code &&
              x.severity === issues[i].severity &&
              x.message === issues[i].message
          )
        ) {
          return prev;
        }
        return issues;
      });

      if (
        replayActiveRef.current &&
        !historicalRunRef.current.paused &&
        document.visibilityState === "visible"
      ) {
        const wd = replayWatchdogRef.current;
        if (wd.lastCheckWallMs > 0 && now - wd.lastCheckWallMs >= 1800) {
          if (Math.abs(replayElapsedRef.current - wd.lastCheckElapsed) < 1e-6) {
            setReplayHealthIssues([
              {
                code: "replay_stalled",
                severity: "error",
                message: "再生時計更新停止検知",
              },
            ]);
          }
        }
        wd.lastCheckWallMs = now;
        wd.lastCheckElapsed = replayElapsedRef.current;
      }
    }, 4000);

    return () => {
      closedByCleanup = true;
      abortController.abort();
      fetchAbortRef.current = null;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      inboundQueue.length = 0;
      trackedTimers.forEach((t) => clearTimeout(t));
      trackedTimers.clear();
      clearTimeout(markerTimer);
      clearP2pRetryTimer();
      clearWolfxRetryTimer();
      clearJmaRetryTimer();
      clearPastEewSequence();
      clearHistoricalTimers(historicalRunRef.current);
      cancelScheduledCameraMove();
      clearInterval(clockTimer);
      clearInterval(versionPollTimer);
      clearInterval(histTimer);
      clearInterval(eewTimer);
      clearInterval(liveEewExpiryTimer);
      clearInterval(healthTimer);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
      if (p2pWs) {
        detachP2pSocket(p2pWs);
        p2pWs = null;
      }
      if (wolfxWs) {
        detachWolfxSocket(wolfxWs);
        wolfxWs = null;
      }
      if (jmaEs) {
        detachJmaSse(jmaEs);
        jmaEs = null;
      }
      Object.values(soundFilesRef.current).forEach((entry) => {
        if (entry?.url) URL.revokeObjectURL(entry.url);
      });
      soundCtrlRef.current.dispose();
      const wl = wakeLockRef.current;
      wakeLockRef.current = null;
      if (wl) void wl.release().catch(() => {});
    };
  }, [
    cancelScheduledCameraMove,
    clearPastEewSequence,
    displayEarthquake,
    expireLiveEewTracks,
    applyTsunami552,
    fetchEewHistory,
    fetchInitialHistory,
    fetchInitialTsunamiBanner,
    fetchJmaFeed,
    fetchP2pHistory,
    handleIncomingEew,
    ingestConfirmedEvents,
    queueAppUpdateIfNew,
    replayBusy,
    requestWakeLock,
    syncLiveTrackAggregates,
    syncServerAppVersion,
    tryExecutePendingAutoReload,
    updateConnHealth,
  ]);

  // Actions (memoized via refs to preserve stable prop identities for React.memo children)
  const resetReplay = useCallback(() => {
    clearPastEewSequence();
    cancelScheduledCameraMove();
    resetTsunamiSoundCache();
    resetHistoricalRunState();
    setHistoricalRunState((prev) =>
      !prev.event && prev.index === 0 && !prev.phase && !prev.paused
        ? prev
        : { event: null, index: 0, phase: "", paused: false }
    );
    clearCancelState();
    soundCtrlRef.current.stop({ clearTsunami: true });
    setIsPaused((prev) => (prev ? false : prev));
    setSelectedEewKey((prev) => (prev === null ? prev : null));
    setReplayHealthIssues((prev) => (prev.length ? [] : prev));
    setEventAnomalies((prev) => (prev.length ? [] : prev));
    isDemoFallbackRef.current = false;
    replayActiveRef.current = false;
    setReplayActive((prev) => (prev ? false : prev));
    replayElapsedRef.current = 0;
    replayTestHoldRef.current = false;
    setFollowLatest(true);
    followLatestRef.current = true;
    setShowPWave(false);
    setShowSWave(true);
    mapRef.current?.clearIntensity();
    replayClockStore.set("ライブ監視中");

    restoreLiveMonitorScreen();
  }, [
    cancelScheduledCameraMove,
    clearCancelState,
    clearPastEewSequence,
    resetHistoricalRunState,
    restoreLiveMonitorScreen,
  ]);

  const selectConfirmedEvent = useCallback(
    (index: number, evOverride?: QuakeEvent) => {
      clearPastEewSequence();
      cancelScheduledCameraMove();
      resetTsunamiSoundCache();
      resetHistoricalRunState();
      setHistoricalRunState((prev) =>
        !prev.event && prev.index === 0 && !prev.phase && !prev.paused
          ? prev
          : { event: null, index: 0, phase: "", paused: false }
      );
      isDemoFallbackRef.current = false;
      replayActiveRef.current = false;
      setReplayActive((prev) => (prev ? false : prev));
      replayElapsedRef.current = 0;
      replayTestHoldRef.current = false;
      setReplayHealthIssues((prev) => (prev.length ? [] : prev));
      setEventAnomalies((prev) => (prev.length ? [] : prev));
      setIsPaused((prev) => (prev ? false : prev));
      setSelectedEewKey((prev) => (prev === null ? prev : null));
      replayClockStore.set("ライブ監視中");
      const consolidatedAll = consolidateConfirmedHistoryList(historyRef.current);
      const data = evOverride || consolidatedAll[index] || historyRef.current[index];
      if (!data) {
        resetReplay();
        return;
      }
      const latestItem = consolidatedAll[0] || historyRef.current[0];
      const isLatestEvent = Boolean(
        (index === 0 && !evOverride) ||
          (latestItem &&
            ((idOf(data) && idOf(data) === idOf(latestItem)) || areConfirmedSiblingReports(data, latestItem)))
      );
      if (isLatestEvent) {
        setFollowLatest((prev) => (prev ? prev : true));
        followLatestRef.current = true;
        displayEarthquake(data, false);
        const keepOverview =
          data.issue?.type === "ScalePrompt" ||
          (data.issue?.type === "Destination" && (data.points?.length || 0) > 0);
        if (!keepOverview && autoFollowRef.current) {
          scheduleCameraMove(() => focusLatest(data));
        }
      } else {
        setFollowLatest((prev) => (prev ? false : prev));
        followLatestRef.current = false;
        displayEarthquake(data, autoFollowRef.current);
      }
    },
    [
      cancelScheduledCameraMove,
      clearPastEewSequence,
      displayEarthquake,
      focusLatest,
      resetReplay,
      scheduleCameraMove,
    ]
  );

  const handleSelectConfirmedSideReport = useCallback(
    (item: ConfirmedSideReportItem, origIdx: number) => {
      const seq = pastEewRunRef.current;
      if (
        seq.active &&
        (seq.phase === "prompt" || seq.phase === "dest" || seq.phase === "detail")
      ) {
        seq.promptRemainingMs = recomputeRemainingRealMs(
          seq.promptRemainingMs,
          seq.promptStartedAt,
          seq.phaseActiveSpeed,
          Date.now()
        );
        if (seq.timer) {
          clearTimeout(seq.timer);
          seq.timer = null;
        }
        if (seq.promptInterval) {
          clearInterval(seq.promptInterval);
          seq.promptInterval = null;
        }
        seq.paused = true;
        setIsPaused(true);
        setPastEewReplayState((prev) =>
          prev ? { ...prev, activeConfirmedKey: item.key } : prev
        );
        const keepSquaresIncremental =
          item.stage === "destination" && selectedRef.current?.issue?.type === "ScalePrompt";
        displayEarthquake(item.event, false, false, {
          incremental: keepSquaresIncremental,
          preserveZoom: keepSquaresIncremental,
          preservePopup: keepSquaresIncremental,
        });
        replayClockStore.set(
          item.stage === "prompt"
            ? "震度速報"
            : item.stage === "destination"
              ? "震源情報"
              : "各地の震度"
        );
        return;
      }
      selectConfirmedEvent(origIdx, item.event);
    },
    [displayEarthquake, selectConfirmedEvent]
  );

  const stepPreviousConfirmed = useCallback(
    async (highOnly: boolean, fromDateLabel?: string) => {
      const buildConsolidated = (sourceList: QuakeEvent[]) =>
        consolidateConfirmedHistoryList(sourceList).filter((d) => {
          const rowId = idOf(d);
          if (String(rowId || "").startsWith("HIST_") || d.test || (d as any).isTest) return false;
          return !highOnly || (n(d.earthquake?.maxScale) || 0) >= 50;
        });

      const curHist = historyRef.current;
      const items = buildConsolidated(curHist);
      const dates = Array.from(
        new Set(
          items
            .map((d) => jpDateOf(d.earthquake?.time || d.time, 0))
            .filter((lbl) => lbl && lbl !== "地震情報")
        )
      );

      if (fromDateLabel) {
        const cachedNextDate = resolveAdjacentDateStep(dates, fromDateLabel, "prev");
        if (cachedNextDate) {
          const targetItem = items.find(
            (d) => jpDateOf(d.earthquake?.time || d.time, 0) === cachedNextDate
          );
          if (targetItem) {
            const origIdx = curHist.findIndex((h) => idOf(targetItem) && idOf(h) === idOf(targetItem));
            selectConfirmedEvent(origIdx >= 0 ? origIdx : 0, targetItem);
            return;
          }
        }
      } else if (items.length > 0) {
        const curSel = selectedRef.current;
        const curIdx = curSel
          ? items.findIndex((d) => (idOf(curSel) && idOf(d) === idOf(curSel)) || areConfirmedSiblingReports(d, curSel))
          : -1;
        if (curIdx >= 0 && curIdx < items.length - 1) {
          const targetItem = items[curIdx + 1];
          const origIdx = curHist.findIndex((h) => idOf(targetItem) && idOf(h) === idOf(targetItem));
          selectConfirmedEvent(origIdx >= 0 ? origIdx : 0, targetItem);
          return;
        }
      }

      if (confirmedPrevPageBusyRef.current) return;
      confirmedPrevPageBusyRef.current = true;
      try {
        let oldestMs = Infinity;
        for (const ev of curHist) {
          const ms = extractOriginMs(ev) || parseJstTimeMs(ev.time);
          if (Number.isFinite(ms) && ms < oldestMs) oldestMs = ms;
        }
        if (!Number.isFinite(oldestMs)) oldestMs = syncedNowMs();

        let cursorMs =
          confirmedPrevCursorMsRef.current !== null
            ? Math.min(confirmedPrevCursorMsRef.current, oldestMs)
            : oldestMs;

        const toJstYmdCompact = (ms: number): string => {
          const d = new Date(ms + 9 * 3600_000);
          const p = (v: number) => String(v).padStart(2, "0");
          return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
        };

        const lookbackDays = highOnly ? 45 : 14;
        for (let attempt = 0; attempt < 2; attempt++) {
          const untilYmd = toJstYmdCompact(cursorMs);
          const sinceMs = cursorMs - lookbackDays * 86_400_000;
          const sinceYmd = toJstYmdCompact(sinceMs);
          const params = new URLSearchParams({
            limit: "100",
            since_date: sinceYmd,
            until_date: untilYmd,
          });
          if (highOnly) params.set("min_scale", "50");

          const res = await fetchJsonResilient<QuakeEvent[]>(
            `https://api.p2pquake.net/v2/jma/quake?${params.toString()}`,
            fetchAbortRef.current?.signal,
            9000
          );
          if (!res.ok || !Array.isArray(res.data)) break;

          const validRaw = res.data
            .filter(
              (x) =>
                x &&
                typeof x === "object" &&
                (x.code === undefined || x.code === 551) &&
                !isTestOrTrainingTelegram(x as Record<string, any>)
            )
            .map((x) => ({ ...x, source: "P2P" as const, receivedVia: "P2Pアーカイブ" }));

          if (validRaw.length === 0) {
            confirmedPrevCursorMsRef.current = sinceMs - 86_400_000;
            cursorMs = sinceMs - 86_400_000;
            if (highOnly) break;
            continue;
          }

          let minFetchedMs = Infinity;
          for (const x of validRaw) {
            const ms = extractOriginMs(x) || parseJstTimeMs(x.time);
            if (Number.isFinite(ms) && ms < minFetchedMs) minFetchedMs = ms;
          }
          if (
            Number.isFinite(minFetchedMs) &&
            toJstYmdCompact(minFetchedMs) === untilYmd &&
            validRaw.length >= 90
          ) {
            confirmedPrevCursorMsRef.current = cursorMs - 86_400_000;
          } else if (Number.isFinite(minFetchedMs) && validRaw.length >= 90) {
            confirmedPrevCursorMsRef.current = minFetchedMs;
          } else {
            confirmedPrevCursorMsRef.current = sinceMs - 86_400_000;
          }

          setFollowLatest((prev) => (prev ? false : prev));
          followLatestRef.current = false;
          ingestConfirmedEvents(validRaw, true);

          const updatedItems = buildConsolidated(historyRef.current);
          const updatedDates = Array.from(
            new Set(
              updatedItems
                .map((d) => jpDateOf(d.earthquake?.time || d.time, 0))
                .filter((lbl) => lbl && lbl !== "地震情報")
            )
          );
          const stepped = fromDateLabel
            ? resolveAdjacentDateStep(updatedDates, fromDateLabel, "prev")
            : updatedDates.find((d) => !dates.includes(d)) || updatedDates[updatedDates.length - 1];
          if (stepped) {
            const targetItem = updatedItems.find(
              (d) => jpDateOf(d.earthquake?.time || d.time, 0) === stepped
            );
            if (targetItem) {
              const origIdx = historyRef.current.findIndex((h) => idOf(targetItem) && idOf(h) === idOf(targetItem));
              selectConfirmedEvent(origIdx >= 0 ? origIdx : 0, targetItem);
            }
            break;
          }

          cursorMs = confirmedPrevCursorMsRef.current ?? sinceMs - 86_400_000;
        }
      } finally {
        confirmedPrevPageBusyRef.current = false;
      }
    },
    [ingestConfirmedEvents, selectConfirmedEvent]
  );

  const pauseReplay = useCallback(() => {
    const run = historicalRunRef.current;
    if (run.event && run.phase && run.phase !== "done" && run.phase !== "cancelled") {
      if (!run.paused) {
        if (run.phase === "prompt" || run.phase === "dest" || run.phase === "detail") {
          run.promptRemainingMs = recomputeRemainingRealMs(
            run.promptRemainingMs,
            run.promptTimerStartedAt,
            run.phaseTimerSpeed,
            Date.now()
          );
        }
        run.paused = true;
        replayActiveRef.current = false;
        setReplayActive(false);
        clearHistoricalTimers(run);
        setReplayHealthIssues([]);
        setIsPaused(true);
        setHistoricalRunState((p) => ({ ...p, paused: true }));
      } else {
        run.paused = false;
        replayLastRef.current = performance.now();
        replayWatchdogRef.current = {
          lastElapsed: replayElapsedRef.current,
          lastAdvanceWallMs: Date.now(),
          lastCheckElapsed: replayElapsedRef.current,
          lastCheckWallMs: Date.now(),
        };
        setReplayHealthIssues([]);
        setIsPaused(false);
        setHistoricalRunState((p) => ({ ...p, paused: false }));
        if (run.phase === "eew") {
          replayActiveRef.current = true;
          setReplayActive(true);
        } else if (run.phase === "prompt" || run.phase === "dest" || run.phase === "detail") {
          const remainReal = Math.max(0, run.promptRemainingMs || 0);
          const onAdvance =
            run.phaseOnAdvance ||
            (run.phase === "prompt"
              ? (() => {
                  const totalPromptSteps = run.event.scalePromptReports?.length || 0;
                  return totalPromptSteps > 0 && run.promptStep < totalPromptSteps
                    ? () => historicalPromptStepRef.current(run.promptStep)
                    : () => historicalDestinationStepRef.current();
                })()
              : run.phase === "dest"
                ? () => historicalDetailStepRef.current(0)
                : () => historicalDetailStepRef.current(run.detailStep || 0));
          const label =
            run.phaseClockLabel ||
            (run.phase === "dest" ? "震源情報" : run.phase === "detail" ? "震度詳報" : "震度速報");
          if (remainReal > 0) {
            scheduleHistoricalPhaseTimer(label, remainReal, onAdvance);
          } else {
            run.phaseOnAdvance = null;
            onAdvance();
          }
        }
      }
      return;
    }
    const pastSeq = pastEewRunRef.current;
    if (!run.event && pastSeq.active) {
      if (
        pastSeq.phase === "waiting_prompt" ||
        pastSeq.phase === "prompt" ||
        pastSeq.phase === "dest" ||
        pastSeq.phase === "detail"
      ) {
        const activePhase = pastSeq.phase;
        const clockPrefix =
          activePhase === "waiting_prompt"
            ? "震度速報待ち"
            : activePhase === "prompt"
              ? "震度速報"
              : activePhase === "dest"
                ? "震源情報"
                : "各地の震度";
        const onAdvance = (expectedRunId: number) => {
          if (activePhase === "waiting_prompt") {
            transitionPastEewToPrompt(expectedRunId);
          } else if (activePhase === "prompt") {
            transitionPastEewToDestination(expectedRunId);
          } else if (activePhase === "dest") {
            transitionPastEewToDetail(expectedRunId);
          } else {
            finishPastEewReplayToLive(expectedRunId);
          }
        };
        if (!pastSeq.paused) {
          pastSeq.promptRemainingMs = recomputeRemainingRealMs(
            pastSeq.promptRemainingMs,
            pastSeq.promptStartedAt,
            pastSeq.phaseActiveSpeed,
            Date.now()
          );
          pastSeq.paused = true;
          if (pastSeq.timer) {
            clearTimeout(pastSeq.timer);
            pastSeq.timer = null;
          }
          if (pastSeq.promptInterval) {
            clearInterval(pastSeq.promptInterval);
            pastSeq.promptInterval = null;
          }
          setIsPaused(true);
        } else {
          pastSeq.paused = false;
          setIsPaused(false);
          const remainReal = Math.max(0, pastSeq.promptRemainingMs || 0);
          const expectedRunId = pastSeq.runId;
          const resolvedOnAdvance = pastSeq.phaseOnAdvance || onAdvance;
          const resolvedPrefix = pastSeq.phaseClockPrefix || clockPrefix;
          if (remainReal > 0) {
            schedulePastEewPhaseTimer(
              expectedRunId,
              activePhase,
              resolvedPrefix,
              remainReal,
              resolvedOnAdvance
            );
          } else {
            pastSeq.phaseOnAdvance = null;
            resolvedOnAdvance(expectedRunId);
          }
        }
        return;
      }
      if (pastSeq.phase !== "eew") {
        return;
      }
    }
    // Only toggle single historical EEW wave replay when one is actually active in EEW phase; no-op when idle/done/cancelled/prompt.
    if (run.event || !replayTestHoldRef.current) {
      return;
    }
    const next = !replayActiveRef.current;
    replayActiveRef.current = next;
    setReplayActive(next);
    setReplayHealthIssues([]);
    if (pastSeq.active && pastSeq.phase === "eew") {
      pastSeq.paused = !next;
    }
    if (next) {
      replayLastRef.current = performance.now();
      replayWatchdogRef.current = {
        lastElapsed: replayElapsedRef.current,
        lastAdvanceWallMs: Date.now(),
        lastCheckElapsed: replayElapsedRef.current,
        lastCheckWallMs: Date.now(),
      };
    }
    setIsPaused(!next);
  }, [
    clearHistoricalTimers,
    finishPastEewReplayToLive,
    scheduleHistoricalPhaseTimer,
    schedulePastEewPhaseTimer,
    transitionPastEewToDestination,
    transitionPastEewToDetail,
    transitionPastEewToPrompt,
  ]);

  const updateActiveEewTimelinesForUserLoc = useCallback((nextLoc: UserLocation) => {
    if (liveEewTracksRef.current.size > 0) {
      const nowW = Date.now();
      let maxExp = 0;
      for (const track of liveEewTracksRef.current.values()) {
        const th = track.eventSnapshot.earthquake?.hypocenter || {};
        const nextExp = computeLiveEewExpiresAt({
          firstActivatedAtMs: track.firstActivatedAt,
          lastUpdateAtMs: track.lastUpdateAt,
          originMs: track.originMs,
          depthKm: n(th.depth) ?? 10,
          hypoLat: n(th.latitude),
          hypoLon: n(th.longitude),
          userLoc: nextLoc,
          nowMs: nowW,
        });
        track.expiresAt = nextExp;
        if (nextExp > maxExp) maxExp = nextExp;
      }
      if (maxExp > 0) {
        liveEEWUntilRef.current = maxExp;
      }
    }
    const seq = pastEewRunRef.current;
    if (!seq.active || seq.phase !== "eew" || !seq.entry) return;
    const h = seq.entry.data.earthquake?.hypocenter || {};
    const targets = resolvePastEewReplayTargets(seq.entry.data, historyRef.current);
    const plan = computePastEewTimeline({
      eewData: seq.entry.data,
      steps: seq.steps,
      targets,
      depthKm: Math.max(0, n(h.depth) ?? 10),
      hypoLat: n(h.latitude),
      hypoLon: n(h.longitude),
      userLoc: nextLoc,
    });
    seq.phase1EndElapsedSec = plan.phase1EndElapsedSec;
    seq.waitForPromptSec = plan.waitForPromptSec;
    seq.promptToDestDelaySec = plan.promptToDestDelaySec;
    seq.destToDetailDelaySec = plan.destToDetailDelaySec;
    seq.promptToDetailDelaySec = plan.promptToDetailDelaySec;
    seq.detailHoldSec = plan.detailHoldSec;
  }, []);

  // User Location / Arrival HUD handlers
  const toggleArrivalEnabled = useCallback((nextVal?: boolean) => {
    if (PUBLIC_DISTRIBUTION) return;
    const curLoc = userLocRef.current;
    const want = nextVal !== undefined ? nextVal : !curLoc.enabled;
    if (want && (curLoc.lat === null || curLoc.lon === null)) {
      setOpenDrawer("settings");
      setArrivalInfoOverride("先に住所を設定するかGPSで現在地を取得してください");
      return;
    }
    const nextLoc = { ...curLoc, enabled: want };
    setUserLoc(nextLoc);
    userLocRef.current = nextLoc;
    saveUserLocStorage(nextLoc);
    mapRef.current?.syncUserMarker(nextLoc);
    setArrivalInfoOverride(null);
    if (historicalRunRef.current.event && historicalRunRef.current.phase === "eew") {
      historicalRunRef.current.targetSec = computeReplayTargetElapsed(
        historicalRunRef.current.event,
        nextLoc
      ).targetSec;
    }
    updateActiveEewTimelinesForUserLoc(nextLoc);
  }, [updateActiveEewTimelinesForUserLoc]);

  const handleSearchAddress = useCallback(async (rawQuery: string) => {
    if (PUBLIC_DISTRIBUTION) return;
    const q = rawQuery.trim();
    if (!q) {
      setArrivalInfoOverride("住所または市区町村名を入力してください");
      return;
    }
    setArrivalInfoOverride("住所を検索中...");

    searchAbortRef.current?.abort();
    const ctrl = new AbortController();
    searchAbortRef.current = ctrl;

    let hit: { label: string; lat: number; lon: number } | null = null;
    const ll = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,、\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (ll) {
      const lat = Number(ll[1]);
      const lon = Number(ll[2]);
      if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        hit = { label: `${lat.toFixed(3)}, ${lon.toFixed(3)}`, lat, lon };
      }
    }

    if (!hit) {
      const geocodeRes = await fetchJsonResilient<
        Array<{ geometry?: { coordinates?: [number, number] }; properties?: { title?: string } }>
      >(
        "https://msearch.gsi.go.jp/address-search/AddressSearch?q=" + encodeURIComponent(q),
        ctrl.signal,
        8000
      );
      if (ctrl.signal.aborted) return;
      if (geocodeRes.ok && Array.isArray(geocodeRes.data) && geocodeRes.data.length) {
        const coords = geocodeRes.data[0]?.geometry?.coordinates;
        if (Array.isArray(coords)) {
          const lon = Number(coords[0]);
          const lat = Number(coords[1]);
          if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
            hit = { label: geocodeRes.data[0].properties?.title || q, lat, lon };
          }
        }
      }
    }
    if (ctrl.signal.aborted) return;

    if (!hit) {
      const nq = normStationName(q);
      for (const [k, st] of stationRegistryRef.current.byName) {
        if (k.includes(nq) || nq.includes(k)) {
          hit = { label: q, lat: st.lat, lon: st.lon };
          break;
        }
      }
    }

    if (!hit) {
      let bestRef: [string, number, number] | null = null;
      for (const r of AREA_REF) {
        const rk = norm(r[0]);
        if ((norm(q).includes(rk) || rk.includes(norm(q))) && (!bestRef || rk.length > norm(bestRef[0]).length)) {
          bestRef = r;
        }
      }
      if (bestRef) hit = { label: bestRef[0] + "付近", lat: bestRef[1], lon: bestRef[2] };
    }

    if (!hit) {
      setArrivalInfoOverride("住所が見つかりませんでした（例: 東京都千代田区 / 札幌市）");
      return;
    }

    const nextLoc: UserLocation = {
      enabled: true,
      query: q,
      label: hit.label,
      lat: hit.lat,
      lon: hit.lon,
    };
    setUserLoc(nextLoc);
    userLocRef.current = nextLoc;
    saveUserLocStorage(nextLoc);
    mapRef.current?.syncUserMarker(nextLoc);
    mapRef.current?.flyTo(hit.lat, hit.lon, 6.5, 0.2);
    setArrivalInfoOverride(null);
    if (historicalRunRef.current.event && historicalRunRef.current.phase === "eew") {
      historicalRunRef.current.targetSec = computeReplayTargetElapsed(
        historicalRunRef.current.event,
        nextLoc
      ).targetSec;
    }
    updateActiveEewTimelinesForUserLoc(nextLoc);
  }, [updateActiveEewTimelinesForUserLoc]);

  const handleRequestGps = useCallback(() => {
    if (PUBLIC_DISTRIBUTION) return;
    if (!navigator.geolocation) {
      setArrivalInfoOverride("このブラウザは位置情報取得に対応していません");
      return;
    }
    setArrivalInfoOverride("現在地を取得中...");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          setArrivalInfoOverride("現在地の座標が不正なため取得できませんでした");
          return;
        }
        const nextLoc: UserLocation = {
          enabled: true,
          query: "現在地",
          label: "現在地",
          lat,
          lon,
        };
        setUserLoc(nextLoc);
        userLocRef.current = nextLoc;
        saveUserLocStorage(nextLoc);
        mapRef.current?.syncUserMarker(nextLoc);
        mapRef.current?.flyTo(lat, lon, 6.5, 0.2);
        setArrivalInfoOverride(null);
        if (historicalRunRef.current.event && historicalRunRef.current.phase === "eew") {
          historicalRunRef.current.targetSec = computeReplayTargetElapsed(
            historicalRunRef.current.event,
            nextLoc
          ).targetSec;
        }
        updateActiveEewTimelinesForUserLoc(nextLoc);
      },
      () => {
        setArrivalInfoOverride("現在地の取得が拒否されたか失敗しました");
      },
      { enableHighAccuracy: false, timeout: 8000 }
    );
  }, [updateActiveEewTimelinesForUserLoc]);

  // Sound settings handlers
  const toggleSoundEnabled = useCallback((nextVal?: boolean) => {
    soundCtrlRef.current.unlock();
    const cur = soundPrefsRef.current;
    const enabled = nextVal !== undefined ? nextVal : !cur.enabled;
    if (!enabled) soundCtrlRef.current.stop({ clearTsunami: true });
    const next = { ...cur, enabled };
    setSoundPrefs(next);
    soundPrefsRef.current = next;
    saveSoundPrefs(next);
  }, []);

  // Derived UI info for Cards & Monitor status
  const relatedInfo = useMemo(
    () => findRelatedQuakeInfo(selected, history, eewEntries),
    [selected, history, eewEntries]
  );
  const relatedInfoRef = useRef(relatedInfo);
  relatedInfoRef.current = relatedInfo;

  const userArv = useMemo(() => {
    if (!userLoc.enabled || userLoc.lat === null || userLoc.lon === null) return null;
    return lookupNearestStationArv(stationRegistryRef.current.arvIndex, userLoc.lat, userLoc.lon);
  }, [userLoc, connHealth.stationCount]);

  const arrivalExtrapolated = useMemo(() => {
    if (!userLoc.enabled || userLoc.lat === null || userLoc.lon === null || !currentEewHypo) {
      return false;
    }
    const epiKm = distanceKm(
      { lat: currentEewHypo.latitude, lng: currentEewHypo.longitude },
      { lat: userLoc.lat, lng: userLoc.lon }
    );
    return estimateWaveArrivalTimes(currentEewHypo.depth, epiKm).extrapolated;
  }, [userLoc, currentEewHypo]);

  const handleExpireLiveHypo = useCallback((expiredHypo: ActiveEewHypoState) => {
    setCurrentEewHypo((prev) => {
      if (prev !== expiredHypo) return prev;
      currentEewHypoRef.current = null;
      return null;
    });
  }, []);

  const arrivalInfoText = useMemo(
    () =>
      arrivalInfoOverride ||
      (userLoc.lat !== null && userLoc.lon !== null
        ? `設定地点: ${userLoc.label || userLoc.query} (${userLoc.lat.toFixed(3)}, ${userLoc.lon.toFixed(3)})${
            userLoc.enabled ? "【表示ON】" : "【表示OFF】"
          }`
        : "住所を設定するとEEW発生時にS波到達予想時刻を表示します"),
    [arrivalInfoOverride, userLoc]
  );

  const activeMonitorIssues = useMemo(() => {
    const list: AnomalyIssue[] = [...streamIssues, ...replayHealthIssues, ...eventAnomalies];
    
    return list;
  }, [arrivalExtrapolated, eventAnomalies, replayHealthIssues, streamIssues]);

  const isEewActive = Boolean(
    currentEewHypo ||
      selected?.issue?.type === "EEW" ||
      (historicalRunState.event && historicalRunState.phase === "eew")
  );
  const isEewActiveRef = useRef(isEewActive);
  isEewActiveRef.current = isEewActive;

  useEffect(() => {
    if (!pendingAppUpdate) return;
    tryExecutePendingAutoReload();
  }, [
    pendingAppUpdate,
    replayActive,
    currentEewHypo,
    cancelModalOpen,
    historicalRunState,
    selected,
    tryExecutePendingAutoReload,
  ]);

  const handleChangeDisplayMode = useCallback((nextMode: IntensityDisplayMode) => {
    setDisplayMode(nextMode);
    try {
      localStorage.setItem(DISPLAY_MODE_KEY, nextMode);
    } catch {
      // ignore
    }
  }, []);

  const handleToggleEpicenterBlink = useCallback(() => {
    setEpicenterBlink((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(EPICENTER_BLINK_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleChangeUiTheme = useCallback((nextTheme: UiTheme) => {
    const normalized = normalizeUiTheme(nextTheme);
    setUiTheme(normalized);
    try {
      localStorage.setItem(UI_THEME_KEY, normalized);
    } catch {
      // ignore
    }
  }, []);

  const handleUserMapInteract = useCallback(() => {
    const activeOngoing = Boolean(
      currentEewHypoRef.current ||
        selectedRef.current?.issue?.type === "EEW" ||
        selectedRef.current?.issue?.type === "ScalePrompt" ||
        selectedRef.current?.issue?.type === "Destination" ||
        layoutMode === "prompt" ||
        (historicalRunRef.current.event && (historicalRunRef.current.phase === "eew" || historicalRunRef.current.phase === "prompt")) ||
        (pastEewRunRef.current.active && (pastEewRunRef.current.phase === "eew" || pastEewRunRef.current.phase === "prompt"))
    );
    if (activeOngoing && autoFollowRef.current && !autoFollowPausedRef.current) {
      autoFollowPausedRef.current = true;
      setAutoFollowPaused(true);
    }
  }, [layoutMode]);

  const handleCenterEpicenter = useCallback(() => {
    const curHypo = selectedRef.current?.earthquake?.hypocenter;
    const rel = relatedInfoRef.current;
    const lat = n(curHypo?.latitude ?? rel.latitude ?? currentEewHypoRef.current?.latitude);
    const lon = n(curHypo?.longitude ?? rel.longitude ?? currentEewHypoRef.current?.longitude);
    mapRef.current?.centerOnEpicenter(lat, lon);
  }, []);

  const handleToggleAutoFollow = useCallback(() => {
    const next = !autoFollowRef.current;
    setAutoFollow(next);
    autoFollowRef.current = next;
    autoFollowPausedRef.current = false;
    setAutoFollowPaused(false);
    try {
      localStorage.setItem(AUTO_FOLLOW_KEY, String(next));
    } catch {
      // ignore
    }
    if (next) {
      const selType = selectedRef.current?.issue?.type;
      const isPromptViewActive =
        selType === "ScalePrompt" ||
        (selType === "Destination" &&
          ((selectedRef.current?.points?.length || 0) > 0 ||
            (selectedRef.current?.areas?.length || 0) > 0)) ||
        historicalRunRef.current.phase === "prompt" ||
        pastEewRunRef.current.phase === "prompt";
      if (isPromptViewActive && !isEewActiveRef.current) {
        mapRef.current?.fitOrExpandPromptView({ isFollowup: false });
      } else {
        const curHypo = selectedRef.current?.earthquake?.hypocenter;
        const lat = n(currentEewHypoRef.current?.latitude ?? curHypo?.latitude);
        const lon = n(currentEewHypoRef.current?.longitude ?? curHypo?.longitude);
        if (lat !== null && lon !== null && isEewActiveRef.current) {
          mapRef.current?.optimizeEewView({ lat, lon, isInitial: true });
        }
      }
    }
  }, []);

  const handleResumeAutoFollow = useCallback(() => {
    autoFollowRef.current = true;
    setAutoFollow(true);
    autoFollowPausedRef.current = false;
    setAutoFollowPaused(false);
    try {
      localStorage.setItem(AUTO_FOLLOW_KEY, "true");
    } catch {
      // ignore
    }
    const selType = selectedRef.current?.issue?.type;
    const isPromptViewActive =
      selType === "ScalePrompt" ||
      (selType === "Destination" &&
        ((selectedRef.current?.points?.length || 0) > 0 ||
          (selectedRef.current?.areas?.length || 0) > 0)) ||
      historicalRunRef.current.phase === "prompt" ||
      pastEewRunRef.current.phase === "prompt";
    if (isPromptViewActive && !isEewActiveRef.current) {
      mapRef.current?.fitOrExpandPromptView({ isFollowup: false });
    } else {
      const curHypo = selectedRef.current?.earthquake?.hypocenter;
      const lat = n(currentEewHypoRef.current?.latitude ?? curHypo?.latitude);
      const lon = n(currentEewHypoRef.current?.longitude ?? curHypo?.longitude);
      if (lat !== null && lon !== null) {
        mapRef.current?.optimizeEewView({ lat, lon, isInitial: true });
      }
    }
  }, []);

  // Stable UI callbacks
  const handleFrameStall = useCallback((lagMs: number) => {
    setReplayHealthIssues([
      {
        code: lagMs < 0 ? "replay_backward" : "replay_stalled",
        severity: "error",
        message:
          lagMs < 0
            ? `時刻逆行検知(${Math.round(lagMs)}ms)`
            : `再生フレーム停止検知(${(lagMs / 1000).toFixed(1)}s)`,
      },
    ]);
  }, []);

  const handleReplayEnd = useCallback(() => {
    replayActiveRef.current = false;
    setReplayActive(false);
  }, []);

  const handleGeoLoaded = useCallback(
    (features: GeoJSON.Feature[]) => {
      if (features.length > 0) {
        setGeoSourceKind("topojson");
      }
      if (selectedRef.current && !replayBusy()) {
        displayEarthquake(selectedRef.current, false);
      } else if (
        historicalRunRef.current.event &&
        (historicalRunRef.current.phase === "detail" ||
          historicalRunRef.current.phase === "done")
      ) {
        showHistoricalEvent(historicalRunRef.current.event, false);
      }
    },
    [displayEarthquake, replayBusy, showHistoricalEvent]
  );

  const handleCloseCancelModal = useCallback(() => clearCancelState(), [clearCancelState]);
  const handleCloseDrawer = useCallback(() => setOpenDrawer(null), []);
  const handleOpenAttribution = useCallback(() => setOpenDrawer("attribution"), []);
  const handleToggleSettingsDrawer = useCallback(
    () => setOpenDrawer((d) => (d === "settings" ? null : "settings")),
    []
  );
  const executeArchiveSearch = useCallback(
    async (override?: { sinceDate?: string; untilDate?: string; minScale?: number }) => {
      archiveAbortRef.current?.abort();
      const ctrl = new AbortController();
      archiveAbortRef.current = ctrl;
      const safeOverride =
        override && typeof override === "object" && !("nativeEvent" in (override as object))
          ? override
          : undefined;
      const sinceDate = safeOverride?.sinceDate ?? archiveSinceRef.current;
      const untilDate = safeOverride?.untilDate ?? archiveUntilRef.current;
      const minScale = safeOverride?.minScale ?? archiveMinScaleRef.current;

      setArchiveSearchLoading(true);
      setArchiveSearchError(null);
      archiveBootedRef.current = true;

      try {
        const urls = buildP2pArchiveSearchUrls({ sinceDate, untilDate, minScale });
        let fetchedList: unknown[] | null = null;
        for (const url of urls) {
          const res = await fetchJsonResilient<unknown>(url, ctrl.signal, 10000);
          if (ctrl.signal.aborted) return;
          if (res.ok && Array.isArray(res.data)) {
            fetchedList = res.data;
            break;
          }
        }
        if (ctrl.signal.aborted) return;
        if (!fetchedList) {
          setArchiveSearchError(
            "P2P地震情報アーカイブの取得に失敗しました（通信状況またはアクセス制限をご確認ください）"
          );
          return;
        }
        setArchiveRawEvents(normalizeAndDedupeArchiveEvents(fetchedList));
      } catch {
        if (!ctrl.signal.aborted) {
          setArchiveSearchError("過去地震検索中にエラーが発生しました");
        }
      } finally {
        if (!ctrl.signal.aborted) {
          setArchiveSearchLoading(false);
        }
      }
    },
    []
  );
  useEffect(() => {
    return () => {
      archiveAbortRef.current?.abort();
    };
  }, []);
  const archiveSearchResults = useMemo(
    () =>
      filterArchiveEvents(archiveRawEvents, {
        sinceDate: archiveSinceDate,
        untilDate: archiveUntilDate,
        minScale: archiveMinScale,
        keyword: archiveKeyword,
      }),
    [archiveRawEvents, archiveSinceDate, archiveUntilDate, archiveMinScale, archiveKeyword]
  );
  const handleToggleHistorySearchDrawer = useCallback(() => {
    setOpenDrawer((d) => {
      const next = d === "historySearch" ? null : "historySearch";
      if (next === "historySearch" && !archiveBootedRef.current) {
        void executeArchiveSearch();
      }
      return next;
    });
  }, [executeArchiveSearch]);
  const handleResetArchiveSearch = useCallback(() => {
    setArchiveSinceDate("");
    setArchiveUntilDate("");
    setArchiveMinScale(0);
    setArchiveKeyword("");
    void executeArchiveSearch({ sinceDate: "", untilDate: "", minScale: 0 });
  }, [executeArchiveSearch]);
  const handleSelectArchiveEvent = useCallback(
    (ev: QuakeEvent) => {
      clearPastEewSequence();
      cancelScheduledCameraMove();
      resetHistoricalRunState();
      setHistoricalRunState((prev) =>
        !prev.event && prev.index === 0 && !prev.phase && !prev.paused
          ? prev
          : { event: null, index: 0, phase: "", paused: false }
      );
      isDemoFallbackRef.current = false;
      replayActiveRef.current = false;
      setReplayActive((prev) => (prev ? false : prev));
      replayElapsedRef.current = 0;
      replayTestHoldRef.current = false;
      setReplayHealthIssues((prev) => (prev.length ? [] : prev));
      setEventAnomalies((prev) => (prev.length ? [] : prev));
      setIsPaused((prev) => (prev ? false : prev));
      setSelectedEewKey((prev) => (prev === null ? prev : null));
      setFollowLatest((prev) => (prev ? false : prev));
      followLatestRef.current = false;
      setActiveEewHypoState(null, null, "", false);
      mapRef.current?.clearWaves(false);
      replayClockStore.set("過去地震表示中");
      displayEarthquake(ev, true);
      setOpenDrawer(null);
    },
    [cancelScheduledCameraMove, clearPastEewSequence, displayEarthquake, setActiveEewHypoState]
  );
  const handleToggleAttributionDrawer = useCallback(
    () => setOpenDrawer((d) => (d === "attribution" ? null : "attribution")),
    []
  );

  const handleChangeSoundVolume = useCallback((vol: number) => {
    const next = { ...soundPrefsRef.current, volume: Math.max(0, Math.min(1, vol)) };
    setSoundPrefs(next);
    soundPrefsRef.current = next;
    soundCtrlRef.current.setVolume(next.volume);
    saveSoundPrefs(next);
  }, []);

  const handleToggleSoundFallback = useCallback((fb: boolean) => {
    const next = { ...soundPrefsRef.current, fallbackBeep: fb };
    setSoundPrefs(next);
    soundPrefsRef.current = next;
    saveSoundPrefs(next);
  }, []);

  const handlePickSoundFile = useCallback(async (slotKey: SoundSlotKey, file: File) => {
    soundFilesTouchedRef.current.add(slotKey);
    const prevUrl = soundFilesRef.current[slotKey]?.url;
    const nextUrl = URL.createObjectURL(file);
    const nextMap = {
      ...soundFilesRef.current,
      [slotKey]: { name: file.name, url: nextUrl },
    };
    soundFilesRef.current = nextMap;
    setSoundFiles(nextMap);
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    await saveSoundToDb(slotKey, file);
  }, []);

  const handleTestSound = useCallback(
    (slotKey: SoundSlotKey) => {
      soundCtrlRef.current.unlock();
      playSound(slotKey, true);
    },
    [playSound]
  );

  const handleClearSoundFile = useCallback(async (slotKey: SoundSlotKey) => {
    soundFilesTouchedRef.current.add(slotKey);
    soundCtrlRef.current.stop({ clearTsunami: true });
    const prevUrl = soundFilesRef.current[slotKey]?.url;
    const nextMap = { ...soundFilesRef.current };
    delete nextMap[slotKey];
    soundFilesRef.current = nextMap;
    setSoundFiles(nextMap);
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    await deleteSoundFromDb(slotKey);
  }, []);

  const handleStopSound = useCallback(() => soundCtrlRef.current.stop({ clearTsunami: true }), []);

  const handleSaveDmdataKey = useCallback(
    async (rawKey: string) => {
      if (PUBLIC_DISTRIBUTION) return;
      const key = rawKey.trim();
      if (!key) return;
      try {
        localStorage.setItem(DMDATA_KEY_STORAGE, key);
      } catch {
        // ignore storage quota errors
      }
      setDmdataApiKeySaved(true);
      updateConnHealth({ dmdataConfigured: true, dmdataWs: "connecting", dmdataError: null });
      try {
        const r = await fetch("/api/dmdata/config", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Quake-Client": "1" },
          body: JSON.stringify({ clientId: dmdataClientIdRef.current, apiKey: key }),
        });
        if (!r.ok) {
          updateConnHealth({ dmdataWs: "closed", dmdataError: `設定送信失敗 (${r.status})` });
          return;
        }
        const j = (await r.json()) as {
          configured?: boolean;
          status?: "idle" | "connecting" | "open" | "closed";
          errorHint?: string;
        };
        updateConnHealth({
          dmdataConfigured: Boolean(j.configured),
          dmdataWs: j.status || "connecting",
          dmdataError: j.errorHint || null,
        });
      } catch {
        updateConnHealth({ dmdataWs: "closed", dmdataError: "通信エラー" });
      }
    },
    [updateConnHealth]
  );

  const handleClearDmdataKey = useCallback(async () => {
    if (PUBLIC_DISTRIBUTION) return;
    try {
      localStorage.removeItem(DMDATA_KEY_STORAGE);
    } catch {
      // ignore
    }
    setDmdataApiKeySaved(false);
    updateConnHealth({ dmdataConfigured: false, dmdataWs: "idle", dmdataError: null });
    try {
      await fetch("/api/dmdata/config", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Quake-Client": "1" },
        body: JSON.stringify({ clientId: dmdataClientIdRef.current, apiKey: "" }),
      });
    } catch {
      // ignore
    }
  }, [updateConnHealth]);

  const handleForceUpdate = useCallback(async () => {
    if (PUBLIC_DISTRIBUTION) return;
    if (forceUpdateCheckingRef.current) return;
    forceUpdateCheckingRef.current = true;
    setForceUpdateChecking(true);
    setForceUpdateStatusText("確認中...");
    try {
      const r = await fetch("/api/force-update", {
        method: "POST",
        headers: { "X-Quake-Client": "1" },
        cache: "no-store",
      });
      const data = (await r.json()) as {
        ok?: boolean;
        updated?: boolean;
        status?: "updated" | "up_to_date" | "skipped" | "error";
        reason?: string;
        version?: string;
        remoteHead?: string;
        versionInfo?: {
          version?: string;
          lastUpdateEvent?: AppUpdateReadyPayload | null;
        };
      };
      const latestVer = data.versionInfo?.version || data.version;
      if (latestVer) syncServerAppVersion(latestVer);

      if (data.updated) {
        const payload =
          data.versionInfo?.lastUpdateEvent ??
          (latestVer
            ? {
                version: latestVer,
                commit: data.remoteHead || "",
                updatedAt: Date.now(),
              }
            : null);
        if (payload) {
          queueAppUpdateIfNew(payload, true);
        }
        setForceUpdateStatusText(
          pendingAppUpdateRef.current
            ? `更新完了 v${latestVer || ""}（待機後自動反映）`
            : `v${latestVer || ""} に更新しました`
        );
      } else if (data.status === "up_to_date") {
        setForceUpdateStatusText(`最新です (v${latestVer || displayAppVersion})`);
      } else if (data.status === "skipped") {
        setForceUpdateStatusText(
          data.reason === "not_git_repo"
            ? "ローカルGit管理外のためスキップ"
            : `更新スキップ (${data.reason || "offline"})`
        );
      } else {
        setForceUpdateStatusText(`更新エラー (${data.reason || r.status})`);
      }
    } catch {
      setForceUpdateStatusText("更新確認の通信に失敗しました");
    } finally {
      forceUpdateCheckingRef.current = false;
      setForceUpdateChecking(false);
    }
  }, [displayAppVersion, queueAppUpdateIfNew, syncServerAppVersion]);

  const handleReplayScenario = useCallback(
    () => startHistoricalReplay(scenarioIdRef.current),
    [startHistoricalReplay]
  );
  const handleTriggerCancelTest = useCallback(() => triggerCancelTest(), [triggerCancelTest]);
  const handleChangeReplaySpeed = useCallback(
    (sp: number) => {
      const safeSpeed = sp > 0 ? sp : 1;
      setReplaySpeed(safeSpeed);
      replaySpeedRef.current = safeSpeed;

      const run = historicalRunRef.current;
      if (
        run.event &&
        !run.paused &&
        (run.phase === "prompt" || run.phase === "dest" || run.phase === "detail") &&
        run.phaseOnAdvance
      ) {
        const nextRealRemain = recomputeRemainingRealMs(
          run.promptRemainingMs,
          run.promptTimerStartedAt,
          run.phaseTimerSpeed,
          Date.now()
        );
        const onAdvance = run.phaseOnAdvance;
        const label =
          run.phaseClockLabel ||
          (run.phase === "dest"
            ? "震源情報"
            : run.phase === "detail"
              ? "震度詳報"
              : "震度速報");
        if (nextRealRemain <= 0) {
          clearHistoricalTimers(run);
          run.phaseOnAdvance = null;
          onAdvance();
        } else {
          scheduleHistoricalPhaseTimer(label, nextRealRemain, onAdvance);
        }
      }

      const seq = pastEewRunRef.current;
      if (
        seq.active &&
        !seq.paused &&
        (seq.phase === "waiting_prompt" ||
          seq.phase === "prompt" ||
          seq.phase === "dest" ||
          seq.phase === "detail") &&
        seq.phaseOnAdvance
      ) {
        const nextRealRemain = recomputeRemainingRealMs(
          seq.promptRemainingMs,
          seq.promptStartedAt,
          seq.phaseActiveSpeed,
          Date.now()
        );
        const onAdvance = seq.phaseOnAdvance;
        const prefix = seq.phaseClockPrefix || "震度速報";
        const expectedRunId = seq.runId;
        const curPhase = seq.phase;
        if (nextRealRemain <= 0) {
          if (seq.timer) {
            clearTimeout(seq.timer);
            seq.timer = null;
          }
          if (seq.promptInterval) {
            clearInterval(seq.promptInterval);
            seq.promptInterval = null;
          }
          seq.phaseOnAdvance = null;
          onAdvance(expectedRunId);
        } else {
          schedulePastEewPhaseTimer(expectedRunId, curPhase, prefix, nextRealRemain, onAdvance);
        }
      }
    },
    [clearHistoricalTimers, scheduleHistoricalPhaseTimer, schedulePastEewPhaseTimer]
  );
  const handleToggleAreaMarkers = useCallback((on: boolean) => {
    setShowAreaMarkers(on);
    showAreaMarkersRef.current = on;
    mapRef.current?.setAreaMarkersVisible(on);
  }, []);
  const handleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.querySelector(".screen")?.requestFullscreen().catch(() => {});
    }
  }, []);
  const handleSelectPastEvent = useCallback(
    (ev: PastEvent) => showHistoricalEvent(ev, true),
    [showHistoricalEvent]
  );
  const handleSelectEewReport = useCallback(
    (entry: EewEntry, groupKey?: string) => showHistoricalEEW(entry, groupKey),
    [showHistoricalEEW]
  );
  const handleZoomIn = useCallback(() => mapRef.current?.zoomIn(), []);
  const handleZoomOut = useCallback(() => mapRef.current?.zoomOut(), []);
  const handleJapanFit = useCallback(() => mapRef.current?.fitJapan(), []);
  const handleFitPlots = useCallback(() => {
    const curHypo = selectedRef.current?.earthquake?.hypocenter;
    const rel = relatedInfoRef.current;
    const fLat = n(curHypo?.latitude ?? rel.latitude);
    const fLon = n(curHypo?.longitude ?? rel.longitude);
    mapRef.current?.fitBoundsToPlots(
      fLat !== null && fLon !== null ? { latitude: fLat, longitude: fLon } : null
    );
  }, []);

  return (
    <main className="screen">
      <QuakeMapView
        ref={mapRef}
        displayMode={displayMode}
        epicenterBlink={epicenterBlink}
        uiTheme={uiTheme}
        showPWave={showPWave}
        showSWave={showSWave}
        replayActive={replayActive}
        replayActiveRef={replayActiveRef}
        replaySpeed={replaySpeed}
        replayElapsedRef={replayElapsedRef}
        replayLastRef={replayLastRef}
        onUserInteract={handleUserMapInteract}
        onReplayProgress={handleReplayProgress}
        onFrameStall={handleFrameStall}
        onReplayEnd={handleReplayEnd}
        onGeoLoaded={handleGeoLoaded}
      />

      <QuakeInfoOverlay
        layoutMode={layoutMode}
        intensityTagLabel={intensityTagLabel}
        pointPrecisionLabel={pointPrecisionLabel}
        selected={selected}
        relatedInfo={relatedInfo}
      />

      {/* 震度凡例 */}
      {showLegend && (
      <QuakeLegend
        maxScale={selected?.earthquake?.maxScale ?? null}
      />
      )}

      {/* 右上 ライブ状態＋ハイブリッド接続状態＋異常/更新停止検知 */}
      <LiveStatusBar
        statusText={statusText}
        connHealth={connHealth}
        activeMonitorIssues={activeMonitorIssues}
      />

      {/* 配布版では住所・現在地に基づく到達カウントダウン／予測震度を表示しない */}
      {!PUBLIC_DISTRIBUTION && (
        <ArrivalHud
          userLoc={userLoc}
          userArv={userArv}
          currentEewHypo={currentEewHypo}
          replayElapsedRef={replayElapsedRef}
          eventAnomalies={eventAnomalies}
          onExpire={handleExpireLiveHypo}
        />
      )}

      {(selected?.test || selected?.historical || replayActive || historicalRunState.event) && (
        <div className="tsunami-notice-bar" role="status">
          訓練・再生表示（実際の地震情報ではありません）
        </div>
      )}

      {tsunamiBannerText && <div className="tsunami-banner">{tsunamiBannerText}</div>}

      {cancelModalOpen && (
        <div
          className="eew-cancel-modal"
          title="クリックで閉じる"
          onClick={handleCloseCancelModal}
        >
          <div>緊急地震速報は</div>
          <div>取り消されました</div>
        </div>
      )}

      {tsunamiNoticeText && <div className="tsunami-notice-bar">{tsunamiNoticeText}</div>}

      <QuakeDrawers
        openDrawer={openDrawer}
        onCloseDrawer={handleCloseDrawer}
        onOpenAttribution={handleOpenAttribution}
        geoSourceKind={geoSourceKind}
        userLoc={userLoc}
        arrivalInfoText={arrivalInfoText}
        onToggleArrivalEnabled={toggleArrivalEnabled}
        onSearchAddress={handleSearchAddress}
        onRequestGps={handleRequestGps}
        soundPrefs={soundPrefs}
        soundFiles={soundFiles}
        onToggleSoundEnabled={toggleSoundEnabled}
        onChangeSoundVolume={handleChangeSoundVolume}
        onToggleSoundFallback={handleToggleSoundFallback}
        onToggleSoundTtsUnset={handleToggleSoundTtsUnset}
        onPickSoundFile={handlePickSoundFile}
        onTestSound={handleTestSound}
        onClearSoundFile={handleClearSoundFile}
        onStopSound={handleStopSound}
        scenarioId={scenarioId}
        onChangeScenarioId={setScenarioId}
        onStartReplay={startHistoricalReplay}
        onReplayScenario={handleReplayScenario}
        onTriggerCancelTest={handleTriggerCancelTest}
        isPaused={isPaused}
        onTogglePause={pauseReplay}
        onResetToLive={resetReplay}
        replaySpeed={replaySpeed}
        onChangeReplaySpeed={handleChangeReplaySpeed}
        showPWave={showPWave}
        onTogglePWave={setShowPWave}
        showSWave={showSWave}
        onToggleSWave={setShowSWave}
        showAreaMarkers={showAreaMarkers}
        onToggleAreaMarkers={handleToggleAreaMarkers}
        showLegend={showLegend}
        onToggleLegend={handleToggleLegend}
        autoFollow={autoFollow}
        autoFollowPaused={autoFollowPaused}
        isEewActive={isEewActive}
        onToggleAutoFollow={handleToggleAutoFollow}
        onResumeAutoFollow={handleResumeAutoFollow}
        displayMode={displayMode}
        onChangeDisplayMode={handleChangeDisplayMode}
        epicenterBlink={epicenterBlink}
        onToggleEpicenterBlink={handleToggleEpicenterBlink}
        uiTheme={uiTheme}
        onChangeUiTheme={handleChangeUiTheme}
        onFullscreen={handleFullscreen}
        archiveSearchResults={archiveSearchResults}
        archiveSearchLoading={archiveSearchLoading}
        archiveSearchError={archiveSearchError}
        archiveSinceDate={archiveSinceDate}
        archiveUntilDate={archiveUntilDate}
        archiveMinScale={archiveMinScale}
        archiveKeyword={archiveKeyword}
        selectedArchiveId={selected && selected.issue?.type !== "EEW" ? idOf(selected) : null}
        onChangeArchiveSinceDate={setArchiveSinceDate}
        onChangeArchiveUntilDate={setArchiveUntilDate}
        onChangeArchiveMinScale={setArchiveMinScale}
        onChangeArchiveKeyword={setArchiveKeyword}
        onExecuteArchiveSearch={() => void executeArchiveSearch()}
        onResetArchiveSearch={handleResetArchiveSearch}
        onSelectArchiveEvent={handleSelectArchiveEvent}
        dmdataApiKeySaved={dmdataApiKeySaved}
        dmdataStatus={connHealth.dmdataWs || "idle"}
        dmdataError={connHealth.dmdataError || null}
        onSaveDmdataKey={handleSaveDmdataKey}
        onClearDmdataKey={handleClearDmdataKey}
        forceUpdateChecking={forceUpdateChecking}
        forceUpdateStatusText={forceUpdateStatusText}
        onForceUpdate={handleForceUpdate}
        appVersion={displayAppVersion}
      />

      <QuakeBottomDock
        history={history}
        selected={selected}
        eewGroups={eewGroups}
        selectedEewKey={selectedEewKey}
        historicalRun={historicalRunState}
        pastEewReplay={pastEewReplayState}
        settingsOpen={openDrawer === "settings"}
        onToggleSettingsDrawer={handleToggleSettingsDrawer}
        onStartReplay={startHistoricalReplay}
        historySearchOpen={openDrawer === "historySearch"}
        onToggleHistorySearchDrawer={handleToggleHistorySearchDrawer}
        onSelectConfirmed={selectConfirmedEvent}
        onSelectConfirmedSideReport={handleSelectConfirmedSideReport}
        onStepPrevConfirmed={stepPreviousConfirmed}
        onSelectPastEvent={handleSelectPastEvent}
        onSelectEewReport={handleSelectEewReport}
        onSelectTestReport={showTestReportAt}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onJapanFit={handleJapanFit}
        onFitPlots={handleFitPlots}
        onCenterEpicenter={handleCenterEpicenter}
        geoSourceKind={geoSourceKind}
        attributionOpen={openDrawer === "attribution"}
        onToggleAttributionDrawer={handleToggleAttributionDrawer}
        appVersion={displayAppVersion}
      />
    </main>
  );
}
