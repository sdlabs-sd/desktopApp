// Non-secret app settings, stored as plain JSON in %APPDATA%/call-assistant/settings.json.

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  // Which provider handles each job: 'deepseek' or 'anthropic'.
  liveProvider: 'deepseek', // frequent, cheap, fast: live insights during the call
  askProvider: 'deepseek', // the "Ask" box during the call
  momProvider: 'anthropic', // one high-quality pass at the end: minutes of meeting

  anthropicModel: 'claude-opus-5-5',
  anthropicEffort: 'high', // low | medium | high | xhigh | max
  deepseekModel: 'deepseek-chat',
  deepseekBaseUrl: 'https://api.deepseek.com',

  // Local speech-to-text (Whisper via transformers.js, runs on your CPU).
  // Xenova/whisper-base (~150 MB) is a good balance; whisper-small is more
  // accurate but slower; *.en variants are English-only and a bit better at it.
  whisperModel: 'Xenova/whisper-base',
  whisperLanguage: 'english', // e.g. 'english', 'hindi'; '' = auto-detect
  computeDevice: 'auto', // 'auto' (GPU via DirectML if it works, else CPU) | 'gpu' | 'cpu'

  // Tell apart different people in the call audio (User 1, User 2, ...) using
  // local voice fingerprints (Xenova/wavlm-base-plus-sv, ~380 MB download).
  separateSpeakers: 'on', // 'on' | 'off'
  speakerThreshold: 0.8, // voice similarity (0-1) needed to count as the same person; raise if two people merge, lower if one person splits
  maxOtherSpeakers: 0, // 0 = no limit; set to the number of other people on the call to stop extra "users" appearing

  liveIntervalSec: 45, // how often to refresh live insights

  // Record your mic only while you are unmuted in the call app (Teams, Zoom,
  // Meet, ...), detected from its mute button through Windows UI Automation.
  followCallMute: 'on', // 'on' | 'off'

  // Screen reading: during a call, a screenshot of the main screen is sent to
  // Claude (vision) whenever it changes, so insights and the MOM know what was shown.
  screenReading: 'on', // 'on' | 'off'
  screenIntervalSec: 20, // how often to check the screen for changes
  screenModel: 'claude-haiku-5-5', // fast and cheap; reading slides and text does not need a bigger model
  silenceThreshold: 0.008, // RMS below this counts as silence (raise if noise is transcribed)

  saveDir: '', // '' = Documents/CallAssistant
};

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function getSettings() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch {
    // first run
  }
  const merged = { ...DEFAULTS, ...saved };
  if (!merged.saveDir) merged.saveDir = path.join(app.getPath('documents'), 'CallAssistant');
  return merged;
}

function saveSettings(partial) {
  const next = { ...getSettings(), ...partial };
  for (const key of Object.keys(next)) {
    if (!(key in DEFAULTS)) delete next[key];
  }
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  return next;
}

module.exports = { getSettings, saveSettings, DEFAULTS };
