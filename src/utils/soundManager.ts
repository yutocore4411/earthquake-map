import { SOUND_PRIORITY, SOUND_SLOTS } from "../data/pastEvents";
import type { SoundFileEntry, SoundPrefs, SoundSlotKey } from "../types/quake";
import { analyzeTsunamiText } from "./eventManager";
import { scaleValue, scaleName } from "./quakeUtils";

const SOUND_PREF_KEY = "kisho_sound_prefs_v1";
const SOUND_DB_NAME = "kisho_sounds_v1";
const SOUND_STORE = "files";

// Tracks object URLs minted from IndexedDB audio blobs. Repeated loads
// (re-mount / hot reload) must not accumulate blob URLs forever, so each load
// revokes the URLs it created previously before minting new ones.
const managedSoundUrls = new Set<string>();

function trackSoundUrl(url: string): string {
  managedSoundUrls.add(url);
  return url;
}

function revokeManagedSoundUrls(): void {
  for (const url of managedSoundUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
  managedSoundUrls.clear();
}

function openSoundDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error("no idb"));
      return;
    }
    const req = indexedDB.open(SOUND_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SOUND_STORE)) db.createObjectStore(SOUND_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveSoundToDb(slotKey: SoundSlotKey, file: File): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    const buf = await file.arrayBuffer();
    db = await openSoundDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(SOUND_STORE, "readwrite");
      tx.objectStore(SOUND_STORE).put(
        { name: file.name, type: file.type || "audio/mpeg", data: buf },
        slotKey
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore storage failures
  } finally {
    db?.close();
  }
}

export async function deleteSoundFromDb(slotKey: SoundSlotKey): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    db = await openSoundDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(SOUND_STORE, "readwrite");
      tx.objectStore(SOUND_STORE).delete(slotKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  } finally {
    db?.close();
  }
}

let savedSoundsLoadGeneration = 0;

export async function loadSavedSoundsFromDb(): Promise<Partial<Record<SoundSlotKey, SoundFileEntry>>> {
  // Only the latest load may publish its result. An older in-flight load
  // finishing late must not overwrite newer settings or revoke their URLs.
  const generation = ++savedSoundsLoadGeneration;
  // Release URLs from a previous load so repeated mounting cannot leak blobs.
  revokeManagedSoundUrls();
  const result: Partial<Record<SoundSlotKey, SoundFileEntry>> = {};
  let db: IDBDatabase | null = null;
  try {
    db = await openSoundDb();
    const openedDb = db;
    await Promise.all(
      SOUND_SLOTS.map(
        (slot) =>
          new Promise<void>((resolve) => {
            const tx = openedDb.transaction(SOUND_STORE, "readonly");
            const req = tx.objectStore(SOUND_STORE).get(slot.key);
            req.onsuccess = () => {
              const rec = req.result as { name?: string; type?: string; data?: ArrayBuffer } | undefined;
              if (rec && rec.data) {
                const blob = new Blob([rec.data], { type: rec.type || "audio/mpeg" });
                result[slot.key] = {
                  name: rec.name || "設定済み音声",
                  url: trackSoundUrl(URL.createObjectURL(blob)),
                };
              }
              resolve();
            };
            req.onerror = () => resolve();
          })
      )
    );
  } catch {
    // ignore
  } finally {
    db?.close();
  }
  if (generation !== savedSoundsLoadGeneration) {
    // Superseded by a newer load: drop this stale result and its URLs.
    Object.values(result).forEach((entry) => {
      if (entry?.url) {
        managedSoundUrls.delete(entry.url);
        try {
          URL.revokeObjectURL(entry.url);
        } catch {
          // ignore
        }
      }
    });
    return {};
  }
  return result;
}

export function loadSoundPrefs(): SoundPrefs {
  try {
    const raw = localStorage.getItem(SOUND_PREF_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p === "object") {
        return {
          enabled: p.enabled !== false,
          volume: Math.max(0, Math.min(1, Number.isFinite(Number(p.volume)) ? Number(p.volume) : 0.8)),
          fallbackBeep: Boolean(p.fallbackBeep),
          ttsUnset: p.ttsUnset !== false,
        };
      }
    }
  } catch {
    // ignore
  }
  return { enabled: true, volume: 0.8, fallbackBeep: false, ttsUnset: true };
}

