import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME_PATH = process.env.CHROME_PATH || (
  process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : '/usr/bin/google-chrome'
);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function connectCdpWebSocket(url) {
  if (typeof globalThis.WebSocket === 'function') {
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(url);
      ws.onopen = () => resolve(ws);
      ws.onerror = (err) => reject(err?.error || new Error('CDP WebSocket connection failed'));
    });
  }
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64')
      }
    });
    req.on('upgrade', (_res, socket, head) => {
      let buf = head || Buffer.alloc(0);
      let msgBuf = [];
      let onMsg = null;
      const emit = (txt) => { if (onMsg) onMsg({ data: txt }); };
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const fin = (buf[0] & 0x80) !== 0;
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 0x1 || opcode === 0x0) {
            msgBuf.push(payload);
            if (fin) {
              emit(Buffer.concat(msgBuf).toString('utf8'));
              msgBuf = [];
            }
          } else if (opcode === 0x8) {
            socket.end();
          } else if (opcode === 0x9) {
            const mask = crypto.randomBytes(4);
            const hdr = Buffer.from([0x8a, 0x80 | payload.length]);
            const masked = Buffer.allocUnsafe(payload.length);
            for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
            socket.write(Buffer.concat([hdr, mask, masked]));
          }
        }
      });
      const sendFrame = (txt) => {
        const p = Buffer.from(txt, 'utf8');
        const mask = crypto.randomBytes(4);
        let hdr;
        if (p.length < 126) {
          hdr = Buffer.from([0x81, 0x80 | p.length]);
        } else if (p.length < 65536) {
          hdr = Buffer.alloc(4);
          hdr[0] = 0x81; hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(p.length, 2);
        } else {
          hdr = Buffer.alloc(10);
          hdr[0] = 0x81; hdr[1] = 0x80 | 127;
          hdr.writeBigUInt64BE(BigInt(p.length), 2);
        }
        const masked = Buffer.allocUnsafe(p.length);
        for (let i = 0; i < p.length; i++) masked[i] = p[i] ^ mask[i & 3];
        socket.write(Buffer.concat([hdr, mask, masked]));
      };
      resolve({
        set onmessage(fn) { onMsg = fn; },
        send: sendFrame,
        close: () => socket.destroy()
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const http404s = [];
const srv = http.createServer((req, res) => {
  const clean = (req.url || '/').split('?')[0];
  const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
  fs.readFile(path.join(__dirname, rel), (e, d) => {
    if (e) {
      http404s.push(rel);
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream' });
    res.end(d);
  });
});

await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
const dbg = 9450 + Math.floor(Math.random() * 200);
const udir = fs.mkdtempSync(path.join(os.tmpdir(), 'bad-verify-'));
const ch = spawn(CHROME_PATH, [
  '--headless=new',
  ...(process.platform === 'win32' ? [] : ['--no-sandbox', '--disable-gpu']),
  `--remote-debugging-port=${dbg}`,
  `--user-data-dir=${udir}`,
  '--window-size=1360,900',
  'about:blank'
], { stdio: 'ignore' });

let wsUrl;
for (let i = 0; i < 40; i++) {
  try {
    const l = await (await fetch(`http://127.0.0.1:${dbg}/json/list`)).json();
    const p = l.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (p) { wsUrl = p.webSocketDebuggerUrl; break; }
  } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

let ws;
for (let attempt = 0; attempt < 8; attempt++) {
  try {
    if (!wsUrl || attempt > 0) {
      const l = await (await fetch(`http://127.0.0.1:${dbg}/json/list`)).json();
      const p = l.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (p) wsUrl = p.webSocketDebuggerUrl;
    }
    if (wsUrl) {
      ws = await connectCdpWebSocket(wsUrl);
      break;
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 250));
}
if (!ws) throw new Error(`Failed to connect CDP WebSocket on port ${dbg}`);
let id = 0;
const pend = new Map();
const errs = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data.toString());
  if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errs.push(m.params.args.map((a) => a.value || a.description).join(' '));
  }
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); }
};
const send = (method, params = {}) => new Promise((r) => {
  const i = ++id;
  pend.set(i, r);
  ws.send(JSON.stringify({ id: i, method, params }));
});

