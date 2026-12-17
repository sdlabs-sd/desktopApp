// API key storage.
//
// Resolution order (first non-empty wins):
//   1. Keys saved from the in-app Settings screen. These are encrypted with
//      Electron safeStorage (Windows DPAPI: tied to your Windows user account)
//      and written to %APPDATA%/call-assistant/secure-keys.json.
//   2. Environment variables, including a `.env` file in the project root
//      (ANTHROPIC_API_KEY, DEEPSEEK_API_KEY).
//
// Keys only ever live in the main process. The renderer (UI) can ask whether
// a key is set, but can never read one back.

const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const KEY_NAMES = {
  anthropic: 'ANTHROPIC_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};

function storePath() {
  return path.join(app.getPath('userData'), 'secure-keys.json');
}

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(storePath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(store, null, 2), { mode: 0o600 });
}

function getKey(provider) {
  const envName = KEY_NAMES[provider];
  if (!envName) throw new Error(`Unknown provider: ${provider}`);

  const stored = readStore()[provider];
  if (stored && safeStorage.isEncryptionAvailable()) {
    try {
      const value = safeStorage.decryptString(Buffer.from(stored, 'base64'));
      if (value) return value;
    } catch (err) {
      console.error(`Could not decrypt stored ${provider} key:`, err.message);
    }
  }
  return (process.env[envName] || '').trim();
}

function setKey(provider, value) {
  if (!KEY_NAMES[provider]) throw new Error(`Unknown provider: ${provider}`);
  const store = readStore();
  const trimmed = (value || '').trim();
  if (!trimmed) {
    delete store[provider];
  } else {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('OS encryption is unavailable; put the key in .env instead.');
    }
    store[provider] = safeStorage.encryptString(trimmed).toString('base64');
  }
  writeStore(store);
}

function keyStatus() {
  const store = readStore();
  const status = {};
  for (const [provider, envName] of Object.entries(KEY_NAMES)) {
    status[provider] = {
      set: Boolean(getKey(provider)),
      source: store[provider] ? 'settings (encrypted)' : process.env[envName] ? '.env / environment' : 'not set',
    };
  }
  return status;
}

module.exports = { getKey, setKey, keyStatus };
