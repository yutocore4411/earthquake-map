export type QuakeSource = "DMDATA" | "JMA" | "P2P" | "HYBRID" | "WOLFX" | "TEST";

export type EventLifecycleState =
  | "eew_received"
  | "eew_updating"
  | "eew_cancelled"
  | "awaiting_post_quake"
  | "intensity_received"
  | "confirmed_received"
  | "completed";

export type EventReportKind =
  | "eew_forecast"
  | "eew_warning"
  | "eew_cancel"
  | "scale_prompt"
  | "destination"
  | "detail_scale"
  | "scale_and_destination"
  | "foreign";

export type EventInfoType = "normal" | "correction" | "cancel";

export interface FieldConflict {
  field: "hypocenter" | "depth" | "magnitude" | "maxScale" | "tsunami";
  existingSource: string;
  existingValue: string | number;
  incomingSource: string;
  incomingValue: string | number;
  resolution: "kept_existing" | "accepted_incoming" | "merged";
  recordedAt: number;
}

export interface QuakePoint {
  pref?: string;
  city?: string;
  area?: string;
  addr?: string;
  name?: string;
  region?: string;
  stationCode?: string;
  cityCode?: string;
  areaCode?: string;
  pointKind?: "area" | "city" | "station";
  scale?: number | string | null;
  scaleTo?: number | string | null;
  scaleFrom?: number | string | null;
  maxScale?: number | string | null;
  latitude?: number | null;
  longitude?: number | null;
  lat?: number | null;
  lon?: number | null;
  lng?: number | null;
  isArea?: boolean;
}

export interface QuakeHypocenter {
  name?: string;
  code?: string;
  latitude?: number | null;
  longitude?: number | null;
  depth?: number | null;
  magnitude?: number | null;
}

export interface QuakeEvent {
  id: string;
  code?: number;
  source?: QuakeSource;
  receivedVia?: string;
  firstReceivedAt?: number;
  jmaJsonFile?: string;
  eventId?: string;
  serial?: string;
  canonicalKey?: string;
  lifecycleState?: EventLifecycleState;
  infoType?: EventInfoType;
  conflicts?: FieldConflict[];
  time: string;
  test?: boolean;
  historical?: boolean;
  issue?: {
    type?: "ScalePrompt" | "DetailScale" | "Destination" | "Foreign" | "EEW" | "EEWWave" | string;
    time?: string;
    report?: number | string;
    serial?: number | string;
    eventId?: string;
    isFinal?: boolean;
    correct?: boolean | string;
    infoType?: string;
    source?: string;
  };
  earthquake?: {
    time?: string;
    originTime?: string;
    maxScale?: number | null;
    domesticTsunami?: string;
    tsunamiNotice?: string;
    tsunamiCancelled?: boolean;
    condition?: string;
    hypocenter?: QuakeHypocenter;
  };
  points?: QuakePoint[];
  panelPoints?: QuakePoint[] | null;
  areas?: Array<{
    code?: string;
    areaCode?: string;
    name?: string;
    area?: string;
    region?: string;
    pref?: string;
    scaleTo?: number | string | null;
    scaleFrom?: number | string | null;
    maxScale?: number | string | null;
    scale?: number | string | null;
    latitude?: number | null;
    longitude?: number | null;
    lat?: number | null;
    lon?: number | null;
    lng?: number | null;
  }>;
  cancelled?: boolean;
  isWarn?: boolean;
  isFinal?: boolean;
  isAssumption?: boolean;
  isOnePoint?: boolean;
  hypoPending?: boolean;
  accuracyEpicenterRank?: number | null;
  detectedStations?: number | null;
  eewAnnouncementType?: "warning" | "forecast" | "cancel" | "none";
}

export interface NormalizedQuakeMetadata {
  canonicalKey: string;
  rawEventId: string | null;
  source: QuakeSource;
  infoType: EventInfoType;
  reportKind: EventReportKind;
  serialNum: number;
  originAtMs: number;
  announcedAtMs: number;
  receivedAtMs: number;
  isPredicted: boolean;
  isAssumption: boolean;
  packetKey: string;
}

export interface QuakeEventRecord {
  canonicalKey: string;
  eventId: string | null;
  lifecycleState: EventLifecycleState;
  originTime: string;
  originAtMs: number;
  hypocenterName: string;
  hypocenterSourceKind: "confirmed" | "estimated" | "assumption" | "unknown";
  predicted: {
    latestSerialNum: number;
    latestAnnouncedAtMs: number;
    isWarn: boolean;
    isFinal: boolean;
    cancelled: boolean;
    isAssumption: boolean;
    maxScale: number | null;
    hypocenter: QuakeHypocenter | null;
    areas: QuakeEvent["areas"];
    updatedAtMs: number;
  } | null;
  confirmed: {
    highestType: string;
    latestAnnouncedAtMs: number;
    latestSerialNum: number;
    maxScale: number | null;
    hypocenter: QuakeHypocenter | null;
    domesticTsunami?: string;
    tsunamiNotice?: string;
    tsunamiCancelled?: boolean;
    pointsCount: number;
    updatedAtMs: number;
  } | null;
  sourcesSeen: string[];
  conflicts: FieldConflict[];
  seenPacketKeys: string[];
  latestUpdateAtMs: number;
  completedAtMs?: number;
}

export interface EewEntry {
  key: string;
  groupKey: string;
  canonicalKey?: string;
  serial: string;
  serialNum: number;
  source: "DMDATA" | "WOLFX" | "P2P" | "HYBRID";
  receivedAt: number;
  announcedAtMs?: number;
  isWarn: boolean;
  isFinal: boolean;
  isOnePoint?: boolean;
  time: string;
  label: string;
  scale: number;
  conflicts?: FieldConflict[];
  data: QuakeEvent;
}