export function saveSoundPrefs(prefs: SoundPrefs): void {
  try {
    localStorage.setItem(SOUND_PREF_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

export class SoundController {
  private activeAudio: HTMLAudioElement | null = null;
  private activeMeta: {
    slotKey: SoundSlotKey;
    priority: number;
    isTsunami: boolean;
    notifyEnded?: () => void;
    replay?: () => void;
  } | null = null;
  private deferredTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private deferredAttempts: Map<string, number> = new Map();
  private audioCtx: AudioContext | null = null;
  private synthTimer: ReturnType<typeof setTimeout> | null = null;
  private audioWatchdog: ReturnType<typeof setTimeout> | null = null;
  private followupTimers: Set<ReturnType<typeof setTimeout>> = new Set();
  private tsunamiFollowupTimers: Set<ReturnType<typeof setTimeout>> = new Set();
  private activeOscillators: Set<OscillatorNode> = new Set();
  private unlocked = false;




  unlock(): void {
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) {
        if (this.audioCtx && this.audioCtx.state === "closed") {
        this.audioCtx = null;
      }
      if (!this.audioCtx) this.audioCtx = new Ctx();
        if (this.audioCtx.state === "suspended") {
          this.audioCtx.resume().catch(() => {});
        }
        if (!this.unlocked) {
          const buf = this.audioCtx.createBuffer(1, 1, 22050);
          const src = this.audioCtx.createBufferSource();
          src.buffer = buf;
          src.connect(this.audioCtx.destination);
          src.onended = () => {
            try {
              src.disconnect();
            } catch {
              // ignore
            }
          };
          src.start(0);
        }
      }
      this.unlocked = true;
    } catch {
      // ignore
    }
  }

  private clearAudioWatchdog(): void {
    if (this.audioWatchdog) {
      clearTimeout(this.audioWatchdog);
      this.audioWatchdog = null;
    }
  }

  private releaseAudio(audio: HTMLAudioElement): void {
    try {
      audio.onended = null;
      audio.onerror = null;
      audio.onabort = null;
      audio.pause();
      audio.removeAttribute("src");
      if (typeof audio.load === "function") audio.load();
    } catch {
      // ignore
    }
  }

  private stopActiveOscillators(): void {
    for (const osc of this.activeOscillators) {
      try {
        osc.stop();
      } catch {
        // ignore
      }
      try {
        osc.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeOscillators.clear();
  }

  private clearFollowupTimers(clearTsunami = false): void {
    for (const tid of this.followupTimers) {
      clearTimeout(tid);
    }
    this.followupTimers.clear();
    if (clearTsunami) {
      for (const tid of this.tsunamiFollowupTimers) {
        clearTimeout(tid);
      }
      this.tsunamiFollowupTimers.clear();
    }
  }

  scheduleFollowup(
    delayMs: number,
    fn: () => void,
    options?: { isTsunami?: boolean }
  ): void {
    const targetSet = options?.isTsunami ? this.tsunamiFollowupTimers : this.followupTimers;
    // Bound pending follow-ups so repeated alerts cannot accumulate timers
    // without limit. The oldest pending follow-up is dropped first; the
    // newest announcement (the one being scheduled now) always survives.
    const maxPending = options?.isTsunami ? 4 : 8;
    while (targetSet.size >= maxPending) {
      const oldest = targetSet.values().next().value as
        | ReturnType<typeof setTimeout>
        | undefined;
      if (oldest === undefined) break;
      clearTimeout(oldest);
      targetSet.delete(oldest);
    }
    const tid = setTimeout(() => {
      targetSet.delete(tid);
      fn();
    }, Math.max(0, delayMs));
    targetSet.add(tid);
  }

  private isTsunamiSlot(slotKey: SoundSlotKey): boolean {
    return String(slotKey).startsWith("tsunami");
  }

  private scheduleDeferredPlay(key: string, fn: () => void): void {
    if (this.deferredTimers.has(key)) return;
    const attempt = (this.deferredAttempts.get(key) || 0) + 1;
    if (attempt > 20) {
      this.deferredAttempts.delete(key);
      return;
    }
    this.deferredAttempts.set(key, attempt);
    const tid = setTimeout(() => {
      this.deferredTimers.delete(key);
      fn();
    }, 1500);
    this.deferredTimers.set(key, tid);
  }

  private clearDeferredPlays(): void {
    for (const tid of this.deferredTimers.values()) clearTimeout(tid);
    this.deferredTimers.clear();
    this.deferredAttempts.clear();
  }

  stop(options?: {
    preserveSpeech?: boolean;
    clearTsunami?: boolean;
    replaceActive?: boolean;
  }): void {
    const clearTsunami = Boolean(options?.clearTsunami);
    if (clearTsunami) this.clearDeferredPlays();
    this.clearFollowupTimers(clearTsunami);
    // A playing tsunami announcement is protected from ordinary stop():
    // only an explicit clearTsunami (full cancellation / user stop) or an
    // internal replace by a higher-priority sound may interrupt it, and
    // the latter re-queues it (see play()).
    const protectActiveTsunami =
      Boolean(this.activeMeta?.isTsunami) && !clearTsunami && !options?.replaceActive;
    if (!protectActiveTsunami) {
      const interrupted = this.activeMeta;
      this.clearAudioWatchdog();
      if (this.synthTimer) {
        clearTimeout(this.synthTimer);
        this.synthTimer = null;
      }
      this.stopActiveOscillators();
      if (this.activeAudio) {
        const prevAudio = this.activeAudio;
        this.activeAudio = null;
        this.activeMeta = null;
        this.releaseAudio(prevAudio);
      } else {
        this.activeMeta = null;
      }
      // Interrupting the primary sound must not lose its tsunami
      // follow-up: fire its onEnded so the follow-up gets scheduled
      // (and priority-deferred if needed) instead of vanishing.
      if (interrupted?.notifyEnded && !interrupted.isTsunami) {
        try {
          interrupted.notifyEnded();
        } catch {
          // ignore
        }
      }
    }
    if (!options?.preserveSpeech) {
      cancelSpeechQueue({ clearTsunami });
    }
  }

  dispose(): void {
    this.stop({ clearTsunami: true });
    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
    }
    this.unlocked = false;
  }

  setVolume(vol: number): void {
    if (this.activeAudio) {
      this.activeAudio.volume = Math.max(0, Math.min(1, vol));
    }
  }

  private playSynthFallback(
    slotKey: SoundSlotKey,
    volume: number,
    onEnded?: () => void,
    onStarted?: () => void
  ): void {
    let ended = false;
    const finishFallback = () => {
      if (ended) return;
      ended = true;
      if (onEnded) {
        try {
          onEnded();
        } catch {
          // ignore
        }
      }
    };
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) {
        finishFallback();
        return;
      }
      if (this.audioCtx && this.audioCtx.state === "closed") {
        this.audioCtx = null;
      }
      if (!this.audioCtx) this.audioCtx = new Ctx();
      if (this.audioCtx.state === "suspended") {
        this.audioCtx.resume().catch(() => {});
      }
      const ctx = this.audioCtx;
      const now = ctx.currentTime;
      const vol = Math.max(0.02, volume * 0.35);
      const patterns: Partial<Record<SoundSlotKey, Array<[number, number, number]>>> = {
        eewWarn: [[880, 0, 0.14], [1175, 0.16, 0.14], [880, 0.32, 0.14], [1175, 0.48, 0.22]],
        eewForecast: [[660, 0, 0.14], [880, 0.16, 0.20]],
        eewUpdate: [[784, 0, 0.10], [988, 0.12, 0.14]],
        detailScale: [[523, 0, 0.12], [659, 0.14, 0.12], [784, 0.28, 0.24]],
        destination: [[587, 0, 0.15], [740, 0.17, 0.22]],
        scale1: [[440, 0, 0.15]],
        scale2: [[494, 0, 0.15]],
        scale3: [[554, 0, 0.15]],
        scale4: [[587, 0, 0.15]],
        scale5lower: [[659, 0, 0.15]],
        scale5upper: [[698, 0, 0.15]],
        scale6lower: [[784, 0, 0.15]],
        scale6upper: [[880, 0, 0.15]],
        scale7: [[988, 0, 0.20]],
        tsunamiForecast: [[523, 0, 0.20], [659, 0.22, 0.20]],
        tsunamiAdvisory: [[587, 0, 0.20], [740, 0.22, 0.20]],
        tsunamiWarning: [[659, 0, 0.20], [830, 0.22, 0.20]],
        tsunamiMajorWarning: [[880, 0, 0.25], [1175, 0.28, 0.30]],
      };
      const notes = patterns[slotKey] || [[660, 0, 0.15]];
      let maxEnd = 0;
      notes.forEach(([freq, offset, dur]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = slotKey === "eewWarn" ? "triangle" : "sine";
        osc.frequency.setValueAtTime(freq, now + offset);
        gain.gain.setValueAtTime(0.001, now + offset);
        gain.gain.exponentialRampToValueAtTime(vol, now + offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        this.activeOscillators.add(osc);
        osc.onended = () => {
          this.activeOscillators.delete(osc);
          try {
            osc.disconnect();
            gain.disconnect();
          } catch {
            // ignore
          }
        };
        osc.start(now + offset);
        osc.stop(now + offset + dur + 0.02);
        if (offset + dur > maxEnd) maxEnd = offset + dur;
      });
      if (onStarted) {
        try {
          onStarted();
        } catch {
          // ignore
        }
      }
      const pri = SOUND_PRIORITY[slotKey] || 0;
      const meta = {
        slotKey,
        priority: pri,
        isTsunami: this.isTsunamiSlot(slotKey),
        notifyEnded: onEnded,
      };
      this.activeMeta = meta;
      if (this.synthTimer) clearTimeout(this.synthTimer);
      this.synthTimer = setTimeout(() => {
        this.synthTimer = null;
        if (this.activeMeta === meta) this.activeMeta = null;
        finishFallback();
      }, Math.ceil((maxEnd + 0.05) * 1000));
    } catch {
      finishFallback();
    }
  }

  play(
    slotKey: SoundSlotKey,
    prefs: SoundPrefs,
    files: Partial<Record<SoundSlotKey, SoundFileEntry>>,
    forceTest = false,
    onBlocked?: () => void,
    onEnded?: () => void,
    onStarted?: () => void
  ): void {
    if (!forceTest && !prefs.enabled) return;
    const nextPriority = SOUND_PRIORITY[slotKey] || 0;
    const isPlayingFile = Boolean(this.activeAudio && !this.activeAudio.ended);
    const isPlayingSynth = Boolean(!this.activeAudio && this.activeMeta);
    if (!forceTest && (isPlayingFile || isPlayingSynth) && this.activeMeta) {
      if (nextPriority < this.activeMeta.priority) {
        // Priority-rejected tsunami announcements (and primaries carrying
        // a tsunami follow-up via onEnded) are rescheduled, not dropped.
        if (this.isTsunamiSlot(slotKey) || onEnded) {
          this.scheduleDeferredPlay(`play:${slotKey}`, () =>
            this.play(slotKey, prefs, files, forceTest, onBlocked, onEnded, onStarted)
          );
        }
        return;
      }
      // Higher/equal priority sound interrupting a playing tsunami
      // announcement: re-queue the tsunami sound so it replays after.
      if (
        this.activeMeta.isTsunami &&
        !this.isTsunamiSlot(slotKey) &&
        this.activeMeta.replay
      ) {
        const replay = this.activeMeta.replay;
        const replayKey = `play:${this.activeMeta.slotKey}`;
        this.scheduleDeferredPlay(replayKey, replay);
      }
    }

    this.deferredAttempts.delete(`play:${slotKey}`);
    let endedNotified = false;
    const notifyEnded = () => {
      if (endedNotified) return;
      endedNotified = true;
      if (onEnded) {
        try {
          onEnded();
        } catch {
          // ignore
        }
      }
    };
    let startedNotified = false;
    const notifyStarted = () => {
      if (startedNotified) return;
      startedNotified = true;
      if (onStarted) {
        try {
          onStarted();
        } catch {
          // ignore
        }
      }
    };

    const entry = files[slotKey];
    if (entry?.url) {
      this.stop({ preserveSpeech: true, replaceActive: true });
      try {
        const audio = new Audio(entry.url);
        audio.volume = Math.max(0, Math.min(1, prefs.volume));
        const meta = {
          slotKey,
          priority: nextPriority,
          isTsunami: this.isTsunamiSlot(slotKey),
          notifyEnded,
          replay: this.isTsunamiSlot(slotKey)
            ? () => this.play(slotKey, prefs, files, forceTest, onBlocked, onEnded, onStarted)
            : undefined,
        };
        this.activeAudio = audio;
        this.activeMeta = meta;
        const clearIfCurrent = () => {
          if (this.activeAudio === audio) {
            this.clearAudioWatchdog();
            this.activeAudio = null;
            this.activeMeta = null;
          }
        };
        let fallbackTriggered = false;
        const triggerFallbackIfAllowed = () => {
          if (fallbackTriggered) return;
          fallbackTriggered = true;
          if (prefs.fallbackBeep || forceTest) {
            this.playSynthFallback(slotKey, prefs.volume, notifyEnded, notifyStarted);
          } else {
            notifyEnded();
          }
        };
        this.audioWatchdog = setTimeout(() => {
          const wasCurrent = this.activeAudio === audio;
          this.releaseAudio(audio);
          clearIfCurrent();
          if (wasCurrent) {
            notifyEnded();
          }
        }, 45_000);
        audio.onended = () => {
          this.releaseAudio(audio);
          clearIfCurrent();
          notifyEnded();
        };

        audio.onerror = () => {
          const wasCurrent = this.activeAudio === audio;
          this.releaseAudio(audio);
          clearIfCurrent();
          if (wasCurrent) {
            triggerFallbackIfAllowed();
          }
        };
        audio.onabort = () => {
          const wasCurrent = this.activeAudio === audio;
          this.releaseAudio(audio);
          clearIfCurrent();
          if (wasCurrent) {
            notifyEnded();
          }
        };
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === "function") {
          playPromise
            .then(() => {
              if (this.activeAudio === audio) {
                notifyStarted();
              }
            })
            .catch((err) => {
              const wasCurrent = this.activeAudio === audio;
              this.releaseAudio(audio);
              clearIfCurrent();
              if (err?.name === "NotAllowedError") {
                if (onBlocked) onBlocked();
                if (wasCurrent) {
                  notifyEnded();
                }
                return;
              }
              if (wasCurrent) {
                triggerFallbackIfAllowed();
              }
            });
        } else if (this.activeAudio === audio) {
          notifyStarted();
        }
      } catch {
        // Malformed / unloadable source must never throw out of the alert handler.
        // Release whatever we started and fall back to the synthesized beep.
        this.stop({ preserveSpeech: true, replaceActive: true });
        if (prefs.fallbackBeep || forceTest) {
          this.playSynthFallback(slotKey, prefs.volume, notifyEnded, notifyStarted);
        } else {
          notifyEnded();
        }
      }
    } else if (prefs.fallbackBeep || forceTest) {
      this.stop({ preserveSpeech: true, replaceActive: true });
      this.playSynthFallback(slotKey, prefs.volume, notifyEnded, notifyStarted);
      if (this.activeMeta && this.isTsunamiSlot(slotKey)) {
        this.activeMeta.replay = () =>
          this.play(slotKey, prefs, files, forceTest, onBlocked, onEnded, onStarted);
      }
    } else {
      notifyEnded();
    }
  }
}

