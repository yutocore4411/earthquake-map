import type {
  PastEvent,
  PastEventDetailScaleReport,
  PastEventDetailTuple,
  PastEventEewArea,
  PastEventReport,
  PastEventScalePromptReport,
  SoundSlotKey,
} from "../types/quake";
import historicalArchivesJson from "./historicalArchives.json";

interface RawHistoricalArchives {
  osaka2018: {
    reports: PastEventReport[];
    scalePromptReports: PastEventScalePromptReport[];
    detailScaleBase: PastEventDetailScaleReport;
    detailScaleDelta: {
      serial: number;
      time: string;
      maxScale: number;
      deltaPoints: PastEventDetailTuple[];
    };
  };
  iburi2018: {
    reports: PastEventReport[];
    scalePromptReports: PastEventScalePromptReport[];
    detailScaleBase: PastEventDetailScaleReport;
    detailScaleDelta: {
      serial: number;
      time: string;
      maxScale: number;
      deltaPoints: PastEventDetailTuple[];
    };
  };
  tohoku2011: {
    reports: PastEventReport[];
    scalePromptReports: PastEventScalePromptReport[];
    detailScaleBase: PastEventDetailScaleReport;
  };
  tokyo91: {
    reports: PastEventReport[];
    areas: PastEventEewArea[];
  };
  tokyoBay2015: {
    reports: PastEventReport[];
    scalePromptReports: PastEventScalePromptReport[];
    detailScaleBase: PastEventDetailScaleReport;
  };
  noto2024: {
    reports: PastEventReport[];
    scalePromptReports: PastEventScalePromptReport[];
    detailScaleBase: PastEventDetailScaleReport;
    detailScaleDelta: {
      serial: number;
      time: string;
      maxScale: number;
      tsunamiNotice?: string;
      deltaPoints: PastEventDetailTuple[];
    };
  };
  kumamoto2016: {
    reports: PastEventReport[];
    scalePromptReports: PastEventScalePromptReport[];
    detailScaleBase: PastEventDetailScaleReport;
    detailScaleDelta: {
      serial: number;
      time: string;
      maxScale: number;
      tsunamiNotice?: string;
      deltaPoints: PastEventDetailTuple[];
    };
  };
}

const archives = historicalArchivesJson as unknown as RawHistoricalArchives;

function mergeDetailDelta(
  base: PastEventDetailScaleReport,
  delta: {
    serial: number;
    time: string;
    maxScale: number;
    tsunamiNotice?: string;
    deltaPoints: PastEventDetailTuple[];
  }
): PastEventDetailScaleReport {
  const byKey = new Map<string, PastEventDetailTuple>();
  for (const pt of base.points) {
    byKey.set(`${pt[4] || ""}|${pt[3]}`, pt);
  }
  if (!delta || !Array.isArray(delta.deltaPoints)) return base;
  for (const pt of delta.deltaPoints) {
    byKey.set(`${pt[4] || ""}|${pt[3]}`, pt);
  }
  const merged = Array.from(byKey.values()).sort((a, b) => b[2] - a[2]);
  return {
    serial: delta.serial,
    time: delta.time,
    maxScale: delta.maxScale,
    tsunamiNotice: delta.tsunamiNotice ?? base.tsunamiNotice,
    points: merged,
  };
}

function buildObservationsSummary(points: PastEventDetailTuple[]): Array<[number, number, number, string]> {
  return [...points]
    .sort((a, b) => b[2] - a[2])
    .map(([lat, lon, scale, addr]) => [lat, lon, scale, addr]);
}

const osakaDetail1 = archives.osaka2018.detailScaleBase;
const osakaDetail2 = mergeDetailDelta(osakaDetail1, archives.osaka2018.detailScaleDelta);

const iburiDetail1 = archives.iburi2018.detailScaleBase;
const iburiDetail2 = mergeDetailDelta(iburiDetail1, archives.iburi2018.detailScaleDelta);

