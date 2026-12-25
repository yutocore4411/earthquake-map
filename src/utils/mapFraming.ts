// 配布版の初期表示・全国表示フレーミング。
// 日本全体（北海道北部〜沖縄・八重山）が、画面サイズによらず
// 切れずに下部ドックの上へ収まるようズームと中心を計算する。
// 大きい画面では従来のズーム上限（初期表示 5.4 / 全国表示 5.1）を保ち、
// 色・デザイン・計算（地震）には触れない。

export const JAPAN_BOUNDS = {
  north: 45.6, // 北海道北部
  south: 24.0, // 沖縄・八重山南部
  west: 122.9, // 与那国島
  east: 146.0, // 北海道東部
} as const;

// 横向きスマホ等で日本全体を収めるための下限（Leaflet基準ズーム）。
export const MIN_FRAMING_ZOOM = 3.4;

export interface JapanFraming {
  centerLat: number;
  centerLon: number;
  zoom: number;
  fitted: boolean;
  bottomReserve: number;
}

export interface JapanFramingOptions {
  // iPad等のタッチ端末。iPadOS Dock分だけ下部ドックが上へ逃げるため、
  // その分を確保量へ足す（index.css の pointer: coarse 向け調整と対応）。
  coarsePointer?: boolean;
}

function mercatorY(latDeg: number): number {
  const r = (latDeg * Math.PI) / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
}

function latFromMercatorY(y: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/**
 * 下部ドックに隠れないための確保量(px)。index.css のドック配置と対応させる。
 * - スマホ縦（〜768px）: 履歴2件の縦積み＋ボタン群で約330px
 * - 横向きスマホ（769〜932px・高さ500px以下）: 低画面用CSSで
 *   履歴58px＋ボタン行約36px＋下余白4px＝約98px、余裕込み118px
 * - それ以外の低い画面: ドック1行104px＋下余白で約150px
 * - iPad等のタッチ端末: ドック104px＋iPadOS Dock回避92px
 * - PC: ドック約108px
 */
export function bottomReserveFor(
  width: number,
  height: number,
  coarsePointer = false,
): number {
  if (height <= 500) {
    if (width <= 768) return Math.min(268, height * 0.62);
    // 横向きスマホは index.css の低画面用レイアウトでドック実寸が
    // 約98px（履歴58＋gap6＋ボタン約30＋下余白4）になる。
    if (width <= 932) return 118;
    return Math.min(168, height * 0.45);
  }
  if (width <= 768) return Math.min(348, height * 0.5);
  if (width <= 820) return coarsePointer ? 232 : 168;
  return coarsePointer ? 208 : 150;
}

/**
 * @param width  地図コンテナ幅(px)
 * @param height 地図コンテナ高さ(px)
 * @param capZoom 従来のズーム上限（初期表示 5.4 / 全国表示 5.1）
 * @param defaultCenterLat 従来の中心緯度
 */
export function japanFraming(
  width: number,
  height: number,
  capZoom: number,
  defaultCenterLat: number,
  options: JapanFramingOptions = {},
): JapanFraming {
  const centerLon = (JAPAN_BOUNDS.west + JAPAN_BOUNDS.east) / 2; // 134.45
  const bottomReserve = bottomReserveFor(width, height, options.coarsePointer);
  const fallback: JapanFraming = {
    centerLat: defaultCenterLat,
    centerLon,
    zoom: capZoom,
    fitted: false,
    bottomReserve,
  };
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 200) {
    return fallback;
  }

  const sidePad = 12;
  const topPad = 12;

  const scaleAtCap = 256 * Math.pow(2, capZoom);
  const northY = height / 2 + (mercatorY(JAPAN_BOUNDS.north) - mercatorY(defaultCenterLat)) * scaleAtCap;
  const southY = height / 2 + (mercatorY(JAPAN_BOUNDS.south) - mercatorY(defaultCenterLat)) * scaleAtCap;
  const westX = width / 2 + ((JAPAN_BOUNDS.west - centerLon) / 360) * scaleAtCap;
  const eastX = width / 2 + ((JAPAN_BOUNDS.east - centerLon) / 360) * scaleAtCap;

  if (
    northY >= topPad &&
    southY <= height - bottomReserve &&
    westX >= sidePad &&
    eastX <= width - sidePad
  ) {
    return fallback;
  }

  const dxFrac = (JAPAN_BOUNDS.east - JAPAN_BOUNDS.west) / 360;
  const dyFrac = Math.abs(mercatorY(JAPAN_BOUNDS.north) - mercatorY(JAPAN_BOUNDS.south));
  const zoomX = Math.log2(Math.max(1, width - sidePad * 2) / (256 * dxFrac));
  const zoomY = Math.log2(Math.max(1, height - topPad - bottomReserve) / (256 * dyFrac));
  // zoomSnap 0.1 に合わせ、切れないよう切り捨てる。
  const zoom = Math.max(
    MIN_FRAMING_ZOOM,
    Math.floor(Math.min(capZoom, zoomX, zoomY) * 10) / 10,
  );
  const scale = 256 * Math.pow(2, zoom);
  const boundsCenterY = (mercatorY(JAPAN_BOUNDS.north) + mercatorY(JAPAN_BOUNDS.south)) / 2;
  const centerY = boundsCenterY + (bottomReserve - topPad) / (2 * scale);

  return {
    centerLat: latFromMercatorY(centerY),
    centerLon,
    zoom,
    fitted: true,
    bottomReserve,
  };
}
