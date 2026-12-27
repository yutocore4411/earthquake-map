export interface ChangelogEntry {
  version: string;
  items: string[];
}

/** 設定画面に出す更新履歴。新しい版を先頭に置く。 */
export const APP_CHANGELOG: ChangelogEntry[] = [
  {
    version: "2.0.2.50",
    items: [
      "音声読み上げは自然な日本語音声（Natural系・Google日本語など、ブラウザで使えるもの）を自動で優先",
      "続報が続いたとき、未読の古い報の読み上げを最新報に置き換え（津波の読み上げは保持）",
    ],
  },
  {
    version: "2.0.2.49",
    items: [
      "緊急地震速報の区分（予報／警報）・第○報／最終報・発表時刻・続報の有無をカード先頭に固定表示",
      "設定画面に更新履歴を追加",
    ],
  },
  {
    version: "2.0.2.48",
    items: [
      "設定内に用語解説を追加",
      "個人情報を含めない不具合報告用の診断コードを追加",
      "オフライン時に最後に取得した情報であることを明示",
    ],
  },
];
