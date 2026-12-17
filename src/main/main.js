const path = require('path');
const fs = require('fs');

// Load .env from the project root (dev convenience). Keys saved from the
// Settings screen take precedence; see keys.js.
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });

const {
  app,
  BrowserWindow,
  ipcMain,
  session,
  desktopCapturer,
  utilityProcess,
  shell,
  screen,
} = require('electron');
const { keyStatus, setKey } = require('./keys');
const { getSettings, saveSettings } = require('./settings');
const llm = require('./llm');
const { startMuteWatch, stopMuteWatch } = require('./mutewatch');
const { startSystemAudio, stopSystemAudio } = require('./systemaudio');

let win = null;

// ---------------- Speech-to-text utility process ----------------

let stt = null;
let sttStatus = { status: 'idle' };
let nextId = 1;
const pending = new Map();

function startTranscriber() {
  if (stt) stt.kill();
  const s = getSettings();
  stt = utilityProcess.fork(path.join(__dirname, 'transcriber.mjs'), [], {
    serviceName: 'call-assistant-stt',
    env: {
      ...process.env,
      CALL_ASSISTANT_MODEL_DIR: path.join(app.getPath('userData'), 'models'),
      CALL_ASSISTANT_WHISPER_MODEL: s.whisperModel,
      CALL_ASSISTANT_WHISPER_LANGUAGE: s.whisperLanguage,
      CALL_ASSISTANT_DEVICE: s.computeDevice,
    },
  });
  stt.on('message', (msg) => {
    if (msg.type === 'status') {
      // Transient messages are shown as toasts and don't replace the model status.
      if (!['speaker-error', 'speaker-ready', 'notice'].includes(msg.status)) sttStatus = msg;
      win?.webContents.send('stt:status', msg);
    } else if (msg.type === 'result') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error)) : p.resolve({ text: msg.text, embedding: msg.embedding || null });
    }
  });
  stt.on('exit', (code) => {
    for (const p of pending.values()) p.reject(new Error(`Transcriber exited (${code})`));
    pending.clear();
  });
  stt.postMessage({ type: 'warmup', speakers: s.separateSpeakers !== 'off' });
}

// Resolves to { text, embedding } (embedding is null unless requested).
function transcribe(samples, { withEmbedding = false } = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    stt.postMessage({ type: 'transcribe', id, samples, withEmbedding });
  });
}

// ---------------- Window ----------------

function createWindow() {
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1400, sw),
    height: Math.min(900, sh),
    minWidth: 980,
    minHeight: 640,
    title: 'Call Assistant',
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  // Keep this window out of every screen capture: screen sharing in the call
  // (Teams, Zoom, Meet), screen recorders and screenshots, and our own screen
  // reading, which then sees what is behind it. Windows 10 2004+ shows the
  // windows underneath instead; older Windows shows a black box.
  win.setContentProtection(true);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Open external links in the browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  // `set CALL_ASSISTANT_DEBUG=1` to see UI console output in the terminal.
  if (process.env.CALL_ASSISTANT_DEBUG) {
    win.webContents.on('console-message', (e) => console.log(`[ui:${e.level}] ${e.message}`));
    win.webContents.on('render-process-gone', (_e, d) => console.log('[ui] renderer gone:', d.reason));
    win.webContents.on('did-finish-load', () => console.log('[ui] loaded'));
  }
}

app.whenReady().then(() => {
  // Allow mic access for our own window only.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === 'media' || permission === 'display-capture');
  });

  // System-audio capture: when the renderer calls getDisplayMedia, hand it the
  // primary screen plus Windows "loopback" audio (everything your speakers
  // play, i.e. the other people on the call). The video track is discarded.
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        callback({ video: sources[0], audio: 'loopback' });
      } catch (err) {
        console.error('Display media request failed:', err);
        callback({});
      }
    },
    { useSystemPicker: false },
  );

  startTranscriber();
  createWindow();
});

app.on('window-all-closed', () => {
  stt?.kill();
  stopMuteWatch();
  stopSystemAudio();
  app.quit();
});

// ---------------- IPC ----------------

ipcMain.handle('keys:status', () => keyStatus());
ipcMain.handle('keys:set', (_e, provider, value) => {
  setKey(provider, value);
  return keyStatus();
});