interface QueuedSpeechItem {
  text: string;
  volume: number;
  rate: number;
  supersedeKey?: string;
  isTsunami?: boolean;
  hasTsunamiFollowup?: boolean;
  onStart?: () => void;
  onComplete?: () => void;
}

const MAX_SPEECH_QUEUE = 4;
const speechQueue: QueuedSpeechItem[] = [];
let speechActive = false;
let activeUtterance: SpeechSynthesisUtterance | null = null;
let activeSpeechText: string | null = null;
let activeSpeechItem: QueuedSpeechItem | null = null;
let speechWatchdog: ReturnType<typeof setTimeout> | null = null;
let lastCompletedSpeechText: string | null = null;
let lastCompletedSpeechAt = 0;

function getSpeechSynthesisApi(): SpeechSynthesis | null {
  try {
    const g = globalThis as unknown as {
      window?: { speechSynthesis?: SpeechSynthesis };
      speechSynthesis?: SpeechSynthesis;
    };
    return g.window?.speechSynthesis ?? g.speechSynthesis ?? null;
  } catch {
    return null;
  }
}

function getUtteranceConstructor(): (new (text?: string) => SpeechSynthesisUtterance) | null {
  try {
    const g = globalThis as unknown as {
      window?: { SpeechSynthesisUtterance?: new (text?: string) => SpeechSynthesisUtterance };
      SpeechSynthesisUtterance?: new (text?: string) => SpeechSynthesisUtterance;
    };
    return g.SpeechSynthesisUtterance ?? g.window?.SpeechSynthesisUtterance ?? null;
  } catch {
    return null;
  }
}

