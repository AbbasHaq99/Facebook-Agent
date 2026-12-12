// Keeper for the chair scanner. Start with:  node run.js
// - starts scan.js, and restarts it if it ever stops
// - restarts it when scan.js is replaced with a new version (after checking the new file is valid)
// - every minute, pulls the newest version from GitHub (if this folder is a git clone),
//   so anything merged into the main branch goes live on this computer by itself
// On a Mac, run  ./setup-mac.sh  once to keep this running in the background and after restarts.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const script = path.join(__dirname, 'scan.js');
const BRANCH = process.env.CHAIR_BRANCH || 'main';
const UPDATE_SECONDS = Number(process.env.CHAIR_UPDATE_SECONDS || 60);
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
  if (stopping) return;
  if (cur.mtimeMs === prev.mtimeMs || cur.size === 0) return;
  if (spawnSync(process.execPath, ['--check', script]).status !== 0) {
    return log('scan.js changed but the new file has an error. Keeping the current one running.');
  }
  log('scan.js was updated. Restarting the scanner.');
  quickFails = 0;
  if (child) child.kill(); else start();
});

// ---------------------------------------------------------------- UPDATES FROM GITHUB
const git = (...args) => spawnSync('git', args, { cwd: __dirname, encoding: 'utf8', timeout: 60000 });
let lastUpdateProblem = '';
function problem(msg) { if (msg !== lastUpdateProblem) log(msg); lastUpdateProblem = msg; }

function checkForUpdate() {
  const fetch = git('fetch', '--quiet', 'origin', BRANCH);
  if (fetch.status !== 0) return problem(`Could not check GitHub for updates: ${(fetch.stderr || fetch.error || '').toString().trim()}`);
  const here = git('rev-parse', 'HEAD').stdout.trim();
  const there = git('rev-parse', `origin/${BRANCH}`).stdout.trim();
  if (!there || here === there) return;
  const changed = git('diff', '--name-only', here, there).stdout.split('\n').filter(Boolean);
  const merge = git('merge', '--ff-only', `origin/${BRANCH}`);
  if (merge.status !== 0) {
    return problem('A new version is on GitHub, but files in this folder were changed by hand, so I can\'t update. ' +
      'Run  git status  here to see them, and  git checkout -- .  to drop those changes.');
  }
  lastUpdateProblem = '';
  log(`Updated to the newest version from GitHub (${there.slice(0, 7)}): ${changed.join(', ')}`);
  if (changed.some((f) => /^package(-lock)?\.json$/.test(f))) {
    log('Installing new packages...');
    const npm = path.join(path.dirname(process.execPath), 'npm');
    spawnSync(fs.existsSync(npm) ? npm : 'npm', ['install', '--no-audit', '--no-fund'], { cwd: __dirname, stdio: 'inherit' });
  }
  if (changed.includes('run.js')) {
    // The keeper itself changed: stop, and let the background service (setup-mac.sh) start the new one.
    log('The keeper was updated. Restarting.');
    stopping = true;
    if (child) child.kill();
    setTimeout(() => process.exit(0), 3000);
  }
  // A changed scan.js is picked up by the file watcher above.
}

if (fs.existsSync(path.join(__dirname, '.git')) && UPDATE_SECONDS > 0) {
  log(`Checking GitHub for updates every ${UPDATE_SECONDS}s (branch ${BRANCH}).`);
  setInterval(checkForUpdate, UPDATE_SECONDS * 1000);
  checkForUpdate();
} else {
  log('This folder is not a git clone, so it will not update itself. See setup-mac.sh.');
}
// ------------------------------------------------------------------------

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { stopping = true; if (child) child.kill(sig); process.exit(0); });
}
log('Keeping the chair scanner running. Press Control+C to stop.');
start();
