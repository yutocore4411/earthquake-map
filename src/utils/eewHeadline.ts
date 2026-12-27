export interface EewHeadlineInput {
  /** 警報なら true、予報なら false。未確定のときは undefined（予報と断定しない） */
  isWarn?: boolean | null;
  cancelled?: boolean | null;
  isFinal?: boolean | null;
  serial?: string | number | null;
  /** 発表時刻（発生時刻ではない）。形式不明なら「発表時刻不明」と出す */
  issueTime?: string | null;
}

export interface EewHeadline {
  kindLabel: string;
  reportLabel: string;
  issueTimeLabel: string;
  followUpLabel: string;
}

function serialNumber(serial: string | number | null | undefined): number | null {
  if (serial === null || serial === undefined) return null;
  const text = String(serial).trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function issueClockText(raw: string | null | undefined): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  // タイムゾーン付き ISO 文字列は先に JST へ変換する（文字列中の時刻をそのまま拾わない）。
  if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(text)) {
    const ms = Date.parse(text);
    if (Number.isFinite(ms)) {
      return new Intl.DateTimeFormat("ja-JP", {
        timeZone: "Asia/Tokyo",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }).format(new Date(ms));
    }
    return null;
  }
  const match = text.match(/(?:^|[T\s])(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (match) {
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const second = match[3] === undefined ? null : Number(match[3]);
    if (hour <= 23 && minute <= 59 && (second === null || second <= 59)) {
      const pad = (v: number) => String(v).padStart(2, "0");
      return second === null
        ? `${pad(hour)}:${pad(minute)}`
        : `${pad(hour)}:${pad(minute)}:${pad(second)}`;
    }
    return null;
  }
  return null;
}

/**
 * 緊急地震速報カード先頭の固定表示。
 * 区分（予報／警報）・報数・発表時刻・続報の有無を、色や音だけに頼らず文字で出す。
 * 区分が未確定のときに「予報」と断定しないことが要点。
 */
export function buildEewHeadline(input: EewHeadlineInput): EewHeadline {
  const cancelled = Boolean(input.cancelled);
  const isFinal = Boolean(input.isFinal);
  const serial = serialNumber(input.serial);

  const kindLabel = cancelled
    ? "緊急地震速報（取消）"
    : input.isWarn === true
      ? "緊急地震速報（警報）"
      : input.isWarn === false
        ? "緊急地震速報（予報）"
        : "緊急地震速報（区分不明）";

  const reportLabel = cancelled
    ? "取消"
    : serial !== null
      ? isFinal
        ? `第${serial}報（最終報）`
        : `第${serial}報`
      : isFinal
        ? "最終報"
        : "報数不明";

  const clock = issueClockText(input.issueTime);
  const issueTimeLabel = clock ? `発表 ${clock}` : "発表時刻不明";

  const followUpLabel = cancelled
    ? "取り消し済みです"
    : isFinal
      ? "最終報です（訂正・取消が出る場合があります）"
      : "続報が出る場合があります";

  return { kindLabel, reportLabel, issueTimeLabel, followUpLabel };
}