const tohokuDetail1 = archives.tohoku2011.detailScaleBase;

const tokyoBayDetail1 = archives.tokyoBay2015.detailScaleBase;

const notoDetail1 = archives.noto2024.detailScaleBase;
const notoDetail2 = mergeDetailDelta(notoDetail1, archives.noto2024.detailScaleDelta);

const kumamotoDetail1 = archives.kumamoto2016.detailScaleBase;
const kumamotoDetail2 = mergeDetailDelta(kumamotoDetail1, archives.kumamoto2016.detailScaleDelta);

export const SOUND_SLOTS: Array<{ key: SoundSlotKey; label: string }> = [
  { key: "eewWarn", label: "緊急地震速報（警報）発表時" },
  { key: "eewForecast", label: "緊急地震速報（予報）発表時" },
  { key: "eewUpdate", label: "緊急地震速報 更新時" },
  { key: "detailScale", label: "詳しい震度情報時" },
  { key: "destination", label: "震源情報発表時" },
  { key: "scale1", label: "震度1" },
  { key: "scale2", label: "震度2" },
  { key: "scale3", label: "震度3" },
  { key: "scale4", label: "震度4" },
  { key: "scale5lower", label: "震度5弱" },
  { key: "scale5upper", label: "震度5強" },
  { key: "scale6lower", label: "震度6弱" },
  { key: "scale6upper", label: "震度6強" },
  { key: "scale7", label: "震度7" },
  { key: "tsunamiForecast", label: "津波予報 発表時" },
  { key: "tsunamiAdvisory", label: "津波注意報 発表時" },
  { key: "tsunamiWarning", label: "津波警報 発表時" },
  { key: "tsunamiMajorWarning", label: "大津波警報 発表時" },
];

export const SOUND_PRIORITY: Record<SoundSlotKey, number> = {
  eewWarn: 10,
  tsunamiMajorWarning: 9,
  tsunamiWarning: 8,
  tsunamiAdvisory: 7,
  scale7: 6,
  scale6upper: 6,
  scale6lower: 6,
  scale5upper: 6,
  scale5lower: 6,
  scale4: 5,
  scale3: 5,
  scale2: 5,
  scale1: 5,
  destination: 4,
  detailScale: 3,
  tsunamiForecast: 3,
  eewForecast: 2,
  eewUpdate: 1,
};

