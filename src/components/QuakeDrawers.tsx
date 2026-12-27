import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { SOUND_SLOTS } from "../data/pastEvents";
import type {
  IntensityDisplayMode,
  QuakeEvent,
  SoundFileEntry,
  SoundPrefs,
  SoundSlotKey,
  UiTheme,
  UserLocation,
} from "../types/quake";
import { formatJstYmdHm, formatQuakeDepthText, idOf, n, qmShortScale, scaleName } from "../utils/quakeUtils";
import { replayClockStore } from "../utils/uiStores";
import { PUBLIC_DISTRIBUTION } from "../publicMode";
import { buildDiagnosticCode } from "../utils/diagnosticCode";
import { APP_CHANGELOG } from "../utils/changelog";

const ReplayClockDisplay = memo(function ReplayClockDisplay() {
  const replayClock = useSyncExternalStore(replayClockStore.subscribe, replayClockStore.get);
  return <span className="tabular-nums font-bold">{replayClock}</span>;
});

interface QuakeDrawersProps {
  openDrawer: "settings" | "attribution" | "historySearch" | null;
  onCloseDrawer: () => void;
  onOpenAttribution: () => void;
  geoSourceKind: "topojson" | "fallback";
  userLoc: UserLocation;
  arrivalInfoText: string;
  onToggleArrivalEnabled: (enabled: boolean) => void;
  onSearchAddress: (query: string) => void;
  onRequestGps: () => void;
  soundPrefs: SoundPrefs;
  soundFiles: Partial<Record<SoundSlotKey, SoundFileEntry>>;
  onToggleSoundEnabled: (enabled: boolean) => void;
  onChangeSoundVolume: (vol: number) => void;
  onToggleSoundFallback: (fallback: boolean) => void;
  onToggleSoundTtsUnset: (tts: boolean) => void;
  onPickSoundFile: (slotKey: SoundSlotKey, file: File) => void;
  onTestSound: (slotKey: SoundSlotKey) => void;
  onClearSoundFile: (slotKey: SoundSlotKey) => void;
  onStopSound: () => void;
  scenarioId: string;
  onChangeScenarioId: (id: string) => void;
  onStartReplay: (id: string) => void;
  onReplayScenario: () => void;
  onTriggerCancelTest: () => void;
  isPaused: boolean;
  onTogglePause: () => void;
  onResetToLive: () => void;
  replaySpeed: number;
  onChangeReplaySpeed: (speed: number) => void;
  showPWave: boolean;
  onTogglePWave: (on: boolean) => void;
  showSWave: boolean;
  onToggleSWave: (on: boolean) => void;
  showAreaMarkers: boolean;
  onToggleAreaMarkers: (on: boolean) => void;
  showLegend: boolean;
  onToggleLegend: (on: boolean) => void;
  autoFollow: boolean;
  autoFollowPaused: boolean;
  isEewActive: boolean;
  onToggleAutoFollow: () => void;
  onResumeAutoFollow: () => void;
  displayMode: IntensityDisplayMode;
  onChangeDisplayMode: (mode: IntensityDisplayMode) => void;
  epicenterBlink: boolean;
  onToggleEpicenterBlink: () => void;
  uiTheme: UiTheme;
  onChangeUiTheme: (theme: UiTheme) => void;
  onFullscreen: () => void;
  archiveSearchResults: QuakeEvent[];
  archiveSearchLoading: boolean;
  archiveSearchError: string | null;
  archiveSinceDate: string;
  archiveUntilDate: string;
  archiveMinScale: number;
  archiveKeyword: string;
  selectedArchiveId: string | null;
  onChangeArchiveSinceDate: (val: string) => void;
  onChangeArchiveUntilDate: (val: string) => void;
  onChangeArchiveMinScale: (val: number) => void;
  onChangeArchiveKeyword: (val: string) => void;
  onExecuteArchiveSearch: () => void;
  onResetArchiveSearch: () => void;
  onSelectArchiveEvent: (ev: QuakeEvent) => void;
  dmdataApiKeySaved: boolean;
  dmdataStatus: "idle" | "connecting" | "open" | "closed";
  dmdataError: string | null;
  onSaveDmdataKey: (key: string) => void;
  onClearDmdataKey: () => void;
  forceUpdateChecking: boolean;
  forceUpdateStatusText: string | null;
  onForceUpdate: () => void;
  appVersion?: string;
}