export interface EewGroup {
  key: string;
  time: string;
  label: string;
  scale: number;
  isWarn: boolean;
  maxSerial: number;
  isFinal: boolean;
  isCancelled: boolean;
  reports: EewEntry[];
}

export interface StationEntry {
  code: string;
  name: string;
  pref: string;
  city: string;
  areaCode: string;
  areaName: string;
  lat: number;
  lon: number;
  arv?: number;
}

export interface CentroidEntry {
  code: string;
  name: string;
  pref?: string;
  lat: number;
  lon: number;
}

export interface StationRegistry {
  byCode: Map<string, StationEntry>;
  byName: Map<string, StationEntry>;
  areaByCode: Map<string, CentroidEntry>;
  areaByName: Map<string, CentroidEntry>;
  cityByName: Map<string, CentroidEntry>;
  list: StationEntry[];
  arvIndex?: import("../utils/eventManager").ArvSpatialIndex;
}

export interface UserLocation {
  enabled: boolean;
  query: string;
  label: string;
  lat: number | null;
  lon: number | null;
}

export type SoundSlotKey =
  | "eewWarn"
  | "eewForecast"
  | "eewUpdate"
  | "detailScale"
  | "destination"
  | "scale1"
  | "scale2"
  | "scale3"
  | "scale4"
  | "scale5lower"
  | "scale5upper"
  | "scale6lower"
  | "scale6upper"
  | "scale7"
  | "tsunamiForecast"
  | "tsunamiAdvisory"
  | "tsunamiWarning"
  | "tsunamiMajorWarning";

export interface SoundPrefs {
  enabled: boolean;
  volume: number;
  fallbackBeep: boolean;
  ttsUnset?: boolean;
}

export interface SoundFileEntry {
  name: string;
  url: string;
}

export interface PastEventEewArea {
  code: string;
  name: string;
  pref?: string;
  scaleFrom: number;
  scaleTo: number;
}

export interface PastEventScalePromptPoint {
  areaCode?: string;
  addr: string;
  pref?: string;
  scale: number;
  latitude?: number | null;
  longitude?: number | null;
}

export interface PastEventScalePromptReport {
  serial: number;
  time: string;
  maxScale: number;
  tsunamiNotice?: string;
  hypocenter?: QuakeHypocenter | null;
  points: PastEventScalePromptPoint[];
}

export type PastEventDetailTuple = [
  lat: number,
  lon: number,
  scale: number,
  addr: string,
  pref?: string,
  areaCode?: string,
];

export interface PastEventDetailScaleReport {
  serial: number;
  time: string;
  maxScale: number;
  tsunamiNotice?: string;
  points: PastEventDetailTuple[];
}

export interface PastEventReport {
  serial: number;
  elapsed: number;
  warning: boolean;
  isFinal?: boolean;
  time: string;
  latitude: number;
  longitude: number;
  depth: number;
  magnitude: number;
  maxScale: number;
  detectedStations?: number;
  areas?: PastEventEewArea[];
}

export interface PastEvent {
  id: string;
  label: string;
  name: string;
  originTime: string;
  latitude: number;
  longitude: number;
  depth: number;
  magnitude: number;
  maxScale: number;
  tsunamiNotice?: string;
  useRealIntervals?: boolean;
  destinationTime?: string;
  destinationTsunamiNotice?: string;
  cancelTest?: boolean;
  cancelElapsed?: number;
  reports: PastEventReport[];
  scalePromptReports?: PastEventScalePromptReport[];
  detailScaleReports?: PastEventDetailScaleReport[];
  observations: Array<[number, number, number, string]>;
}

export interface ConnectionHealth {
  dmdataWs?: "idle" | "connecting" | "open" | "closed";
  dmdataConfigured?: boolean;
  dmdataError?: string | null;
  wolfxWs: "connecting" | "open" | "closed";
  wolfxVerified?: boolean;
  p2pWs: "connecting" | "open" | "closed";
  jmaSse: "connecting" | "open" | "closed";
  stationCount: number;
  dmdataLastMsgAt?: number;
  wolfxLastMsgAt?: number;
  p2pLastMsgAt?: number;
  jmaLastMsgAt?: number;
  lastPollOkAt?: number;
}

export type AnomalyCode =
  | "stream_stale"
  | "stream_down"
  | "poll_stale"
  | "eew_stalled"
  | "replay_stalled"
  | "replay_backward"
  | "invalid_coord"
  | "invalid_depth"
  | "missing_depth"
  | "invalid_mag"
  | "invalid_time"
  | "serial_regression"
  | "distance_extrapolated"
  | "assumption_hypo";

export interface AnomalyIssue {
  code: AnomalyCode;
  severity: "warn" | "error";
  message: string;
}

export type IntensityDisplayMode = "icons" | "prefecture" | "both";
export type IntensitySourceKind = "predicted" | "observed";
export type UiTheme = "blue" | "slate" | "dark";

export interface RenderedStationPoint {
  lat: number;
  lng: number;
  scale: number;
  addr: string;
  pref?: string;
  city?: string;
  areaCode?: string;
  areaName?: string;
  kind?: IntensitySourceKind;
}

export interface RegionIntensitySummary {
  regionKey: string;
  regionName: string;
  level: "area" | "prefecture" | "municipality";
  maxScale: number;
  pointCount: number;
  kind: IntensitySourceKind;
}
