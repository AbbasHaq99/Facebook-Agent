// Keeper for the chair scanner. Start with:  node run.js
// - starts scan.js, and restarts it if it ever stops
// - restarts it when scan.js is replaced with a new version (after checking the new file is valid)
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const script = path.join(__dirname, 'scan.js');
const log = (...a) => console.log(new Date().toLocaleTimeString(), '[keeper]', ...a);
let child = null;
let startedAt = 0;
let quickFails = 0;
let stopping = false;

function start() {
  startedAt = Date.now();
  child = spawn(process.execPath, [script, ...process.argv.slice(2)], {
    stdio: 'inherit', cwd: __dirname, env: { ...process.env, CHAIR_KEEPER: '1' },
  });
  child.on('exit', (code) => {
    child = null;
    if (stopping) return;
    quickFails = Date.now() - startedAt < 20000 ? quickFails + 1 : 0;
    const wait = Math.min(120, 3 * (quickFails + 1));
    log(`scanner stopped (code ${code}). Starting it again in ${wait}s.`);
    setTimeout(start, wait * 1000);
  });
}

fs.watchFile(script, { interval: 3000 }, (cur, prev) => {
  if (cur.mtimeMs === prev.mtimeMs || cur.size === 0) return;
  if (spawnSync(process.execPath, ['--check', script]).status !== 0) {
    return log('scan.js changed but the new file has an error. Keeping the current one running.');
  }
  log('scan.js was updated. Restarting the scanner.');
  quickFails = 0;
  if (child) child.kill(); else start();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { stopping = true; if (child) child.kill(sig); process.exit(0); });
}
log('Keeping the chair scanner running. Press Control+C to stop.');
start();