try {
  await send('Page.enable');
  await send('Runtime.enable');

  // Desktop audit
  await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await send('Runtime.evaluate', {
    awaitPromise: true,
    expression: `new Promise((resolve) => {
      const checkReady = () => {
        const imgs = [...document.querySelectorAll('.card-art-img, .fighter-avatar, .hand-card-btn img')];
        if (document.readyState === 'complete' && imgs.every(i => i.complete)) return resolve(true);
        return false;
      };
      if (checkReady()) return;
      window.addEventListener('load', () => setTimeout(() => resolve(true), 250), { once: true });
      setTimeout(() => resolve(true), 6000);
    })`
  });

  // Scroll through vault & duel arena so all 9 images decode cleanly
  for (const frac of [0.3, 0.55, 0.78]) {
    await send('Runtime.evaluate', { expression: `window.scrollTo(0, document.body.scrollHeight * ${frac});` });
    await new Promise((r) => setTimeout(r, 400));
  }
  await send('Runtime.evaluate', { expression: `window.scrollTo(0, 0);` });
  await new Promise((r) => setTimeout(r, 300));

  const desktopStats = await send('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const l3Banner = document.querySelector('.card-column[data-level="3"] .mascot-crest-banner');
      const l3Bg = l3Banner ? getComputedStyle(l3Banner).backgroundImage : 'none';
      const imgs = [...document.querySelectorAll('.card-art-img, .fighter-avatar, .hand-card-btn img')];
      return {
        cards: document.querySelectorAll('.holo-card-scene').length,
        seals: document.querySelectorAll('.bad-holo-seal').length,
        brokenImgs: imgs.filter(i => !i.complete || i.naturalWidth === 0).length,
        l3BannerHasGradient: l3Bg !== 'none',
        memoryNodes: document.querySelectorAll('#memory-track .mem-node').length,
        handCards: document.querySelectorAll('#duel-hand-grid .hand-card-btn').length,
        heroShields: document.querySelectorAll('#hero-security-stack .sec-shield').length,
        oppShields: document.querySelectorAll('#opp-security-stack .sec-shield').length,
        hasLiveEvoBtn: !!document.getElementById('live-digivolve-btn'),
        hasRivalryPill: !!document.getElementById('rivalry-progress-pill'),
        hasNextUnbeatenBtn: !!document.getElementById('next-unbeaten-btn'),
        handBadges: document.querySelectorAll('#duel-hand-grid .hand-kw-pill').length,
        synergy: document.getElementById('duel-synergy-pill')?.textContent || '',
        oppMascot: document.getElementById('battle-opp-mascot')?.textContent || '',
        overflowX: document.documentElement.scrollWidth > window.innerWidth
      };
    })()`
  });

  // Trigger live mid-match Digivolution, Fury toggle, duel round, level swaps, comparator, trophies, and XSS test
  await send('Runtime.evaluate', {
    expression: `(() => {
      document.getElementById('live-digivolve-btn')?.click();
      document.getElementById('fury-toggle-btn')?.click();
      document.getElementById('play-round-btn').click();
      document.querySelector('[data-all-level="1"]').click();
      document.querySelector('[data-all-level="2"]').click();
      document.querySelector('[data-all-level="3"]').click();
      document.getElementById('open-squad-btn')?.click();
      document.getElementById('squad-clear-btn')?.click();
      const matrixCount = document.querySelectorAll('#squad-synergy-box .squad-matrix-item').length;
      const unlockCount = document.querySelectorAll('#squad-bench-wrap .squad-bench-unlock').length;
      document.querySelector('[data-squad-preset="titletown"]')?.click();
      document.getElementById('squad-dialog')?.close();
      document.getElementById('open-compare-btn')?.click();
      document.getElementById('compare-dialog')?.close();
      document.getElementById('open-trophy-btn')?.click();
      document.getElementById('trophy-dialog')?.close();
      const s = document.getElementById('vault-search');
      s.value = '<img src=x onerror=throw(1)>';
      s.dispatchEvent(new Event('input'));
      document.querySelector('#cards-grid button')?.click();
      window.__badSquadCheck = { matrixCount, unlockCount };
    })()`
  });
  await new Promise((r) => setTimeout(r, 400));

  // Verify all L2/L3 images load cleanly
  const imgCheck = await send('Runtime.evaluate', {
    returnByValue: true,
    expression: `({
      brokenL2L3: [...document.querySelectorAll('.card-art-img')].filter(i => !i.complete || i.naturalWidth === 0).length,
      squadMatrix: window.__badSquadCheck?.matrixCount || 0,
      squadUnlocks: window.__badSquadCheck?.unlockCount || 0
    })`
  });

  // Mobile viewport audit (390x844)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await new Promise((r) => setTimeout(r, 400));
  const mobileOverflow = await send('Runtime.evaluate', {
    returnByValue: true,
    expression: `document.documentElement.scrollWidth > window.innerWidth`
  });

  console.log('AUDIT RESULT:', JSON.stringify({
    desktop: desktopStats.result.value,
    postEvoBrokenImgs: imgCheck.result.value.brokenL2L3,
    squadMatrix: imgCheck.result.value.squadMatrix,
    squadUnlocks: imgCheck.result.value.squadUnlocks,
    mobileOverflowX: mobileOverflow.result.value,
    jsErrors: errs,
    http404s
  }));
  if (
    errs.length ||
    http404s.length ||
    desktopStats.result.value.cards !== 9 ||
    desktopStats.result.value.brokenImgs > 0 ||
    imgCheck.result.value.brokenL2L3 > 0 ||
    imgCheck.result.value.squadMatrix !== 4 ||
    imgCheck.result.value.squadUnlocks < 1 ||
    !desktopStats.result.value.l3BannerHasGradient ||
    !desktopStats.result.value.hasRivalryPill ||
    !desktopStats.result.value.hasNextUnbeatenBtn ||
    desktopStats.result.value.memoryNodes !== 11 ||
    desktopStats.result.value.handCards !== 4 ||
    desktopStats.result.value.heroShields !== 4 ||
    desktopStats.result.value.overflowX ||
    mobileOverflow.result.value
  ) {
    process.exitCode = 1;
  }
} finally {
  ws.close();
  ch.kill();
  srv.close();
  setTimeout(() => {
    try { fs.rmSync(udir, { recursive: true, force: true }); } catch {}
    process.exit(process.exitCode || 0);
  }, 400);
}
