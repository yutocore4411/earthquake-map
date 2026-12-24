// 配布版の初期表示・全国表示フレーミング。
// 大きい画面では従来の中心・ズームをそのまま使い、
// 低い画面・狭い画面で北海道北部や九州が切れる場合だけ、
// 日本全体（本州〜北海道・九州）が下部ドックの上に収まるよう
// ズームと中心を計算する。色・デザイン・計算（地震）には触れない。

export const JAPAN_BOUNDS = {
  north: 45.6,
  south: 30.8,
  west: 129.0,
  east: 146.0,
} as const;

export interface JapanFraming {
  centerLat: number;
  centerLon: number;
  zoom: number;
  fitted: boolean;
}

function mercatorY(latDeg: number): number {
  const r = (latDeg * Math.PI) / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
}

function latFromMercatorY(y: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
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
): JapanFraming {
  const centerLon = (JAPAN_BOUNDS.west + JAPAN_BOUNDS.east) / 2; // 137.5
  const fallback: JapanFraming = {
    centerLat: defaultCenterLat,
    centerLon,
    zoom: capZoom,
    fitted: false,
  };
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 200) {
    return fallback;
  }

  const sidePad = 12;
  const topPad = 12;
  // 下部情報バー／ドックに隠れないための確保量。狭い画面ほど相対的に高くなる。
  const bottomReserve = Math.min(width <= 768 ? 200 : 150, height * 0.3);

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
  const zoom = Math.max(4.0, Math.floor(Math.min(capZoom, zoomX, zoomY) * 10) / 10);
  const scale = 256 * Math.pow(2, zoom);
  const boundsCenterY = (mercatorY(JAPAN_BOUNDS.north) + mercatorY(JAPAN_BOUNDS.south)) / 2;
  const centerY = boundsCenterY + (bottomReserve - topPad) / (2 * scale);

  return {
    centerLat: latFromMercatorY(centerY),
    centerLon,
    zoom,
    fitted: true,
  };
}
