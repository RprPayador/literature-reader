import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildDemoPdf } from '../scripts/generate-demo-pdf.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'plugin-dist/dist/viewer.html'), 'utf-8');
const pdfBytes = buildDemoPdf();
const screenshotOut = process.argv[2] || '';

// Inject a pre-script ONLY in the smoke-test copy to simulate Electron / Chromium < 145 where
// ES2026 Map.prototype.getOrInsertComputed & Uint8Array.fromBase64/toBase64 are absent.
const simulatedLegacyHtml = html.replace(
  '<head>',
  `<head><script>
    try { delete Map.prototype.getOrInsertComputed; } catch {}
    try { delete WeakMap.prototype.getOrInsertComputed; } catch {}
    try { delete Uint8Array.prototype.toBase64; } catch {}
    try { delete Uint8Array.fromBase64; } catch {}
    try { delete Uint8Array.prototype.toHex; } catch {}
    window.__preHasGetOrInsert = typeof Map.prototype.getOrInsertComputed;
  </script>`,
);

const hostHtml = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Mock Antigravity Host</title></head>
<body style="margin:0;height:100vh;width:100vw;overflow:hidden">
<iframe id="app" src="/viewer.html" sandbox="allow-scripts" style="width:100%;height:100%;border:0"></iframe>
<script>
const pdfB64 = ${JSON.stringify(pdfBytes.toString('base64'))};
window.__events = [];
window.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (!msg || msg.jsonrpc !== '2.0') return;
  const frame = document.getElementById('app').contentWindow;
  if (msg.method === 'ui/initialize') {
    window.__events.push('ui/initialize');
    frame.postMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'MockAntigravity', version: '2.34.0' },
        hostCapabilities: {
          openLinks: {},
          serverTools: {},
          serverResources: {},
          updateModelContext: { text: {}, resourceLink: {} },
          message: { text: {} }
        },
        hostContext: { theme: 'light', platform: 'web', displayMode: 'inline' }
      }
    }, '*');
  } else if (msg.method === 'ui/notifications/initialized') {
    window.__events.push('initialized');
    frame.postMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        content: [],
        structuredContent: {
          mode: 'file',
          file: { name: 'demo-guide.pdf', resourceUri: 'antigravity-file://mock/demo-guide.pdf' }
        }
      }
    }, '*');
  } else if (msg.method === 'resources/read') {
    window.__events.push('resources/read:' + msg.params.uri);
    frame.postMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: [{ uri: msg.params.uri, mimeType: 'application/pdf', blob: pdfB64 }]
      }
    }, '*');
  } else if (msg.method === 'tools/call') {
    window.__events.push('tools/call:' + msg.params.name);
    if (msg.params.name === 'app_register_opaque_doc') {
      frame.postMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [],
          structuredContent: {
            doc: {
              docId: msg.params.arguments.docId,
              name: msg.params.arguments.name,
              size: msg.params.arguments.size,
              lastOpenedAt: new Date().toISOString(),
              lastPage: 1,
              annotationCount: 1
            },
            annotations: [{
              id: 'ann_demo_1',
              docId: msg.params.arguments.docId,
              page: 1,
              style: 'highlight',
              color: 'yellow',
              rects: [{ x: 0.095, y: 0.125, w: 0.65, h: 0.025 }],
              quote: 'Select any sentence here to highlight, comment, or insert directly into Chat.',
              comment: '示例高亮批注：点击右侧卡片或选中文本可一键插入对话框！',
              replies: [],
              author: 'user',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }],
            recentDocs: []
          }
        }
      }, '*');
    } else if (msg.params.name === 'app_get_pdfjs_asset') {
      fetch('/asset?kind=' + encodeURIComponent(msg.params.arguments.kind) + '&filename=' + encodeURIComponent(msg.params.arguments.filename))
        .then((r) => r.text())
        .then((b64) => frame.postMessage({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { base64: b64 } } }, '*'));
    } else {
      frame.postMessage({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { ok: true } } }, '*');
    }
  }
});
</script>
</body>
</html>`;

const candidates = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const browserPath = candidates.find((p) => fs.existsSync(p));
if (!browserPath) {
  console.log('SKIP: No Chrome/Edge found');
  process.exit(0);
}

const srv = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/viewer.html') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; form-action 'none'; frame-src 'none'; base-uri 'none'; object-src 'none'",
    });
    res.end(simulatedLegacyHtml);
  } else if (url.pathname === '/asset') {
    const kind = url.searchParams.get('kind') === 'cMapUrl' ? 'cmaps' : 'standard_fonts';
    const fname = path.basename(url.searchParams.get('filename') || '');
    const assetPath = path.join(rootDir, 'plugin-dist', 'assets', kind, fname);
    if (fs.existsSync(assetPath)) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(fs.readFileSync(assetPath).toString('base64'));
    } else {
      res.writeHead(404);
      res.end('');
    }
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(hostHtml);
  }
});

await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
const port = srv.address().port;
const cdpPort = 19222 + Math.floor(Math.random() * 10000);
const child = spawn(
  browserPath,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--window-size=680,900',
    `--remote-debugging-port=${cdpPort}`,
    `http://127.0.0.1:${port}/`,
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let ws;
try {
  let wsUrl = null;
  for (let i = 0; i < 40; i++) {
    try {
      const targets = await fetch(`http://127.0.0.1:${cdpPort}/json`).then((r) => r.json());
      const page = targets.find((t) => t.type === 'page' && t.url.includes(`:${port}`));
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // Wait for browser startup
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!wsUrl) throw new Error('Failed to attach to headless browser CDP endpoint');

  ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let msgId = 1;
  const pending = new Map();
  const errors = [];
  const iframeSessions = [];

  function send(method, params = {}, sessionId) {
    const id = msgId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  ws.addEventListener('message', (ev) => {
    const data = JSON.parse(ev.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    } else if (data.method === 'Target.attachedToTarget') {
      const sid = data.params.sessionId;
      iframeSessions.push(sid);
      void send('Runtime.enable', {}, sid).catch(() => {});
      void send('Log.enable', {}, sid).catch(() => {});
      void send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
    } else if (data.method === 'Log.entryAdded') {
      const entry = data.params.entry;
      if (entry.level === 'error' || /Content Security Policy|Blocked form|CSP/i.test(entry.text)) {
        errors.push(`[Log:${entry.source}] ${entry.text}`);
      }
    } else if (data.method === 'Runtime.exceptionThrown') {
      errors.push(
        `[Exception] ${data.params.exceptionDetails.text} ${data.params.exceptionDetails.exception?.description || ''}`,
      );
    } else if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') {
      errors.push(`[console.error] ${data.params.args.map((a) => a.value || a.description).join(' ')}`);
    }
  });

  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Page.reload');
  await new Promise((r) => setTimeout(r, 3200));

  const hostEventsRes = await send('Runtime.evaluate', {
    expression: 'JSON.stringify(window.__events || [])',
    returnByValue: true,
  });
  const events = JSON.parse(hostEventsRes?.result?.value || '[]');
  console.log('HOST_EVENTS:', JSON.stringify(events));

  // Probe the active OOPIF iframe session for rendered canvas pixels, TextLayer spans, and links
  let probe = null;
  for (const sid of [...iframeSessions].reverse()) {
    try {
      const res = await send(
        'Runtime.evaluate',
        {
          expression: `JSON.stringify({
            origin: window.origin,
            preHasGetOrInsert: window.__preHasGetOrInsert,
            postHasGetOrInsert: typeof Map.prototype.getOrInsertComputed,
            canvasCount: document.querySelectorAll('canvas').length,
            nonWhitePixels: (() => {
              const c = document.querySelector('canvas');
              if (!c || !c.width || !c.height) return 0;
              const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
              let nonWhite = 0;
              for (let i = 0; i < d.length; i += 16) if (d[i] < 245 || d[i+1] < 245 || d[i+2] < 245) nonWhite++;
              return nonWhite;
            })(),
            textSpans: document.querySelectorAll('.textLayer span').length,
            links: document.querySelectorAll('.pdf-link-hitbox').length,
            pageErrors: document.querySelectorAll('.pdf-page-error').length
          })`,
          returnByValue: true,
        },
        sid,
      );
      const parsed = JSON.parse(res?.result?.value || 'null');
      if (parsed && parsed.canvasCount > 0) {
        probe = parsed;
        break;
      }
    } catch {
      // Old session before reload
    }
  }

  console.log('IFRAME_PROBE:', JSON.stringify(probe));
  console.log('CONSOLE_AND_CSP:', errors.length ? errors.join('\n') : 'CLEAN (0 errors)');

  if (screenshotOut) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(screenshotOut, Buffer.from(shot.data, 'base64'));
    console.log('SCREENSHOT_SAVED:', fs.existsSync(screenshotOut), screenshotOut);
  }

  const initCount = events.filter((e) => e === 'ui/initialize').length;
  const assetFetched = events.includes('tools/call:app_get_pdfjs_asset');
  if (
    initCount !== 1 ||
    errors.length > 0 ||
    !assetFetched ||
    !probe ||
    probe.origin !== 'null' ||
    probe.preHasGetOrInsert !== 'undefined' ||
    probe.postHasGetOrInsert !== 'function' ||
    probe.nonWhitePixels < 100 ||
    probe.textSpans < 5 ||
    probe.links < 2 ||
    probe.pageErrors !== 0
  ) {
    console.error('SMOKE_FAIL:', { initCount, errors: errors.length, assetFetched, probe });
    process.exitCode = 1;
  }
} finally {
  try {
    ws?.close();
  } catch {
    // Ignore
  }
  child.kill();
  srv.close();
}