export const QuakeDrawers = memo(function QuakeDrawers({
  openDrawer,
  onCloseDrawer,
  onOpenAttribution,
  geoSourceKind,
  userLoc,
  arrivalInfoText,
  onToggleArrivalEnabled,
  onSearchAddress,
  onRequestGps,
  soundPrefs,
  soundFiles,
  onToggleSoundEnabled,
  onChangeSoundVolume,
  onToggleSoundFallback,
  onToggleSoundTtsUnset,
  onPickSoundFile,
  onTestSound,
  onClearSoundFile,
  onStopSound,
  scenarioId,
  onChangeScenarioId,
  onStartReplay,
  onReplayScenario,
  onTriggerCancelTest,
  isPaused,
  onTogglePause,
  onResetToLive,
  replaySpeed,
  onChangeReplaySpeed,
  showPWave,
  onTogglePWave,
  showSWave,
  onToggleSWave,
  showAreaMarkers,
  onToggleAreaMarkers,
  showLegend,
  onToggleLegend,
  autoFollow,
  autoFollowPaused,
  isEewActive,
  onToggleAutoFollow,
  onResumeAutoFollow,
  displayMode,
  onChangeDisplayMode,
  epicenterBlink,
  onToggleEpicenterBlink,
  uiTheme,
  onChangeUiTheme,
  onFullscreen,
  archiveSearchResults,
  archiveSearchLoading,
  archiveSearchError,
  archiveSinceDate,
  archiveUntilDate,
  archiveMinScale,
  archiveKeyword,
  selectedArchiveId,
  onChangeArchiveSinceDate,
  onChangeArchiveUntilDate,
  onChangeArchiveMinScale,
  onChangeArchiveKeyword,
  onExecuteArchiveSearch,
  onResetArchiveSearch,
  onSelectArchiveEvent,
  dmdataApiKeySaved,
  dmdataStatus,
  dmdataError,
  onSaveDmdataKey,
  onClearDmdataKey,
  forceUpdateChecking,
  forceUpdateStatusText,
  onForceUpdate,
  appVersion,
}: QuakeDrawersProps) {
  const [addressInput, setAddressInput] = useState(userLoc.query || "");
  const [dmdataInput, setDmdataInput] = useState("");
  const [diagnosticCopied, setDiagnosticCopied] = useState(false);
  const settingsRef = useRef<HTMLElement | null>(null);
  const attributionRef = useRef<HTMLElement | null>(null);
  const historySearchRef = useRef<HTMLElement | null>(null);
  const fileInputRefs = useRef<Partial<Record<SoundSlotKey, HTMLInputElement | null>>>({});

  useEffect(() => {
    if (userLoc.query && !addressInput) setAddressInput(userLoc.query);
  }, [userLoc.query]);

  // MapLibre移行メモ: ドロワーは地図コンテナの兄弟要素で上に重なっているため、
  // クリックが地図へ伝播することはない。ここでclick等の伝播を止めると
  // Reactのルート委譲（#rootで受ける合成イベント）まで遮断され、
  // ドロワー内のボタン類が全て反応しなくなるため、伝播停止は行わない。

  useEffect(() => {
    if (!openDrawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseDrawer();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openDrawer, onCloseDrawer]);

  return (
    <>
      <section
        ref={settingsRef}
        className="settings-drawer"
        role="dialog"
        aria-label="設定"
        hidden={openDrawer !== "settings"}
      >
        <div className="settings-drawer-head">
          <span>⚙ 設定・テスト・通知</span>
          <div className="flex items-center gap-1.5">
            <ReplayClockDisplay />
            <button type="button" aria-label="設定を閉じる" onClick={onCloseDrawer}>
              ✕
            </button>
          </div>
        </div>

        {/* 1. 訓練シナリオ再生 */}
        <div className="settings-section">
          <div className="settings-section-title">訓練シナリオ再生・テスト</div>
          <div className="settings-drawer-row">
            <button
              type="button"
              className="settings-accent-red"
              title="東京湾 M9.1 EEW取消テスト"
              onClick={() => onStartReplay("tokyo91")}
            >
              東京湾取消
            </button>
            <button
              type="button"
              className="settings-accent-red"
              title="大阪府北部地震テスト再生"
              onClick={() => onStartReplay("osaka2018")}
            >
              大阪再生
            </button>
            <button type="button" onClick={onTriggerCancelTest}>
              EEW取消
            </button>
            <button type="button" title="最新ライブへ戻る" onClick={onResetToLive}>
              ↺ ライブ復帰
            </button>
          </div>
          <div className="settings-drawer-row">
            <select
              aria-label="過去の大地震・テスト"
              value={scenarioId}
              onChange={(e) => onChangeScenarioId(e.target.value)}
            >
              <option value="osaka2018">大阪北部地震 2018</option>
              <option value="iburi2018">胆振東部地震 2018</option>
              <option value="tohoku2011">東日本大震災 2011</option>
              <option value="tokyo91">東京湾 M9.1（EEW取消テスト）</option>
              <option value="tokyoBay2015">東京湾（首都圏直下）2015</option>
              <option value="noto2024">能登半島地震 2024</option>
              <option value="kumamoto2016">熊本地震（本震）2016</option>
            </select>
            <button type="button" onClick={onReplayScenario}>
              ▶ テスト再生
            </button>
            <button type="button" title="一時停止／再開" onClick={onTogglePause}>
              {isPaused ? "▶ 再開" : "Ⅱ 一時停止"}
            </button>
            <select
              aria-label="再生速度"
              value={replaySpeed}
              onChange={(e) => onChangeReplaySpeed(Number(e.target.value) || 30)}
            >
              <option value={1}>1倍（通常）</option>
              <option value={5}>5倍</option>
              <option value={10}>10倍</option>
              <option value={30}>30倍</option>
            </select>
          </div>
          <div className="settings-drawer-row settings-check-row">
            <label>
              <input
                type="checkbox"
                checked={showPWave}
                onChange={(e) => onTogglePWave(e.target.checked)}
              />
              P波
            </label>
            <label>
              <input
                type="checkbox"
                checked={showSWave}
                onChange={(e) => onToggleSWave(e.target.checked)}
              />
              S波
            </label>
            <label>
              <input
                type="checkbox"
                checked={showAreaMarkers}
                onChange={(e) => onToggleAreaMarkers(e.target.checked)}
              />
              区域
            </label>
            <label>
              <input
                type="checkbox"
                checked={showLegend}
                onChange={(e) => onToggleLegend(e.target.checked)}
              />
              凡例
            </label>
            <label title="EEW発生・続報時の自動視点追従 ON/OFF">
              <input
                type="checkbox"
                checked={autoFollow}
                onChange={onToggleAutoFollow}
              />
              EEW自動追従
            </label>
            {isEewActive && autoFollowPaused && (
              <button
                type="button"
                className="settings-btn-resume"
                onClick={onResumeAutoFollow}
              >
                追従再開
              </button>
            )}
            <button type="button" onClick={onFullscreen}>
              全画面表示
            </button>
            <button type="button" onClick={onOpenAttribution}>
              出典・ライセンス
            </button>
          </div>
          <div className="settings-drawer-row settings-mode-row">
            <span className="settings-field-label">震度表示方式:</span>
            <div className="settings-mode-group" role="group" aria-label="震度表示方式">
              <button
                type="button"
                className={displayMode === "icons" ? "is-active" : ""}
                aria-pressed={displayMode === "icons"}
                onClick={() => onChangeDisplayMode("icons")}
              >
                アイコン
              </button>
              <button
                type="button"
                className={displayMode === "prefecture" ? "is-active" : ""}
                aria-pressed={displayMode === "prefecture"}
                onClick={() => onChangeDisplayMode("prefecture")}
              >
                塗りつぶし
              </button>
              <button
                type="button"
                className={displayMode === "both" ? "is-active" : ""}
                aria-pressed={displayMode === "both"}
                onClick={() => onChangeDisplayMode("both")}
              >
                両方
              </button>
            </div>
            <label title="震源地×マーカーの点滅 ON/OFF">
              <input
                type="checkbox"
                checked={epicenterBlink}
                onChange={onToggleEpicenterBlink}
              />
              震源マーカー（×）の点滅: {epicenterBlink ? "ON" : "OFF"}
            </label>
          </div>
          <div className="settings-drawer-row settings-mode-row">
            <span className="settings-field-label">表示テーマ:</span>
            <div className="settings-mode-group" role="group" aria-label="表示テーマ">
              <button
                type="button"
                className={uiTheme === "blue" ? "is-active" : ""}
                aria-pressed={uiTheme === "blue"}
                onClick={() => onChangeUiTheme("blue")}
              >
                標準（ブルー）
              </button>
              <button
                type="button"
                className={uiTheme === "slate" ? "is-active" : ""}
                aria-pressed={uiTheme === "slate"}
                onClick={() => onChangeUiTheme("slate")}
              >
                スレート（放送風）
              </button>
              <button
                type="button"
                className={uiTheme === "dark" ? "is-active" : ""}
                aria-pressed={uiTheme === "dark"}
                onClick={() => onChangeUiTheme("dark")}
              >
                ダークモード
              </button>
            </div>
          </div>
        </div>

        {/* 2. S波到達予想・住所設定（配布版では無効） */}
        {!PUBLIC_DISTRIBUTION && (
        <div className="settings-section">
          <div className="settings-section-title">📍 住所設定・S波到達予想</div>
          <div className="arrival-drawer-row">
            <label className="inline-flex items-center gap-1.5 font-extrabold cursor-pointer">
              <input
                type="checkbox"
                checked={userLoc.enabled}
                onChange={(e) => onToggleArrivalEnabled(e.target.checked)}
              />
              S波到達予想時刻を表示する（ON / OFF）
            </label>
          </div>
          <div className="arrival-drawer-row">
            <input
              type="text"
              value={addressInput}
              placeholder="住所・市区町村（例: 東京都千代田区 / 札幌市）"
              onChange={(e) => setAddressInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onSearchAddress(addressInput);
              }}
            />
            <button type="button" onClick={() => onSearchAddress(addressInput)}>
              設定
            </button>
            <button type="button" title="現在地を取得" onClick={onRequestGps}>
              GPS
            </button>
          </div>
          <div className="arrival-drawer-info">{arrivalInfoText}</div>
        </div>
        )}

        {/* 3. 音声通知設定 */}
        <div className="settings-section">
          <div className="sound-drawer-head">
            <span>🔊 音声通知設定（任意ファイル）</span>
            <button type="button" title="再生中の音声を停止" onClick={onStopSound}>
              ■ 停止
            </button>
          </div>
          <div className="sound-drawer-controls">
            <label>
              <input
                type="checkbox"
                checked={soundPrefs.enabled}
                onChange={(e) => onToggleSoundEnabled(e.target.checked)}
              />
              音声を有効にする
            </label>
            <label>
              音量{" "}
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(soundPrefs.volume * 100)}
                onChange={(e) => onChangeSoundVolume(Number(e.target.value) / 100)}
              />
              <span className="tabular-nums">{Math.round(soundPrefs.volume * 100)}%</span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={soundPrefs.fallbackBeep}
                onChange={(e) => onToggleSoundFallback(e.target.checked)}
              />
              未設定は簡易音を鳴らす
            </label>
            <label>
              <input
                type="checkbox"
                checked={soundPrefs.ttsUnset}
                onChange={(e) => onToggleSoundTtsUnset(e.target.checked)}
              />
              未設定時は音声読み上げ
            </label>
          </div>

          <div>
            {SOUND_SLOTS.slice(0, 4).map((slot) => (
              <div key={slot.key} className="sound-slot-row">
                <div className="sound-slot-meta">
                  <strong>{slot.label}</strong>
                  <small>{soundFiles[slot.key]?.name || "未設定（ファイルを選択してください）"}</small>
                </div>
                <input
                  ref={(el) => {
                    fileInputRefs.current[slot.key] = el;
                  }}
                  type="file"
                  accept="audio/*"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) onPickSoundFile(slot.key, file);
                    e.target.value = "";
                  }}
                />
                <button type="button" onClick={() => fileInputRefs.current[slot.key]?.click()}>
                  選択
                </button>
                <button type="button" title="試聴" onClick={() => onTestSound(slot.key)}>
                  ▶
                </button>
                <button type="button" title="設定解除" onClick={() => onClearSoundFile(slot.key)}>
                  ✕
                </button>
              </div>
            ))}
          </div>

          <details className="sound-advanced-details" style={{ marginTop: 8 }}>
            <summary className="sound-advanced-summary" style={{ cursor: "pointer", fontSize: "11.5px", fontWeight: 700, padding: "4px 0", color: "var(--qm-accent, #2b6cb0)" }}>
              ▾ 震源情報・震度別・津波の個別音声スロット（14件）を開閉
            </summary>
            <div className="sound-advanced-slots" style={{ marginTop: 4 }}>
              {SOUND_SLOTS.slice(4).map((slot) => (
                <div key={slot.key} className="sound-slot-row">
                  <div className="sound-slot-meta">
                    <strong>{slot.label}</strong>
                    <small>{soundFiles[slot.key]?.name || "未設定（ファイルを選択してください）"}</small>
                  </div>
                  <input
                    ref={(el) => {
                      fileInputRefs.current[slot.key] = el;
                    }}
                    type="file"
                    accept="audio/*"
                    hidden
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) onPickSoundFile(slot.key, file);
                      e.target.value = "";
                    }}
                  />
                  <button type="button" onClick={() => fileInputRefs.current[slot.key]?.click()}>
                    選択
                  </button>
                  <button type="button" title="試聴" onClick={() => onTestSound(slot.key)}>
                    ▶
                  </button>
                  <button type="button" title="設定解除" onClick={() => onClearSoundFile(slot.key)}>
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </details>
          <div className="sound-note">
            ※設定した音声ファイルはブラウザ内に保存されます。テスト再生は「大阪再生」や「▶」で試聴できます。
            未設定時の読み上げは、ブラウザで使える自然な日本語音声（Natural系・Google日本語など）を自動で優先します。
          </div>
        </div>

        {/* 用語・表示の見方と、不具合再現用の診断コード */}
        <div className="settings-section">
          <div className="settings-section-title">表示の見方・用語</div>
          <dl className="help-term-list">
            <div><dt>震度と規模（M）</dt><dd>震度は各地の揺れの強さ、規模（マグニチュード）は地震そのものの大きさです。深い地震では規模が大きくても震度が小さいことがあります。</dd></div>
            <div><dt>緊急地震速報（予報／警報）</dt><dd>区分は発表内容のまま表示します。続報で内容が変わる場合があります。</dd></div>
            <div><dt>未発表・調査中</dt><dd>まだ発表されていない項目です。「揺れなかった」「津波の心配がない」という意味ではありません。</dd></div>
            <div><dt>取り消し</dt><dd>発表が取り消された状態です。取り消し前の表示を現在の情報として扱わないでください。</dd></div>
            <div><dt>訓練・再生表示</dt><dd>過去地震やテストの再生です。実際の地震情報ではありません。</dd></div>
          </dl>
          <div className="settings-section-title">不具合報告用の診断コード</div>
          <p className="sound-note">
            版・表示方式・通信状態だけを含み、登録地点・現在地・住所・端末識別子は含みません。自動送信はしません。
          </p>
          <textarea
            className="diagnostic-code"
            aria-label="診断コード"
            readOnly
            rows={8}
            value={buildDiagnosticCode({
              appVersion,
              geoSourceKind,
              displayMode,
              uiTheme,
              online: typeof navigator === "undefined" ? null : navigator.onLine,
            })}
            onFocus={(e) => e.currentTarget.select()}
          />
          <div className="settings-drawer-row">
            <button
              type="button"
              onClick={() => {
                const text = buildDiagnosticCode({
                  appVersion,
                  geoSourceKind,
                  displayMode,
                  uiTheme,
                  online: typeof navigator === "undefined" ? null : navigator.onLine,
                });
                if (navigator.clipboard?.writeText) {
                  void navigator.clipboard.writeText(text).then(
                    () => setDiagnosticCopied(true),
                    () => setDiagnosticCopied(false)
                  );
                }
              }}
            >
              診断コードをコピー
            </button>
            {diagnosticCopied && <span className="settings-field-label">コピーしました</span>}
          </div>
          <div className="settings-section-title">更新履歴</div>
          {appVersion && <p className="sound-note">現在の版: {appVersion}</p>}
          <dl className="help-term-list">
            {APP_CHANGELOG.map((entry) => (
              <div key={entry.version}>
                <dt>{entry.version}</dt>
                {entry.items.map((item) => (
                  <dd key={item}>・{item}</dd>
                ))}
              </div>
            ))}
          </dl>
        </div>

        {/* 4. DMDATA.JP APIキー設定（静的配布版ではサーバー中継を使わない） */}
        {!PUBLIC_DISTRIBUTION && (
        <>
        <div className="dmdata-key-section">
          <div className="dmdata-key-head">
            <span>⚡ DMDATA.JP WebSocket連携（任意）</span>
            <span
              className={`dmdata-key-status${
                dmdataApiKeySaved && dmdataStatus === "open"
                  ? " is-open"
                  : dmdataApiKeySaved && (dmdataError || dmdataStatus === "closed")
                    ? " is-error"
                    : ""
              }`}
            >
              {!dmdataApiKeySaved
                ? "未設定（無料3系統で稼働）"
                : dmdataStatus === "open"
                  ? "直結稼働中"
                  : dmdataStatus === "connecting"
                    ? "接続中..."
                    : dmdataError || "切断中"}
            </span>
          </div>
          <div className="dmdata-key-row">
            <input
              type="password"
              aria-label="DMDATA.JP APIキー"
              autoComplete="off"
              spellCheck={false}
              value={dmdataInput}
              placeholder={
                dmdataApiKeySaved
                  ? "APIキー設定済（更新時は再入力）"
                  : "DMDATA.JP APIキー（未設定時は無料3系統で自動動作）"
              }
              onChange={(e) => setDmdataInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && dmdataInput.trim()) {
                  onSaveDmdataKey(dmdataInput.trim());
                  setDmdataInput("");
                }
              }}
            />
            <button
              type="button"
              disabled={!dmdataInput.trim()}
              onClick={() => {
                const v = dmdataInput.trim();
                if (!v) return;
                onSaveDmdataKey(v);
                setDmdataInput("");
              }}
            >
              保存
            </button>
            <button
              type="button"
              disabled={!dmdataApiKeySaved && !dmdataInput}
              onClick={() => {
                setDmdataInput("");
                onClearDmdataKey();
              }}
            >
              解除
            </button>
          </div>
          <div className="sound-note">
            ※APIキーはブラウザ（localStorage）に保存され、サーバー経由でDMDATA WebSocketへ安全に接続します。未入力時はWolfx・P2P・気象庁公式の無料3系統で自動動作します。
          </div>
        </div>

        {/* 5. 手動即時更新（GitHub反映） */}
        <div className="dmdata-key-section">
          <div className="settings-drawer-row">
            <button
              type="button"
              disabled={forceUpdateChecking}
              onClick={onForceUpdate}
            >
              {forceUpdateChecking ? "更新確認中..." : "今すぐGitHub更新を確認（即時反映）"}
            </button>
            {forceUpdateStatusText && (
              <span className="settings-field-label">{forceUpdateStatusText}</span>
            )}
          </div>
        </div>
        </>
        )}
      </section>

      <section
        ref={attributionRef}
        className="attribution-drawer"
        role="dialog"
        aria-label="地図データ・地震情報の出典とライセンス"
        hidden={openDrawer !== "attribution"}
      >
        <div className="attribution-drawer-head">
          <span>地図データ・地震情報 出典・ライセンス</span>
          <button type="button" aria-label="出典・ライセンス画面を閉じる" onClick={onCloseDrawer}>
            ✕
          </button>
        </div>
        <div className="attribution-status-badge" data-geo-source={geoSourceKind}>
          現在の地図境界データ:{" "}
          {geoSourceKind === "topojson"
            ? "気象庁 細分区域（194区域）＋ Natural Earth（TopoJSON）読込済"
            : "簡易フォールバック境界（内蔵輪郭ポリゴン表示中）"}
        </div>

        <div className="attribution-list">
          <div className="attribution-item">
            <strong>地図データ（TopoJSON：気象庁 細分区域＋Natural Earth）</strong>
            <p>
              地図データ：気象庁，Natural Earth。国内および北方領土の境界・細分区域塗りつぶしは気象庁「地震情報／細分区域」（政府標準利用規約 第2.0版 / 出典：気象庁）を、海外・千島列島・サハリン等の背景陸域は{" "}
              <a
                href="https://www.naturalearthdata.com/"
                target="_blank"
                rel="noopener noreferrer"
              >
                Natural Earth
              </a>{" "}
              （Public Domain）を利用しています。取得不可時はアプリ内蔵の簡易境界ポリゴンで表示します。
            </p>
          </div>

          <div className="attribution-item">
            <strong>地図描画エンジン</strong>
            <p>
              <a href="https://maplibre.org/" target="_blank" rel="noopener noreferrer">
                MapLibre GL
              </a>{" "}
              — © MapLibre contributors（ライセンス: BSD 3-Clause License）
            </p>
          </div>

          <div className="attribution-item">
            <strong>地震・津波・震度観測点・走時表データ</strong>
            <ul>
              <li>
                <strong>気象庁（JMA）防災情報</strong>: 地震・津波情報 XML/JSON、JMA2001 走時表（政府標準利用規約 第2.0版 / 出典：気象庁）
              </li>
              <li>
                <strong>震度観測点・地域座標辞書</strong>:{" "}
                <a
                  href="https://github.com/iku55/jma_int_stations"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  iku55/jma_int_stations
                </a>{" "}
                （気象庁震度観測点データに基づく公開JSON）
              </li>
              <li>
                <strong>P2P地震情報 API v2</strong>（
                <a
                  href="https://www.p2pquake.net/develop/json_api_v2/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  api.p2pquake.net
                </a>
                ）: 緊急地震速報・地震・津波情報のリアルタイム配信
              </li>
              <li>
                <strong>Wolfx 地震速報 API</strong>（
                <a href="https://wolfx.jp/" target="_blank" rel="noopener noreferrer">
                  wolfx.jp
                </a>
                ）: 緊急地震速報のリアルタイム配信
              </li>
            </ul>
          </div>
        </div>

        <div className="attribution-note">
          ※EarthQuake Map は気象庁発表の緊急地震速報・地震情報・津波情報を、P2P地震情報および Wolfx 経由で表示する非公式の可視化ツールです。独自予測は行っていません。避難・防災判断の際は気象庁および自治体の公式発表を必ずご確認ください。
        </div>
      </section>

      <section
        ref={historySearchRef}
        className="history-search-drawer"
        role="dialog"
        aria-label="過去地震検索"
        hidden={openDrawer !== "historySearch"}
      >
        <div className="history-search-head">
          <span>🔍 過去地震検索（P2P地震情報アーカイブ）</span>
          <div className="history-search-head-actions">
            <button
              type="button"
              title="最新の確定地震・ライブ監視へ戻る"
              onClick={() => {
                onResetToLive();
                onCloseDrawer();
              }}
            >
              ↺ ライブ復帰
            </button>
            <button type="button" aria-label="過去地震検索を閉じる" onClick={onCloseDrawer}>
              ✕
            </button>
          </div>
        </div>

        <div className="history-search-filters">
          <div className="history-search-row">
            <span className="history-search-label">期間</span>
            <input
              type="date"
              aria-label="開始日"
              value={archiveSinceDate}
              onChange={(e) => onChangeArchiveSinceDate(e.target.value)}
            />
            <span>〜</span>
            <input
              type="date"
              aria-label="終了日"
              value={archiveUntilDate}
              onChange={(e) => onChangeArchiveUntilDate(e.target.value)}
            />
            <span className="history-search-label">最小震度</span>
            <select
              aria-label="最小震度"
              value={archiveMinScale}
              onChange={(e) => onChangeArchiveMinScale(Number(e.target.value) || 0)}
            >
              <option value={0}>すべて</option>
              <option value={30}>震度3以上</option>
              <option value={40}>震度4以上</option>
              <option value={45}>震度5弱以上</option>
            </select>
          </div>
          <div className="history-search-row">
            <input
              type="text"
              aria-label="震源地キーワード"
              value={archiveKeyword}
              placeholder="震源地キーワード（例: 熊本 / 能登 / 千葉）"
              onChange={(e) => onChangeArchiveKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onExecuteArchiveSearch();
              }}
            />
            <button
              type="button"
              className="history-search-primary-btn"
              disabled={archiveSearchLoading}
              onClick={onExecuteArchiveSearch}
            >
              {archiveSearchLoading ? "検索中..." : "検索"}
            </button>
            <button
              type="button"
              disabled={archiveSearchLoading}
              onClick={onResetArchiveSearch}
            >
              クリア
            </button>
          </div>
        </div>

        <div className={`history-search-status${archiveSearchError ? " is-error" : ""}`}>
          {archiveSearchLoading
            ? "P2P地震情報アーカイブから取得中..."
            : archiveSearchError
              ? archiveSearchError
              : `${archiveSearchResults.length}件ヒット（クリックで単体表示・「今日」または「ライブ復帰」で最新へ戻る）`}
        </div>

        <div className="history-search-list">
          {!archiveSearchLoading && archiveSearchResults.length === 0 ? (
            <div className="history-search-empty">
              該当する過去の確定地震が見つかりませんでした
            </div>
          ) : (
            archiveSearchResults.map((ev, idx) => {
              const eq = ev.earthquake || {};
              const h = eq.hypocenter || {};
              const maxSc = n(eq.maxScale);
              const badgeClass =
                maxSc !== null && maxSc >= 10 && maxSc <= 70 ? `i${maxSc}` : "is-unknown";
              const mag = n(h.magnitude);
              const dep = n(h.depth);
              const evTime = formatJstYmdHm(eq.originTime || eq.time || ev.time, "--/-- --:--");
              const evKey = idOf(ev);
              const isSelected = Boolean(selectedArchiveId && evKey === selectedArchiveId);
              const issueLabel =
                ev.issue?.type === "ScalePrompt"
                  ? "震度速報"
                  : ev.issue?.type === "Destination"
                    ? "震源情報"
                    : "各地震度";
              return (
                <button
                  key={`${evKey}_${idx}`}
                  type="button"
                  className={`history-search-item${isSelected ? " is-selected" : ""}`}
                  onClick={() => onSelectArchiveEvent(ev)}
                >
                  <span className={`history-search-scale ${badgeClass} tabular-nums`}>
                    {maxSc !== null && maxSc >= 10 ? qmShortScale(maxSc) : "--"}
                  </span>
                  <span className="history-search-main">
                    <span className="history-search-title">
                      {h.name || "震源情報なし"}
                    </span>
                    <span className="history-search-sub tabular-nums">
                      {evTime} · {issueLabel} · {maxSc !== null && maxSc >= 0 ? scaleName(maxSc) : "不明"}
                    </span>
                  </span>
                  <span className="history-search-meta tabular-nums">
                    {mag !== null && mag > 0 ? `M${mag.toFixed(1)}` : "M不明"}
                    {" / "}
                    {formatQuakeDepthText(dep)}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </section>
    </>
  );
});
