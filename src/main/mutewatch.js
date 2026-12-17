// Runs mute-watch.ps1 in a hidden PowerShell process while a call is being
// recorded, and reports the call app's mute state: { state, app } where state
// is 'muted' | 'unmuted' | 'unknown' (no call app mic button found).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

let child = null;

function startMuteWatch(onState) {
  stopMuteWatch();
  // Pass the script inline (-EncodedCommand) so it works without a file path
  // on disk, e.g. once the app is packaged into an asar archive.
  const script = fs.readFileSync(path.join(__dirname, 'mute-watch.ps1'), 'utf8');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      try {
        const msg = JSON.parse(line);
        if (['muted', 'unmuted', 'unknown'].includes(msg.state)) onState({ state: msg.state, app: msg.app || '' });
      } catch {
        // not a state line
      }
    }
  });
  const me = child;
  child.on('exit', () => {
    if (child === me) {
      child = null;
      onState({ state: 'unknown', app: '' });
    }
  });
  child.on('error', () => {});
}

function stopMuteWatch() {
  if (child) {
    const c = child;
    child = null;
    c.kill();
  }
}

module.exports = { startMuteWatch, stopMuteWatch };