export const FALLBACK_POLY = {
  type: "FeatureCollection" as const,
  features: [
    {
      type: "Feature" as const,
      properties: { name: "北海道" },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [140.72, 41.76], [140.98, 41.78], [141.18, 41.80], [140.95, 41.96], [140.58, 42.11],
            [140.38, 42.34], [140.75, 42.54], [140.98, 42.31], [141.36, 42.54], [141.65, 42.63],
            [142.15, 42.42], [142.77, 42.17], [143.25, 41.92], [143.32, 42.28], [143.68, 42.65],
            [144.38, 42.98], [144.85, 43.05], [145.38, 43.20], [145.82, 43.38], [145.28, 43.39],
            [145.10, 43.68], [145.19, 44.02], [145.33, 44.34], [144.95, 44.10], [144.66, 43.91],
            [144.28, 44.02], [143.85, 44.16], [143.36, 44.35], [142.92, 44.68], [142.59, 44.94],
            [142.28, 45.25], [141.94, 45.52], [141.65, 45.45], [141.70, 45.15], [141.74, 44.88],
            [141.70, 44.36], [141.64, 43.94], [141.35, 43.55], [141.31, 43.24], [141.01, 43.20],
            [140.58, 43.34], [140.35, 43.33], [140.51, 42.98], [140.23, 42.79], [139.85, 42.45],
            [139.88, 42.12], [140.12, 41.87], [140.08, 41.55], [140.19, 41.40], [140.52, 41.55],
            [140.72, 41.76],
          ],
        ],
      },
    },
    {
      type: "Feature" as const,
      properties: { name: "本州" },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [141.46, 41.43], [141.36, 40.98], [141.54, 40.53], [141.86, 40.12], [142.07, 39.55],
            [141.90, 39.27], [141.72, 39.04], [141.60, 38.88], [141.52, 38.30], [141.22, 38.36],
            [141.03, 38.26], [140.96, 38.02], [140.98, 37.82], [141.04, 37.38], [141.00, 36.99],
            [140.78, 36.82], [140.66, 36.59], [140.61, 36.28], [140.70, 35.95], [140.87, 35.71],
            [140.58, 35.42], [140.32, 35.15], [139.89, 34.90], [139.77, 35.06], [139.79, 35.31],
            [140.04, 35.64], [139.82, 35.66], [139.65, 35.45], [139.68, 35.22], [139.62, 35.13],
            [139.50, 35.31], [139.16, 35.24], [139.08, 35.09], [139.15, 34.90], [138.84, 34.60],
            [138.76, 34.86], [138.85, 35.08], [138.51, 35.01], [138.34, 34.78], [138.23, 34.59],
            [137.98, 34.65], [137.73, 34.66], [137.35, 34.66], [137.02, 34.58], [137.18, 34.76],
            [136.96, 34.88], [136.88, 35.08], [136.65, 34.97], [136.53, 34.72], [136.68, 34.55],
            [136.85, 34.48], [136.55, 34.28], [136.22, 34.07], [136.00, 33.72], [135.76, 33.43],
            [135.46, 33.54], [135.34, 33.68], [135.14, 33.92], [135.15, 34.23], [135.25, 34.36],
            [135.42, 34.68], [135.19, 34.68], [134.99, 34.64], [134.67, 34.78], [134.39, 34.74],
            [134.12, 34.62], [133.98, 34.52], [133.80, 34.45], [133.74, 34.51], [133.38, 34.45],
            [133.20, 34.40], [132.88, 34.32], [132.56, 34.24], [132.45, 34.35], [132.23, 34.16],
            [132.02, 33.96], [131.96, 33.92], [131.57, 34.03], [131.25, 33.94], [130.91, 33.93],
            [130.92, 34.15], [130.85, 34.35], [131.12, 34.39], [131.39, 34.42], [131.76, 34.68],
            [132.07, 34.90], [132.48, 35.24], [132.63, 35.43], [133.04, 35.56], [133.23, 35.55],
            [133.78, 35.52], [134.22, 35.54], [134.55, 35.62], [134.83, 35.65], [135.16, 35.76],
            [135.35, 35.48], [135.75, 35.56], [136.07, 35.66], [135.96, 35.98], [136.32, 36.28],
            [136.60, 36.60], [136.74, 37.05], [136.90, 37.39], [137.33, 37.53], [137.16, 37.18],
            [137.00, 36.95], [137.22, 36.76], [137.58, 36.92], [137.86, 37.05], [138.25, 37.18],
            [138.55, 37.37], [138.80, 37.65], [139.06, 37.94], [139.46, 38.22], [139.65, 38.55],
            [139.81, 38.92], [139.95, 39.32], [140.06, 39.75], [139.84, 39.88], [139.70, 40.00],
            [140.01, 40.21], [139.92, 40.65], [140.15, 40.98], [140.34, 41.26], [140.58, 41.15],
            [140.75, 40.83], [140.98, 40.95], [140.88, 41.32], [140.91, 41.54], [141.22, 41.48],
            [141.46, 41.43],
          ],
        ],
      },
    },
    {
      type: "Feature" as const,
      properties: { name: "四国" },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [134.64, 34.23], [134.60, 34.00], [134.75, 33.83], [134.48, 33.58], [134.18, 33.25],
            [133.92, 33.48], [133.57, 33.49], [133.29, 33.38], [133.12, 33.04], [133.02, 32.72],
            [132.70, 32.92], [132.55, 33.22], [132.35, 33.36], [132.01, 33.34], [132.42, 33.46],
            [132.58, 33.68], [132.71, 33.84], [132.99, 34.11], [133.28, 33.97], [133.57, 34.01],
            [133.64, 34.13], [133.85, 34.33], [134.05, 34.35], [134.25, 34.32], [134.64, 34.23],
          ],
        ],
      },
    },
    {
      type: "Feature" as const,
      properties: { name: "九州" },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [130.96, 33.95], [131.38, 33.82], [131.73, 33.62], [131.52, 33.28], [131.88, 33.25],
            [131.90, 32.96], [131.68, 32.58], [131.52, 32.22], [131.45, 31.91], [131.42, 31.56],
            [131.34, 31.36], [131.10, 31.46], [130.88, 31.22], [130.66, 30.99], [130.72, 31.38],
            [130.72, 31.72], [130.54, 31.58], [130.65, 31.23], [130.30, 31.27], [130.16, 31.62],
            [130.19, 32.02], [130.50, 32.45], [130.45, 32.68], [130.62, 32.82], [130.45, 33.05],
            [130.37, 32.78], [130.15, 32.66], [129.95, 32.82], [129.75, 32.58], [129.85, 32.88],
            [129.71, 33.16], [129.55, 33.36], [129.97, 33.45], [130.30, 33.67], [130.55, 33.85],
            [130.75, 33.92], [130.96, 33.95],
          ],
        ],
      },
    },
    {
      type: "Feature" as const,
      properties: { name: "淡路島" },
      geometry: {
        type: "Polygon" as const,
        coordinates: [[[135.02, 34.61], [134.92, 34.40], [134.80, 34.23], [134.66, 34.26], [134.73, 34.48], [134.92, 34.60], [135.02, 34.61]]],
      },
    },
    {
      type: "Feature" as const,
      properties: { name: "佐渡島" },
      geometry: {
        type: "Polygon" as const,
        coordinates: [[[138.49, 38.33], [138.54, 38.08], [138.28, 37.82], [138.21, 38.05], [138.49, 38.33]]],
      },
    },
    {
      type: "Feature" as const,
      properties: { name: "沖縄" },
      geometry: {
        type: "Polygon" as const,
        coordinates: [[[128.25, 26.87], [128.18, 26.55], [127.95, 26.30], [127.67, 26.08], [127.66, 26.25], [127.80, 26.55], [128.12, 26.80], [128.25, 26.87]]],
      },
    },
  ],
};