export interface SpeechVoiceLike {
  name: string;
  lang: string;
  localService?: boolean;
  default?: boolean;
}

/**
 * 読み上げは自然な音声を優先する。ブラウザ既定の日本語音声は機械的で
 * 聞き取りにくいことがあるため、利用可能な音声から
 * Edge の Natural 系、Chrome の Google 日本語、Apple の高品質音声などを
 * 名前と種別で採点して選ぶ。日本語音声が無ければ null（既定に任せる）。
 */
export function pickNaturalJapaneseVoice<T extends SpeechVoiceLike>(
  voices: readonly T[] | null | undefined
): T | null {
  if (!voices || voices.length === 0) return null;
  let best: T | null = null;
  let bestScore = -Infinity;
  for (const voice of voices) {
    const lang = String(voice.lang || "").toLowerCase().replace("_", "-");
    if (!lang.startsWith("ja")) continue;
    const name = String(voice.name || "");
    const lower = name.toLowerCase();
    let score = 0;
    if (lang === "ja-jp") score += 10;
    // 自然なニューラル音声の明示（Edge: "Microsoft Nanami Online (Natural)" 等）
    if (lower.includes("natural")) score += 100;
    if (lower.includes("neural")) score += 90;
    if (lower.includes("premium") || lower.includes("enhanced")) score += 60;
    if (lower.includes("online")) score += 40;
    // 実績のある自然な日本語音声
    if (lower.includes("nanami")) score += 50;
    if (lower.includes("keita")) score += 45;
    if (lower.includes("google") && (name.includes("日本語") || lower.includes("japanese"))) score += 55;
    if (lower.includes("kyoko")) score += 35;
    if (lower.includes("otoya")) score += 35;
    if (lower.includes("sayaka")) score += 20;
    if (lower.includes("haruka")) score += 15;
    if (lower.includes("ichiro")) score += 10;
    // オンライン音声は一般にローカルの旧来音声より自然。ただし名前の
    // 手がかりが無いオンライン音声を高品質ローカルより優先しすぎない。
    if (voice.localService === false) score += 25;
    if (voice.default) score += 1;
    // 明らかに機械的な音声は避ける
    if (lower.includes("espeak") || lower.includes("compact") || lower.includes("eloquence")) score -= 80;
    if (score > bestScore) {
      bestScore = score;
      best = voice;
    }
  }
  return best;
}

