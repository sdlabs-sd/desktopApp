// Launches Electron with a clean environment. VS Code's integrated terminal
// sets ELECTRON_RUN_AS_NODE=1, which would make Electron behave like plain Node.
const { spawn } = require('child_process');
const electron = require('electron'); // path to electron.exe when run from Node

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (process.argv.includes('--debug')) env.CALL_ASSISTANT_DEBUG = '1';

const child = spawn(electron, ['.'], { stdio: 'inherit', env });
child.on('exit', (code) => process.exit(code ?? 0));
