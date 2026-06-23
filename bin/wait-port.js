#!/usr/bin/env node
'use strict';

const net   = require('net');
const http  = require('http');
const https = require('https');
const fs    = require('fs');

const VERSION = '1.0.0';

// ─── ANSI ─────────────────────────────────────────────────────────────────────
const isTTY  = process.stdout.isTTY;
const c      = (code, t) => isTTY ? `\x1b[${code}m${t}\x1b[0m` : t;
const bold   = t => c('1',  t);
const dim    = t => c('2',  t);
const red    = t => c('31', t);
const green  = t => c('32', t);
const yellow = t => c('33', t);
const cyan   = t => c('36', t);

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─── Resource parsing ─────────────────────────────────────────────────────────
// Supported targets:
//   3000                  → tcp localhost:3000
//   localhost:5432        → tcp
//   tcp:host:port         → tcp
//   http://...            → http GET, expect status < 400
//   https://...           → https
//   file:./path           → file existence
function parseTarget(raw) {
  if (/^https?:\/\//.test(raw)) {
    return { type: 'http', label: raw, url: raw };
  }
  if (raw.startsWith('file:')) {
    return { type: 'file', label: raw, path: raw.slice(5) };
  }
  let s = raw;
  if (s.startsWith('tcp:')) s = s.slice(4);
  s = s.replace(/^\/\//, '');
  if (/^\d+$/.test(s)) {
    return { type: 'tcp', label: `localhost:${s}`, host: 'localhost', port: parseInt(s, 10) };
  }
  const m = s.match(/^(.+):(\d+)$/);
  if (m) {
    return { type: 'tcp', label: `${m[1]}:${m[2]}`, host: m[1], port: parseInt(m[2], 10) };
  }
  return null;
}

// ─── Probes (resolve true if "available") ─────────────────────────────────────
function probeTCP(host, port, timeoutMs) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = ok => { if (done) return; done = true; socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('error',   () => finish(false));
    socket.on('timeout', () => finish(false));
  });
}

function probeHTTP(url, timeoutMs) {
  return new Promise(resolve => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { timeout: timeoutMs }, res => {
      res.resume();
      resolve(res.statusCode < 400);
    });
    req.on('error',   () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function probeFile(path) {
  return Promise.resolve(fs.existsSync(path));
}

function probe(target, timeoutMs) {
  if (target.type === 'tcp')  return probeTCP(target.host, target.port, timeoutMs);
  if (target.type === 'http') return probeHTTP(target.url, timeoutMs);
  if (target.type === 'file') return probeFile(target.path);
  return Promise.resolve(false);
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const args        = process.argv.slice(2);
const VALUE_FLAGS  = new Set(['-t', '--timeout', '-i', '--interval', '--probe-timeout']);

function getFlag(...names) {
  for (const f of names) { const i = args.indexOf(f); if (i !== -1) return args[i + 1]; }
  return null;
}
function hasFlag(...names) { return names.some(f => args.includes(f)); }

const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) { if (VALUE_FLAGS.has(args[i])) i++; }
  else positional.push(args[i]);
}

if (hasFlag('--version', '-v')) {
  console.log(`wait-port v${VERSION}`); process.exit(0);
}

if (hasFlag('--help', '-h') || !positional.length) {
  console.log(`
${bold('wait-port')} — Wait until a port / URL / file is available, zero deps

${bold('USAGE')}
  wait-port <target...> [options]

${bold('TARGETS')}
  3000                 TCP localhost:3000
  localhost:5432       TCP host:port
  db:5432              TCP host:port
  http://host/health   HTTP — ready when status < 400
  https://host         HTTPS
  file:./build/done    File existence

${bold('OPTIONS')}
  -t, --timeout <ms>   Give up after this long (default: 30000, 0 = forever)
  -i, --interval <ms>  Poll interval (default: 500)
  --probe-timeout <ms> Per-attempt connection timeout (default: 2000)
  -r, --reverse        Wait until the target is GONE instead of available
  -q, --quiet          No progress output, just exit code
  --version            Show version

${bold('EXAMPLES')}
  wait-port 5432                          # Wait for Postgres
  wait-port localhost:3000 -t 60000       # Wait up to 60s
  wait-port http://localhost:8080/health  # Wait for a healthy endpoint
  wait-port 3000 5432 6379                # Wait for all three
  wait-port 3000 --reverse                # Wait until port 3000 is freed
  wait-port db:5432 && npm test           # Gate a command on readiness
`);
  process.exit(positional.length ? 0 : 1);
}

const targets = positional.map(parseTarget);
const badIdx = targets.findIndex(t => t === null);
if (badIdx !== -1) {
  console.error(red(`\nInvalid target: "${positional[badIdx]}"\n`)); process.exit(2);
}

const timeout      = parseInt(getFlag('-t', '--timeout') ?? '30000', 10);
const interval     = parseInt(getFlag('-i', '--interval') || '500', 10);
const probeTimeout = parseInt(getFlag('--probe-timeout') || '2000', 10);
const reverse      = hasFlag('-r', '--reverse');
const quiet        = hasFlag('-q', '--quiet');

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

(async () => {
  const start = Date.now();
  const verb  = reverse ? 'free' : 'ready';
  if (!quiet) {
    process.stdout.write(`\n${bold('wait-port')}  waiting for ${cyan(targets.map(t => t.label).join(', '))} to be ${verb}...\n`);
  }

  // Track which targets are satisfied
  const satisfied = new Array(targets.length).fill(false);
  let spin = 0;

  while (true) {
    // Probe all unsatisfied targets in parallel
    await Promise.all(targets.map(async (t, idx) => {
      if (satisfied[idx]) return;
      const up = await probe(t, probeTimeout);
      const ok = reverse ? !up : up;
      if (ok) satisfied[idx] = true;
    }));

    const doneCount = satisfied.filter(Boolean).length;

    if (doneCount === targets.length) {
      if (!quiet) {
        if (isTTY) process.stdout.write('\r' + ' '.repeat(70) + '\r');
        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        console.log(`  ${green('✓')} ${targets.length === 1 ? targets[0].label : `all ${targets.length} targets`} ${verb}  ${dim(`(${elapsed}s)`)}\n`);
      }
      process.exit(0);
    }

    // Timeout check
    if (timeout > 0 && Date.now() - start >= timeout) {
      if (!quiet) {
        if (isTTY) process.stdout.write('\r' + ' '.repeat(70) + '\r');
        const pending = targets.filter((_, i) => !satisfied[i]).map(t => t.label);
        console.log(`  ${red('✗')} Timed out after ${(timeout / 1000).toFixed(0)}s — still not ${verb}: ${red(pending.join(', '))}\n`);
      }
      process.exit(1);
    }

    if (!quiet && isTTY) {
      const elapsed = ((Date.now() - start) / 1000).toFixed(0);
      process.stdout.write(`\r  ${cyan(SPINNER[spin++ % SPINNER.length])} ${dim(`${doneCount}/${targets.length} ${verb}  ·  ${elapsed}s elapsed`)}   `);
    }

    await sleep(interval);
  }
})();
