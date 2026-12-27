export interface DiagnosticCodeInput {
  appVersion?: string | null;
  geoSourceKind?: string | null;
  displayMode?: string | null;
  uiTheme?: string | null;
  online?: boolean | null;
  now?: Date;
}

function clean(value: string | null | undefined, fallback: string): string {
  const cleaned = String(value ?? "")
    .trim()
    .replace(/[^0-9A-Za-z._-]/g, "")
    .slice(0, 40);
  return cleaned || fallback;
}

function formatJstMinute(now: Date): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} JST`;
}

/**
 * 不具合再現用の診断コード。
 * 登録地点・現在地・端末識別子・住所は含めない。自動送信もしない。
 */
export function buildDiagnosticCode(input: DiagnosticCodeInput): string {
  const now = input.now ?? new Date();
  return [
    "EarthQuake Map 診断コード",
    `版: ${clean(input.appVersion, "不明")}`,
    `作成時刻: ${formatJstMinute(now)}`,
    `地図データ: ${clean(input.geoSourceKind, "不明")}`,
    `震度表示: ${clean(input.displayMode, "不明")}`,
    `テーマ: ${clean(input.uiTheme, "不明")}`,
    `通信: ${input.online === false ? "オフライン" : input.online === true ? "オンライン" : "不明"}`,
    "含まないもの: 登録地点・現在地・住所・端末識別子",
  ].join("\n");
}