function currentNaturalJapaneseVoice(): SpeechSynthesisVoice | null {
  try {
    const synth = getSpeechSynthesisApi();
    if (!synth || typeof synth.getVoices !== "function") return null;
    return pickNaturalJapaneseVoice(synth.getVoices());
  } catch {
    return null;
  }
}

function clearSpeechWatchdog(): void {
  if (speechWatchdog) {
    clearTimeout(speechWatchdog);
    speechWatchdog = null;
  }
}

export function cancelSpeechQueue(options?: { clearTsunami?: boolean }): void {
  const clearTsunami = Boolean(options?.clearTsunami);
  clearSpeechWatchdog();
  const preservedItems = clearTsunami
    ? []
    : speechQueue.filter((item) => item.isTsunami || item.hasTsunamiFollowup);
  const interruptedActive = !clearTsunami ? activeSpeechItem : null;

  speechQueue.length = 0;
  speechActive = false;
  activeUtterance = null;
  activeSpeechText = null;
  activeSpeechItem = null;
  lastCompletedSpeechText = null;
  lastCompletedSpeechAt = 0;
  try {
    const synth = getSpeechSynthesisApi();
    synth?.cancel?.();
  } catch {
    // ignore
  }

  if (!clearTsunami) {
    if (interruptedActive?.isTsunami) {
      preservedItems.unshift(interruptedActive);
    } else if (interruptedActive?.hasTsunamiFollowup && interruptedActive.onComplete) {
      try {
        interruptedActive.onComplete();
      } catch {
        // ignore
      }
    }
    if (preservedItems.length > 0) {
      speechQueue.push(...preservedItems);
      setTimeout(() => {
        pumpSpeechQueue();
      }, 0);
    }
  }
}

export function getSpeechQueueDebugState(): {
  active: boolean;
  activeText: string | null;
  queuedTexts: string[];
} {
  return {
    active: speechActive,
    activeText: activeSpeechText,
    queuedTexts: speechQueue.map((item) => item.text),
  };
}

