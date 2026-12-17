// Records call audio from every playback device (speakers, wired / USB /
// Bluetooth headsets) by running system-audio.ps1 in a hidden PowerShell
// process. It streams 16 kHz mono float32 PCM, which is forwarded to onPcm.
// See system-audio.ps1 for why Chromium's own loopback isn't enough.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let child = null;

// Resolves once audio is flowing; rejects if the helper can't start.
function startSystemAudio({ onPcm, onDevices, onError }) {
  stopSystemAudio();
  // Copy the script out to a temp file: it is too long for -EncodedCommand,
  // and -File can't read from inside an asar archive once the app is packaged.
  const script = fs.readFileSync(path.join(__dirname, 'system-audio.ps1'), 'utf8');
  const file = path.join(os.tmpdir(), 'call-assistant-system-audio.ps1');
  fs.writeFileSync(file, script, 'utf8');

  const me = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
    // stdin stays open: the helper exits on its own when it closes (app gone).
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  child = me;

  return new Promise((resolve, reject) => {
    let started = false;
    let rest = Buffer.alloc(0);
    let lastError = '';
    const fail = (msg) => {
      if (started) return;
      started = true;
      clearTimeout(timer);
      if (child === me) stopSystemAudio();
      reject(new Error(msg));
    };
    // Compiling the helper takes 1-3 s; allow more on a busy PC.
    const timer = setTimeout(() => fail('System audio helper did not start in time.'), 20000);

    me.stdout.on('data', (chunk) => {
      if (!started) {
        started = true;
        clearTimeout(timer);
        resolve();
      }
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const n = Math.floor(buf.length / 4);
      rest = Buffer.from(buf.subarray(n * 4));
      if (!n || child !== me) return;
      const pcm = new Float32Array(n); // fresh, aligned copy
      Buffer.from(pcm.buffer).set(buf.subarray(0, n * 4));
      onPcm(pcm);
    });

    let errBuf = '';
    me.stderr.setEncoding('utf8');
    me.stderr.on('data', (chunk) => {
      errBuf += chunk;
      let i;
      while ((i = errBuf.indexOf('\n')) >= 0) {
        const line = errBuf.slice(0, i).trim();
        errBuf = errBuf.slice(i + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (Array.isArray(msg.devices)) onDevices?.(msg.devices);
          else if (msg.error) onError?.(String(msg.error));
        } catch {
          lastError = line; // PowerShell error text
        }
      }
    });

    me.on('error', (err) => fail(`Could not run PowerShell: ${err.message}`));
    me.on('exit', (code) => {
      fail(`System audio helper exited (code ${code}). ${lastError}`.trim());
      if (child === me) {
        child = null;
        onError?.('Call audio recording stopped unexpectedly.');
      }
    });
  });
}

function stopSystemAudio() {
  if (child) {
    const c = child;
    child = null;
    c.kill();
  }
}

module.exports = { startSystemAudio, stopSystemAudio };
