// A response that is not text is shown as what it is: an image with its size, a PDF in Chromium's viewer, a sound with controls, an SVG
// drawn as an image; any body has its bytes under Hex, a page at a time.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const PORT = 47433;
const BODIES = ['picture', 'paper', 'sound', 'drawing', 'bytes'];
const prepare = (ws) =>
  writeFileSync(
    join(ws, 'collections', 'e2e-media.json'),
    JSON.stringify(
      {
        id: 'e2e-media',
        name: 'E2E media',
        variables: [],
        items: BODIES.map((b) => ({ kind: 'http', id: `e2e-media-${b}`, name: `Media ${b}`, request: { method: 'GET', url: `http://127.0.0.1:${PORT}/${b}`, headers: [] } })),
      },
      null,
      2,
    ),
  );

const step = stepOf(`
  const vis = (sel, root = document) => [...root.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const open = async (name) => { await __t.requests(); await __t.find(name); await __t.sleep(500); await __t.sendAndWait(15000); };
  const view = (name) => __t.waitFor(() => vis('[data-view="' + name + '"]')[0], 8000);
  const modes = () => vis('[data-output="response.body"]').length && vis('main button').map((b) => b.textContent.trim()).filter((t) => /^(Pretty|Preview|Raw|Hex)$/.test(t)).join(',');
  const mode = async (label) => { vis('main button').find((b) => b.textContent.trim() === label)?.click(); await __t.sleep(400); };
`);

const steps = [
  [
    'start-a-server',
    `main:
      const http = require('http');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      const wav = Buffer.alloc(44 + 8000); wav.write('RIFF', 0); wav.writeUInt32LE(36 + 8000, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(8000, 40); wav.fill(128, 44);
      const pdf = '%PDF-1.4\\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\\ntrailer<</Root 1 0 R>>\\n%%EOF';
      const kinds = { '/picture': ['image/png', png], '/paper': ['application/pdf', Buffer.from(pdf)], '/sound': ['audio/wav', wav], '/drawing': ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>')], '/bytes': ['application/octet-stream', Buffer.alloc(20000, 171)] };
      const server = http.createServer((req, res) => { const k = kinds[req.url]; res.writeHead(k ? 200 : 404, { 'content-type': k?.[0] ?? 'text/plain' }); res.end(k?.[1]); });
      await new Promise((r, j) => { server.once('error', j); server.listen(${PORT}, '127.0.0.1', r); });
      global.__mediaServer = server;
      return 'listening';`,
    false,
  ],
  step(
    'an-image',
    `await open('Media picture'); const v = await view('image'); if (!v) return 'NO IMAGE VIEW';
     const img = await __t.waitFor(() => { const i = v.querySelector('img'); return i?.naturalWidth ? i : null; }, 4000);
     return 'drawn: ' + img?.naturalWidth + ' x ' + img?.naturalHeight + ' | says: ' + vis('[data-image-size]')[0]?.textContent.trim() + ' | views: ' + modes();`,
  ),
  step('its-bytes', `await mode('Hex'); const v = await view('hex'); await mode('Preview'); return v?.textContent.slice(0, 57).trim();`),
  step('a-pdf', `await open('Media paper'); const v = await view('pdf'); if (!v) return 'NO PDF VIEW'; await __t.sleep(2500); return 'frame: ' + /^tpviz:/.test(v.src);`),
  [
    'the-pdf-viewer-loaded',
    `main:
      const { webContents } = require('electron');
      const urls = webContents.getAllWebContents().flatMap((w) => w.mainFrame.framesInSubtree.map((f) => f.url));
      return 'viewer: ' + urls.some((u) => u.startsWith('chrome-extension://'));`,
    false,
  ],
  step(
    'a-sound',
    `await open('Media sound'); const v = await view('audio'); const a = v?.querySelector('audio'); await __t.waitFor(() => a?.duration > 0, 4000); return 'controls: ' + a?.controls + ' | seconds: ' + a?.duration;`,
  ),
  step('a-drawing', `await open('Media drawing'); await mode('Preview'); const v = await view('image'); return 'svg: ' + vis('[data-image-size]')[0]?.textContent.trim() + ' | views: ' + modes();`),
  step(
    'bytes-page-by-page',
    `await open('Media bytes'); await mode('Hex'); const v = await view('hex'); if (!v) return 'NO HEX';
     const lines = () => vis('[data-view=hex] pre')[0].textContent.split('\\n').length; const first = lines();
     vis('[data-view=hex] button').find((b) => b.textContent.trim() === 'Show more')?.click(); await __t.sleep(800);
     return 'lines: ' + first + ' then ' + lines() + ' | more: ' + vis('[data-view=hex] button').length;`,
  ),
  ['clean-up', `main:\n global.__mediaServer.closeAllConnections(); await new Promise((r) => global.__mediaServer.close(() => r())); return 'closed';`, false],
];

module.exports = withExpect(
  steps,
  {
    'start-a-server': /^listening$/,
    'an-image': /^drawn: 1 x 1 \| says: 1 × 1 px \| views: Preview,Hex$/,
    'its-bytes': /^00000000 {2}89 50 4e 47 0d 0a 1a 0a/,
    'a-pdf': /^frame: true$/,
    'the-pdf-viewer-loaded': /^viewer: true$/,
    'a-sound': /^controls: true \| seconds: 1$/,
    'a-drawing': /^svg: 40 × 30 px \| views: Pretty,Raw,Hex,Preview$/,
    'bytes-page-by-page': /^lines: 1024 then 1250 \| more: 0$/,
    'clean-up': /^closed$/,
  },
  { prepare },
);