function pumpSpeechQueue(): void {
  if (speechActive || speechQueue.length === 0) return;
  const synth = getSpeechSynthesisApi();
  const UtteranceCtor = getUtteranceConstructor();
  if (!synth || !UtteranceCtor) {
    speechQueue.length = 0;
    return;
  }

  const next = speechQueue.shift();
  if (!next) return;

  try {
    if (synth.paused && typeof synth.resume === "function") {
      synth.resume();
    }
    if (synth.speaking || synth.pending) {
      try {
        synth.cancel();
      } catch {
        // ignore
      }
    }
    const utterance = new UtteranceCtor(next.text);
    utterance.lang = "ja-JP";
    utterance.volume = next.volume;
    utterance.rate = next.rate;
    utterance.pitch = 1;
    const naturalVoice = currentNaturalJapaneseVoice();
    if (naturalVoice) {
      try {
        utterance.voice = naturalVoice;
      } catch {
        // 音声の割り当てに失敗しても既定音声で読み上げる
      }
    }

    speechActive = true;
    activeUtterance = utterance;
    activeSpeechText = next.text;
    activeSpeechItem = next;

    let started = false;
    const notifyStart = () => {
      if (started) return;
      started = true;
      if (next.onStart) {
        try {
          next.onStart();
        } catch {
          // ignore
        }
      }
    };

    let finished = false;
    const finishItem = (fromWatchdog = false) => {
      if (finished || activeUtterance !== utterance) return;
      finished = true;
      clearSpeechWatchdog();
      lastCompletedSpeechText = next.text;
      lastCompletedSpeechAt = Date.now();
      activeUtterance = null;
      activeSpeechText = null;
      activeSpeechItem = null;
      speechActive = false;
      if (fromWatchdog) {
        try {
          synth.cancel?.();
        } catch {
          // ignore
        }
      }
      if (next.onComplete) {
        try {
          next.onComplete();
        } catch {
          // ignore
        }
      }
      pumpSpeechQueue();
    };

    utterance.onstart = notifyStart;
    utterance.onend = () => finishItem(false);
    utterance.onerror = () => finishItem(false);

    const watchdogMs = Math.max(4000, Math.min(12000, Math.round((next.text.length * 380) / next.rate)));
    clearSpeechWatchdog();
    speechWatchdog = setTimeout(() => finishItem(true), watchdogMs);

    synth.speak(utterance);
    notifyStart();
  } catch {
    clearSpeechWatchdog();
    activeUtterance = null;
    activeSpeechText = null;
    activeSpeechItem = null;
    speechActive = false;
    if (next.onComplete) {
      try {
        next.onComplete();
      } catch {
        // ignore
      }
    }
    pumpSpeechQueue();
  }
}

export function speakText(
  text: string,
  prefs: SoundPrefs,
  forceTest = false,
  options?: {
    interrupt?: boolean;
    rate?: number;
    /** 同じキーの未読（キュー内）の古い報を最新報で置き換える。再生中は文の区切りまで待つ。 */
    supersedeKey?: string;
    isTsunami?: boolean;
    hasTsunamiFollowup?: boolean;
    onStart?: () => void;
    onComplete?: () => void;
  }
): boolean {
  if (!forceTest && (!prefs.enabled || prefs.ttsUnset === false)) return false;
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  const synth = getSpeechSynthesisApi();
  const UtteranceCtor = getUtteranceConstructor();
  if (!synth || !UtteranceCtor) return false;

  if (options?.isTsunami && speechQueue.some((item) => item.isTsunami && item.text === trimmed)) {
    return true;
  }

  if (options?.interrupt) {
    cancelSpeechQueue();
  } else {
    const tailText = speechQueue.length > 0 ? speechQueue[speechQueue.length - 1].text : null;
    if (activeSpeechText === trimmed || tailText === trimmed) {
      return false;
    }
    if (
      !speechActive &&
      speechQueue.length === 0 &&
      lastCompletedSpeechText === trimmed &&
      Date.now() - lastCompletedSpeechAt < 1200
    ) {
      return false;
    }
  }

  if (options?.supersedeKey) {
    for (let i = speechQueue.length - 1; i >= 0; i -= 1) {
      const stale = speechQueue[i];
      if (stale.supersedeKey !== options.supersedeKey || stale.isTsunami) continue;
      speechQueue.splice(i, 1);
      if (stale.hasTsunamiFollowup && stale.onComplete) {
        try {
          stale.onComplete();
        } catch {
          // ignore
        }
      }
    }
  }

  while (speechQueue.length >= MAX_SPEECH_QUEUE) {
    const evictIdx = speechQueue.findIndex(
      (item) => !item.isTsunami && !item.hasTsunamiFollowup
    );
    if (evictIdx >= 0) {
      speechQueue.splice(evictIdx, 1);
      continue;
    }
    const nonTsunamiOnlyIdx = speechQueue.findIndex((item) => !item.isTsunami);
    if (nonTsunamiOnlyIdx >= 0) {
      const [evicted] = speechQueue.splice(nonTsunamiOnlyIdx, 1);
      if (evicted?.onComplete) {
        try {
          evicted.onComplete();
        } catch {
          // ignore
        }
      }
      continue;
    }
    if (!options?.isTsunami && !options?.hasTsunamiFollowup) {
      return false;
    }
    // Queue is full of tsunami-related items. Keep the hard cap: drop the
    // oldest queued item instead of growing without limit. Its follow-up
    // still fires so a pending tsunami announcement is not lost silently.
    const [dropped] = speechQueue.splice(0, 1);
    if (dropped?.onComplete) {
      try {
        dropped.onComplete();
      } catch {
        // ignore
      }
    }
  }
  const safeRate = Math.max(0.8, Math.min(1.5, Number.isFinite(options?.rate) ? Number(options?.rate) : 1.0));
  speechQueue.push({
    text: trimmed,
    volume: Math.max(0, Math.min(1, prefs.volume)),
    rate: safeRate,
    supersedeKey: options?.supersedeKey,
    isTsunami: options?.isTsunami,
    hasTsunamiFollowup: options?.hasTsunamiFollowup,
    onStart: options?.onStart,
    onComplete: options?.onComplete,
  });
  pumpSpeechQueue();
  return true;
}