export const AREA_REF: Array<[string, number, number]> = [
  ["北海道", 43.06, 141.35], ["石狩", 43.06, 141.35], ["札幌", 43.06, 141.35], ["胆振", 42.68, 141.90],
  ["苫小牧", 42.63, 141.60], ["渡島", 41.77, 140.73], ["函館", 41.77, 140.73], ["上川", 43.77, 142.36],
  ["旭川", 43.77, 142.36], ["十勝", 42.92, 143.20], ["帯広", 42.92, 143.20], ["釧路", 42.98, 144.38],
  ["根室", 43.33, 145.58], ["網走", 44.02, 144.27], ["空知", 43.20, 141.76], ["日高", 42.20, 142.60],
  ["宗谷", 45.41, 141.67], ["留萌", 43.94, 141.64], ["後志", 42.90, 140.75],
  ["青森", 40.82, 140.74], ["岩手", 39.70, 141.15], ["盛岡", 39.70, 141.15], ["宮城", 38.27, 140.87],
  ["仙台", 38.27, 140.87], ["秋田", 39.72, 140.10], ["山形", 38.24, 140.36], ["福島", 37.75, 140.47],
  ["会津", 37.49, 139.93], ["いわき", 37.05, 140.89],
  ["茨城", 36.34, 140.45], ["水戸", 36.34, 140.45], ["栃木", 36.56, 139.88], ["宇都宮", 36.56, 139.88],
  ["群馬", 36.39, 139.06], ["前橋", 36.39, 139.06], ["埼玉", 35.86, 139.65], ["千葉", 35.61, 140.12],
  ["東京", 35.69, 139.69], ["神奈川", 35.44, 139.64], ["横浜", 35.44, 139.64],
  ["新潟", 37.90, 139.02], ["富山", 36.70, 137.21], ["石川", 36.59, 136.63], ["金沢", 36.59, 136.63],
  ["能登", 37.30, 137.00], ["輪島", 37.39, 136.90], ["珠洲", 37.44, 137.26], ["七尾", 37.04, 136.97],
  ["福井", 36.07, 136.22], ["山梨", 35.66, 138.57], ["甲府", 35.66, 138.57], ["長野", 36.65, 138.18],
  ["松本", 36.24, 137.97], ["岐阜", 35.39, 136.72], ["静岡", 34.98, 138.38], ["伊豆", 34.97, 138.94],
  ["愛知", 35.18, 136.91], ["名古屋", 35.18, 136.91], ["三重", 34.73, 136.51],
  ["滋賀", 35.00, 135.87], ["大津", 35.00, 135.87], ["京都", 35.02, 135.75], ["大阪", 34.69, 135.50],
  ["高槻", 34.85, 135.62], ["堺", 34.57, 135.48], ["兵庫", 34.69, 135.19], ["神戸", 34.69, 135.19],
  ["姫路", 34.81, 134.69], ["淡路", 34.40, 134.85], ["奈良", 34.69, 135.83], ["和歌山", 34.23, 135.17],
  ["鳥取", 35.50, 134.24], ["島根", 35.47, 133.05], ["松江", 35.47, 133.05], ["岡山", 34.66, 133.93],
  ["広島", 34.40, 132.46], ["山口", 34.19, 131.47],
  ["徳島", 34.07, 134.56], ["香川", 34.34, 134.04], ["高松", 34.34, 134.04], ["愛媛", 33.84, 132.77],
  ["松山", 33.84, 132.77], ["高知", 33.56, 133.53],
  ["福岡", 33.61, 130.42], ["北九州", 33.88, 130.88], ["佐賀", 33.25, 130.30], ["長崎", 32.74, 129.87],
  ["熊本", 32.79, 130.74], ["天草", 32.46, 130.19], ["芦北", 32.30, 130.50], ["八代", 32.50, 130.60],
  ["水俣", 32.21, 130.40], ["阿蘇", 32.95, 131.12], ["大分", 33.24, 131.61], ["宮崎", 31.91, 131.42],
  ["日南", 31.60, 131.38], ["鹿児島", 31.56, 130.56], ["奄美", 28.38, 129.49], ["沖縄", 26.21, 127.68],
  ["那覇", 26.21, 127.68], ["石垣", 24.34, 124.16], ["宮古", 24.80, 125.28],
];

