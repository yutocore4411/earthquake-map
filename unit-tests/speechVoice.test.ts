import "./setup-dom.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  cancelSpeechQueue,
  getSpeechQueueDebugState,
  pickNaturalJapaneseVoice,
  speakText,
} from "../src/utils/soundManager.ts";
import type { SoundPrefs } from "../src/types/quake.ts";

const prefs: SoundPrefs = { enabled: true, volume: 0.8, fallbackBeep: false, ttsUnset: true };

test("自然な日本語音声を優先し、機械的な音声や他言語を選ばない", () => {
  const voices = [
    { name: "Microsoft Haruka - Japanese (Japan)", lang: "ja-JP", localService: true },
    { name: "Microsoft Nanami Online (Natural) - Japanese (Japan)", lang: "ja-JP", localService: false },
    { name: "Google US English", lang: "en-US", localService: false },
    { name: "Kyoko (Compact)", lang: "ja-JP", localService: true },
  ];
  assert.equal(pickNaturalJapaneseVoice(voices)?.name, voices[1].name);
  assert.equal(
    pickNaturalJapaneseVoice([
      { name: "Microsoft Haruka - Japanese (Japan)", lang: "ja-JP", localService: true },
      { name: "Google 日本語", lang: "ja-JP", localService: false },
    ])?.name,
    "Google 日本語"
  );
  assert.equal(pickNaturalJapaneseVoice([{ name: "Samantha", lang: "en-US" }]), null);
  assert.equal(pickNaturalJapaneseVoice([]), null);
});

test("続報では未読の古い報を最新報に置き換え、再生中と津波は残す", (t) => {
  const g = globalThis as any;
  const origSynth = g.window.speechSynthesis;
  const origUtter = g.SpeechSynthesisUtterance;
  class MockUtterance {
    text: string; lang = ""; volume = 1; rate = 1; pitch = 1; voice: unknown = null;
    onend: (() => void) | null = null; onerror: (() => void) | null = null; onstart: (() => void) | null = null;
    constructor(text = "") { this.text = text; }
  }
  const spoken: MockUtterance[] = [];
  const natural = { name: "Microsoft Nanami Online (Natural) - Japanese (Japan)", lang: "ja-JP", localService: false };
  const mockSynth = {
    paused: false, speaking: false, pending: false,
    resume: () => {}, cancel: () => {},
    getVoices: () => [
      { name: "Microsoft Haruka - Japanese (Japan)", lang: "ja-JP", localService: true },
      natural,
    ],
    speak: (u: MockUtterance) => { spoken.push(u); },
  };
  g.window.speechSynthesis = mockSynth; g.speechSynthesis = mockSynth;
  g.SpeechSynthesisUtterance = MockUtterance; g.window.SpeechSynthesisUtterance = MockUtterance;
  t.after(() => {
    cancelSpeechQueue({ clearTsunami: true });
    g.window.speechSynthesis = origSynth; g.speechSynthesis = origSynth;
    g.SpeechSynthesisUtterance = origUtter;
    if (origUtter === undefined) { delete g.SpeechSynthesisUtterance; delete g.window.SpeechSynthesisUtterance; }
  });
  cancelSpeechQueue({ clearTsunami: true });

  speakText("最大震度5弱の地震が発表されました", prefs, false, { supersedeKey: "scalePrompt" });
  assert.equal((spoken[0].voice as typeof natural).name, natural.name, "自然な音声が割り当てられる");
  speakText("大津波警報が発表されました", prefs, false, { isTsunami: true });
  speakText("最大震度5強の地震が発表されました", prefs, false, { supersedeKey: "scalePrompt" });
  speakText("最大震度6弱の地震が発表されました", prefs, false, { supersedeKey: "scalePrompt" });
  assert.deepEqual(getSpeechQueueDebugState().queuedTexts, [
    "大津波警報が発表されました",
    "最大震度6弱の地震が発表されました",
  ]);
});