export function resolveScaleSlotKey(scaleInput: unknown): SoundSlotKey | null {
  const sc = scaleValue(scaleInput);
  if (sc === null || sc < 10) return null;
  if (sc <= 10) return "scale1";
  if (sc <= 20) return "scale2";
  if (sc <= 30) return "scale3";
  if (sc <= 40) return "scale4";
  if (sc === 45 || sc === 46) return "scale5lower";
  if (sc === 50) return "scale5upper";
  if (sc === 55) return "scale6lower";
  if (sc === 60) return "scale6upper";
  if (sc >= 70) return "scale7";
  return null;
}

export function resolveTsunamiSlotKey(tsunamiText: unknown): SoundSlotKey | null {
  if (!tsunamiText) return null;
  const raw = String(tsunamiText).trim();
  if (!raw) return null;
  if (raw === "MajorWarning") return "tsunamiMajorWarning";
  if (raw === "Warning") return "tsunamiWarning";
  if (raw === "Watch") return "tsunamiAdvisory";
  if (raw === "NonEffective") return "tsunamiForecast";
  if (raw === "None" || raw === "Checking" || raw === "Unknown") return null;

  const { activeText } = analyzeTsunamiText(raw);
  if (!activeText) return null;

  if (activeText.includes("大津波")) return "tsunamiMajorWarning";
  if (activeText.includes("警報")) return "tsunamiWarning";
  if (activeText.includes("注意報")) return "tsunamiAdvisory";
  if (activeText.includes("若干の海面変動") || activeText.includes("津波予報")) {
    return "tsunamiForecast";
  }
  return null;
}

let lastPlayedTsunamiSlot: SoundSlotKey | null = null;
let lastPlayedTsunamiText: string | null = null;
let lastTsunamiPlayedAt = 0;

export function resetTsunamiSoundCache(): void {
  lastPlayedTsunamiSlot = null;
  lastPlayedTsunamiText = null;
  lastTsunamiPlayedAt = 0;
}

function tsunamiRank(slot: SoundSlotKey): number {
  if (slot === "tsunamiMajorWarning") return 4;
  if (slot === "tsunamiWarning") return 3;
  if (slot === "tsunamiAdvisory") return 2;
  if (slot === "tsunamiForecast") return 1;
  return 0;
}

function canPlayTsunami(slot: SoundSlotKey): boolean {
  const now = Date.now();
  const withinWindow = lastPlayedTsunamiSlot !== null && now - lastTsunamiPlayedAt < 300_000;
  if (withinWindow && tsunamiRank(slot) <= tsunamiRank(lastPlayedTsunamiSlot!)) {
    return false;
  }
  return true;
}

function markTsunamiPlayed(slot: SoundSlotKey, tsunamiText?: unknown): void {
  lastPlayedTsunamiSlot = slot;
  lastPlayedTsunamiText = String(tsunamiText || "");
  lastTsunamiPlayedAt = Date.now();
}



export function playScalePromptNotification(params: {
  maxScale?: unknown;
  tsunamiText?: unknown;
  prefs: SoundPrefs;
  files: Partial<Record<SoundSlotKey, SoundFileEntry>>;
  soundCtrl: SoundController;
  forceTest?: boolean;
  replaySpeed?: number;
  announceScale?: boolean;
  interrupt?: boolean;
}): void {
  const {
    maxScale,
    tsunamiText,
    prefs,
    files,
    soundCtrl,
    forceTest = false,
    replaySpeed = 1,
    announceScale = true,
    interrupt = true,
  } = params;
  if (!forceTest && !prefs.enabled) return;

  const speechRate = replaySpeed >= 10 ? 1.2 : 1.0;
  if (interrupt) {
    cancelSpeechQueue();
    soundCtrl.stop({ preserveSpeech: true });
  }

  // Tsunami follow-up: a ScalePrompt carrying tsunami text must announce
  // it after the scale announcement, exactly like the detail report path.
  const tsunamiSlot = resolveTsunamiSlotKey(tsunamiText);
  const canScheduleTsunami = Boolean(tsunamiSlot && canPlayTsunami(tsunamiSlot));
  const playTsunamiNow = () => {
    if (!tsunamiSlot || !canPlayTsunami(tsunamiSlot)) return;
    const tsunamiEntry = files[tsunamiSlot];
    const tsunamiNames: Record<string, string> = {
      tsunamiForecast: "津波予報が発表されました",
      tsunamiAdvisory: "津波注意報が発表されました",
      tsunamiWarning: "津波警報が発表されました",
      tsunamiMajorWarning: "大津波警報が発表されました",
    };
    const ttsMsg = tsunamiNames[tsunamiSlot];
    const markPlayed = () => markTsunamiPlayed(tsunamiSlot, tsunamiText);
    if (tsunamiEntry?.url) {
      soundCtrl.play(tsunamiSlot, prefs, files, forceTest, undefined, undefined, markPlayed);
    } else if (prefs.ttsUnset !== false && ttsMsg) {
      speakText(ttsMsg, prefs, forceTest, {
        rate: speechRate,
        isTsunami: true,
        onStart: markPlayed,
      });
    } else if (prefs.fallbackBeep || forceTest) {
      soundCtrl.play(tsunamiSlot, prefs, files, forceTest, undefined, undefined, markPlayed);
    }
  };
  const scheduleTsunamiFollowup = (delayMs: number) => {
    if (canScheduleTsunami) {
      soundCtrl.scheduleFollowup(delayMs, playTsunamiNow, { isTsunami: true });
    }
  };

  let primaryAnnounced = false;
  if (announceScale !== false) {
    const scaleSlot = resolveScaleSlotKey(maxScale);
    const scaleEntry = scaleSlot ? files[scaleSlot] : null;

    if (scaleEntry?.url) {
      primaryAnnounced = true;
      soundCtrl.play(
        scaleSlot!,
        prefs,
        files,
        forceTest,
        undefined,
        canScheduleTsunami ? () => scheduleTsunamiFollowup(250) : undefined
      );
    }

    if (prefs.ttsUnset !== false) {
      const scName = scaleName(scaleValue(maxScale));
      if (scName && scName !== "不明") {
        const scaleTts = `最大震度${scName.replace("震度", "")}の地震が発表されました`;
        const queued = speakText(scaleTts, prefs, forceTest, {
          rate: speechRate,
          supersedeKey: "scalePrompt",
          hasTsunamiFollowup: canScheduleTsunami,
          onComplete: canScheduleTsunami ? () => scheduleTsunamiFollowup(650) : undefined,
        });
        if (queued) primaryAnnounced = true;
      }
    }
  }
  if (!primaryAnnounced) {
    scheduleTsunamiFollowup(250);
  }
}

