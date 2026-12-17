// The only bridge between the UI and the main process. The UI gets these
// functions and nothing else (no Node, no file system, no API keys).

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  keys: {
    status: () => ipcRenderer.invoke('keys:status'),
    set: (provider, value) => ipcRenderer.invoke('keys:set', provider, value),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (partial) => ipcRenderer.invoke('settings:save', partial),
  },
  stt: {
    status: () => ipcRenderer.invoke('stt:status'),
    transcribe: (samples, opts) => ipcRenderer.invoke('stt:transcribe', samples, opts),
    onStatus: (cb) => ipcRenderer.on('stt:status', (_e, s) => cb(s)),
  },
  ai: {
    live: (args) => ipcRenderer.invoke('ai:live', args),
    ask: (args) => ipcRenderer.invoke('ai:ask', args),
    mom: (args) => ipcRenderer.invoke('ai:mom', args),
    onMomDelta: (cb) => {
      const listener = (_e, d) => cb(d);
      ipcRenderer.on('ai:mom-delta', listener);
      return () => ipcRenderer.removeListener('ai:mom-delta', listener);
    },
  },
  screen: {
    read: (opts) => ipcRenderer.invoke('screen:read', opts),
  },
  mute: {
    watch: (on) => ipcRenderer.invoke('mute:watch', on),
    onState: (cb) => ipcRenderer.on('mute:state', (_e, s) => cb(s)),
  },
  sysAudio: {
    start: () => ipcRenderer.invoke('sysaudio:start'),
    stop: () => ipcRenderer.invoke('sysaudio:stop'),
    onPcm: (cb) => {
      const listener = (_e, pcm) => cb(pcm);
      ipcRenderer.on('sysaudio:pcm', listener);
      return () => ipcRenderer.removeListener('sysaudio:pcm', listener);
    },
    onDevices: (cb) => ipcRenderer.on('sysaudio:devices', (_e, names) => cb(names)),
    onError: (cb) => ipcRenderer.on('sysaudio:error', (_e, msg) => cb(msg)),
  },
  session: {
    save: (folderName, files) => ipcRenderer.invoke('session:save', { folderName, files }),
    open: (dir) => ipcRenderer.invoke('session:open', dir),
  },
});