ipcMain.handle('settings:get', () => getSettings());
ipcMain.handle('settings:save', (_e, partial) => {
  const before = getSettings();
  const after = saveSettings(partial);
  if (
    before.whisperModel !== after.whisperModel ||
    before.whisperLanguage !== after.whisperLanguage ||
    before.computeDevice !== after.computeDevice ||
    (before.separateSpeakers === 'off' && after.separateSpeakers !== 'off')
  ) {
    startTranscriber();
  }
  return after;
});

ipcMain.handle('stt:status', () => sttStatus);
ipcMain.handle('stt:transcribe', (_e, samples, opts) => transcribe(samples, { withEmbedding: !!opts?.withEmbedding }));

ipcMain.handle('ai:live', (_e, args) => llm.liveInsights(args));
ipcMain.handle('ai:ask', (_e, args) => llm.ask(args));
ipcMain.handle('ai:mom', (e, args) =>
  llm.minutesOfMeeting(args, (delta) => {
    if (!e.sender.isDestroyed()) e.sender.send('ai:mom-delta', delta);
  }),
);

// ---------------- Screen reading ----------------

// Tiny downscaled bitmap used to skip screenshots that have not visibly changed.
let lastScreenSig = null;
const screenSignature = (img) => img.resize({ width: 64, height: 36 }).toBitmap();
function signatureDiff(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  let d = 0;
  for (let i = 0; i < a.length; i += 4) {
    d += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  }
  return d / ((a.length / 4) * 3 * 255); // 0 = identical, 1 = completely different
}

ipcMain.handle('screen:read', async (_e, opts) => {
  if (opts?.force) lastScreenSig = null;
  const display = screen.getPrimaryDisplay();
  const w = display.size.width * display.scaleFactor;
  const h = display.size.height * display.scaleFactor;
  const k = Math.min(1, 1568 / Math.max(w, h)); // larger images are downscaled by the API anyway
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(w * k), height: Math.round(h * k) },
  });
  const src = sources.find((s) => s.display_id === String(display.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('Could not capture the screen.');
  const sig = screenSignature(src.thumbnail);
  if (signatureDiff(sig, lastScreenSig) < 0.02) return { unchanged: true };
  const notes = await llm.readScreen(src.thumbnail.toJPEG(75).toString('base64'));
  lastScreenSig = sig; // only after success, so a failed read is retried next time
  return { notes };
});

// ---------------- Call mute sync ----------------

// While a call is recorded, follow the call app's mute button so your voice is
// recorded only while you are unmuted in the call.
ipcMain.handle('mute:watch', (e, on) => {
  if (!on) return stopMuteWatch();
  startMuteWatch((s) => {
    if (!e.sender.isDestroyed()) e.sender.send('mute:state', s);
  });
});

// ---------------- Call audio (all playback devices) ----------------

// Records what every speaker / headset plays, so the other people on the call
// are heard whichever device the call app uses. Resolves once audio flows.
ipcMain.handle('sysaudio:start', (e) => {
  const send = (channel, data) => {
    if (!e.sender.isDestroyed()) e.sender.send(channel, data);
  };
  return startSystemAudio({
    onPcm: (pcm) => send('sysaudio:pcm', pcm),
    onDevices: (names) => send('sysaudio:devices', names),
    onError: (msg) => {
      console.warn('[system audio]', msg);
      send('sysaudio:error', msg);
    },
  });
});
ipcMain.handle('sysaudio:stop', () => stopSystemAudio());

// Saves a call's files into <saveDir>/<YYYY-MM-DD_HHMM>_<title>/
ipcMain.handle('session:save', (_e, { folderName, files }) => {
  const safeName = String(folderName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120);
  const dir = path.join(getSettings().saveDir, safeName);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    if (!/^[\w.-]+$/.test(name)) continue;
    fs.writeFileSync(path.join(dir, name), content, 'utf8');
  }
  return dir;
});

ipcMain.handle('session:open', (_e, dir) => {
  const root = path.resolve(getSettings().saveDir);
  const target = path.resolve(dir || root);
  if (target.startsWith(root)) {
    fs.mkdirSync(target, { recursive: true });
    shell.openPath(target);
  }
});