export function playDetailedNotification(params: {
  slotKey: SoundSlotKey;
  maxScale?: unknown;
  tsunamiText?: unknown;
  defaultTtsText?: string;
  prefs: SoundPrefs;
  files: Partial<Record<SoundSlotKey, SoundFileEntry>>;
  soundCtrl: SoundController;
  forceTest?: boolean;
  replaySpeed?: number;
  interrupt?: boolean;
}): void {
  const {
    slotKey,
    tsunamiText,
    defaultTtsText,
    prefs,
    files,
    soundCtrl,
    forceTest = false,
    replaySpeed = 1,
    interrupt = true,
  } = params;
  if (!forceTest && !prefs.enabled) return;

  const speechRate = replaySpeed >= 10 ? 1.2 : 1.0;
  if (interrupt) {
    cancelSpeechQueue();
    soundCtrl.stop({ preserveSpeech: true });
  }

  const tsunamiSlot = resolveTsunamiSlotKey(tsunamiText);
  const canScheduleTsunami = Boolean(tsunamiSlot && canPlayTsunami(tsunamiSlot));

  const playTsunamiNow = () => {
    if (!tsunamiSlot || !canPlayTsunami(tsunamiSlot)) return;
    const tsunamiEntry = files[tsunamiSlot];
    const tsunamiNames: Record<string, string> = {
      tsunamiForecast: "津波予報が発表されました",
      tsunamiAdvisory: "津波注意報が発表されました",
      tsunamiWarning: "津波警報が発表されました",
      tsunamiMajorWarning: "大津波警報が発表されました",
    };
    const ttsMsg = tsunamiNames[tsunamiSlot];
    const markPlayed = () => markTsunamiPlayed(tsunamiSlot, tsunamiText);
    if (tsunamiEntry?.url) {
      soundCtrl.play(tsunamiSlot, prefs, files, forceTest, undefined, undefined, markPlayed);
    } else if (prefs.ttsUnset !== false && ttsMsg) {
      speakText(ttsMsg, prefs, forceTest, {
        rate: speechRate,
        isTsunami: true,
        onStart: markPlayed,
      });
    } else if (prefs.fallbackBeep || forceTest) {
      soundCtrl.play(tsunamiSlot, prefs, files, forceTest, undefined, undefined, markPlayed);
    }
  };

  const primaryEntry = files[slotKey];
  if (primaryEntry?.url) {
    soundCtrl.play(
      slotKey,
      prefs,
      files,
      forceTest,
      undefined,
      canScheduleTsunami
        ? () => soundCtrl.scheduleFollowup(250, playTsunamiNow, { isTsunami: true })
        : undefined
    );
  } else {
    if (prefs.fallbackBeep || forceTest) {
      soundCtrl.play(slotKey, prefs, files, forceTest);
    }

    const queuedPrimaryTts =
      prefs.ttsUnset !== false &&
      Boolean(defaultTtsText) &&
      speakText(defaultTtsText!, prefs, forceTest, {
        rate: speechRate,
        supersedeKey: slotKey,
        hasTsunamiFollowup: canScheduleTsunami,
        onComplete: canScheduleTsunami
          ? () => soundCtrl.scheduleFollowup(650, playTsunamiNow, { isTsunami: true })
          : undefined,
      });
    if (!queuedPrimaryTts && canScheduleTsunami) {
      soundCtrl.scheduleFollowup(
        prefs.fallbackBeep || forceTest ? 900 : 250,
        playTsunamiNow,
        { isTsunami: true }
      );
    }
  }
}

    