export const PAST_EVENTS: Record<string, PastEvent> = {
  osaka2018: {
    id: "osaka2018",
    label: "大阪府北部地震 (2018)",
    name: "大阪府北部",
    originTime: "2018/06/18 07:58:34",
    latitude: 34.844,
    longitude: 135.622,
    depth: 13,
    magnitude: 6.1,
    maxScale: 55,
    tsunamiNotice: "津波の心配なし",
    useRealIntervals: true,
    destinationTime: "2018/06/18 08:01:32",
    destinationTsunamiNotice: "津波の心配なし",
    reports: archives.osaka2018.reports,
    scalePromptReports: archives.osaka2018.scalePromptReports,
    detailScaleReports: [osakaDetail1, osakaDetail2],
    observations: buildObservationsSummary(osakaDetail2.points),
  },
  iburi2018: {
    id: "iburi2018",
    label: "胆振東部地震 (2018)",
    name: "胆振地方中東部",
    originTime: "2018/09/06 03:07:59",
    latitude: 42.690,
    longitude: 142.006,
    depth: 37,
    magnitude: 6.7,
    maxScale: 70,
    tsunamiNotice: "津波の心配なし",
    useRealIntervals: true,
    destinationTime: "2018/09/06 03:11:52",
    destinationTsunamiNotice: "津波の心配なし",
    reports: archives.iburi2018.reports,
    scalePromptReports: archives.iburi2018.scalePromptReports,
    detailScaleReports: [iburiDetail1, iburiDetail2],
    observations: buildObservationsSummary(iburiDetail2.points),
  },
  tohoku2011: {
    id: "tohoku2011",
    label: "東日本大震災 (2011)",
    name: "三陸沖",
    originTime: "2011/03/11 14:46:18",
    latitude: 38.103,
    longitude: 142.861,
    depth: 24,
    magnitude: 9.0,
    maxScale: 70,
    tsunamiNotice: "大津波警報を発表中",
    useRealIntervals: true,
    destinationTime: "2011/03/11 14:50:15",
    destinationTsunamiNotice: "大津波警報を発表中",
    reports: archives.tohoku2011.reports,
    scalePromptReports: archives.tohoku2011.scalePromptReports,
    detailScaleReports: [tohokuDetail1],
    observations: buildObservationsSummary(tohokuDetail1.points),
  },
  tokyo91: {
    id: "tokyo91",
    label: "東京湾 M9.1（EEW取消）",
    name: "東京湾",
    originTime: "2016/08/01 17:09:02",
    latitude: 35.4,
    longitude: 139.9,
    depth: 10,
    magnitude: 9.1,
    maxScale: 70,
    tsunamiNotice: "念のため津波に注意して下さい",
    cancelTest: true,
    cancelElapsed: 17,
    reports: archives.tokyo91.reports,
    observations: [],
  },
  tokyoBay2015: {
    id: "tokyoBay2015",
    label: "東京湾（首都圏直下）(2015)",
    name: "東京湾",
    originTime: "2015/09/12 05:49:06",
    latitude: 35.5,
    longitude: 139.8,
    depth: 57,
    magnitude: 5.2,
    maxScale: 45,
    tsunamiNotice: "津波の心配なし",
    useRealIntervals: true,
    destinationTime: "2015/09/12 05:51:42",
    destinationTsunamiNotice: "津波の心配なし",
    reports: archives.tokyoBay2015.reports,
    scalePromptReports: archives.tokyoBay2015.scalePromptReports,
    detailScaleReports: [tokyoBayDetail1],
    observations: buildObservationsSummary(tokyoBayDetail1.points),
  },
  noto2024: {
    id: "noto2024",
    label: "令和6年能登半島地震 (2024)",
    name: "石川県能登地方",
    originTime: "2024/01/01 16:10:09",
    latitude: 37.5,
    longitude: 137.2,
    depth: 16,
    magnitude: 7.6,
    maxScale: 70,
    tsunamiNotice: "大津波警報を発表中",
    useRealIntervals: true,
    destinationTime: "2024/01/01 16:15:18",
    destinationTsunamiNotice: "大津波警報を発表中",
    reports: archives.noto2024.reports,
    scalePromptReports: archives.noto2024.scalePromptReports,
    detailScaleReports: [notoDetail1, notoDetail2],
    observations: buildObservationsSummary(notoDetail2.points),
  },
  kumamoto2016: {
    id: "kumamoto2016",
    label: "熊本地震（本震）(2016)",
    name: "熊本県熊本地方",
    originTime: "2016/04/16 01:25:05",
    latitude: 32.8,
    longitude: 130.8,
    depth: 10,
    magnitude: 7.1,
    maxScale: 70,
    tsunamiNotice: "津波注意報を発表中",
    useRealIntervals: true,
    destinationTime: "2016/04/16 01:29:32",
    destinationTsunamiNotice: "津波注意報を発表中",
    reports: archives.kumamoto2016.reports,
    scalePromptReports: archives.kumamoto2016.scalePromptReports,
    detailScaleReports: [kumamotoDetail1, kumamotoDetail2],
    observations: buildObservationsSummary(kumamotoDetail2.points),
  },
};
