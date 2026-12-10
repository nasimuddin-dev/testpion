// What was CLI-only before in the Load view: a server access log as the target of a load test (a preview of what would
// be sent, then the replay at the recorded pace; GET and HEAD unless the toggle says otherwise), and Export as JMeter
// plan… (its dialog, the notes of an export, and why a gRPC target has none).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, stepOf } = require('../lib.cjs');

const H = `
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((x) => x.getClientRects().length);
  const type = (el, value) => { const input = el.matches('input') ? el : el.querySelector('input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); };
  const choose = (label, value) => { const sel = vis('main select[aria-label="' + label + '"]')[0]; if (!sel) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, value); sel.dispatchEvent(new Event('change', { bubbles: true })); return true; };
  const finished = () => __t.waitFor(() => { const out = vis('main [data-output="load.results"]')[0]; return out && /finished/.test(out.innerText.slice(0, 80)) ? out : undefined; }, 30000);
  const metric = (out, label) => { const l = [...out.querySelectorAll('*')].find((x) => x.children.length === 0 && x.textContent.trim() === label); return l?.parentElement?.innerText.replace(/\\s+/g, ' ').trim() ?? 'NO ' + label; };
  const preview = async () => { vis('main [data-access-log-read]')[0]?.click(); return __t.waitFor(() => { const p = vis('main [data-access-log-preview]')[0]; const e = vis('main [data-access-log-error]')[0]; return p ? { ok: p.innerText.replace(/\\s+/g, ' ').trim() } : e ? { error: e.innerText.replace(/\\s+/g, ' ').trim() } : undefined; }, 8000); };
`;
const step = stepOf(H);

// three seconds of a JSON-lines access log: three reads of the API, a script and a write
const LOG = [
  { time: '2026-10-10T13:55:00Z', method: 'GET', path: '/ping', status: 200 },
  { time: '2026-10-10T13:55:00Z', method: 'GET', path: '/static/app.js', status: 200 },
  { time: '2026-10-10T13:55:01Z', method: 'GET', path: '/ping?token=s3cr3t-value&page=2', status: 200 },
  { time: '2026-10-10T13:55:01Z', method: 'POST', path: '/ping', status: 201 },
  { time: '2026-10-10T13:55:02Z', method: 'GET', path: '/ping', status: 200 },
]
  .map((l) => JSON.stringify(l))
  .join('\\n');

const steps = [
  step(
    'the-access-log-target-previews-what-would-be-sent',
    `await window.aps.invoke('col.save', {
       schemaVersion: '1.0', id: 'e2e-loadextras', name: 'E2E load extras', version: 0, variables: [], updatedAt: '',
       items: [{ kind: 'http', id: 'lx1', name: 'Ping', request: { method: 'GET', url: 'http://api.test/ping' }, examples: [{ id: 'ex1', name: 'OK', status: 200, headers: [], body: '{"ok":true}' }] }],
     });
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-loadextras' });
     window.__loadExtrasUrl = info.url;
     await window.aps.invoke('datasets.write', { name: 'e2e-access.jsonl', text: '${LOG.replace(/'/g, "\\'")}\\n' });
     await __t.view('Load'); await __t.sleep(600);
     vis('main button').find((x) => x.textContent.trim() === 'New load test')?.click(); await __t.sleep(600);
     if (!choose('Target', 'accessLog')) return 'NO TARGET SELECT';
     const file = await __t.waitFor(() => vis('main [data-access-log-file]')[0], 4000);
     if (!file) return 'NO ACCESS LOG FIELDS';
     const readButton = vis('main [data-access-log-read]')[0];
     const before = readButton?.disabled + ' (' + (readButton?.title ?? '') + ')';
     type(file, 'datasets/e2e-access.jsonl');
     type(vis('main [aria-label="Send to"]')[0], info.url); await __t.sleep(300);
     const p = await preview();
     if (!p?.ok) return 'NO PREVIEW: ' + (p?.error ?? 'nothing');
     return 'needs both first: ' + before + ' | ' + p.ok.replace(info.url, 'MOCK').replace(/ \\( ?3 GET ?\\)/, ' (3 GET)').slice(0, 96) + ' | left out: ' + (vis('main [data-access-log-left-out]')[0]?.innerText ?? 'NOTHING') + ' | no secret: ' + !/s3cr3t/.test(p.ok) + ' | plan fields: ' + vis('main [data-testid=load-plan]').length;`,
  ),
  step(
    'a-write-method-needs-its-toggle',
    `type(vis('main [data-access-log-methods]')[0], 'GET, POST'); await __t.sleep(300);
     const refused = await preview();
     vis('main [data-access-log-writes]')[0]?.click(); await __t.sleep(300);
     const allowed = await preview();
     const withPost = /1 POST/.test(allowed?.ok ?? '') && /without a body/.test(allowed?.ok ?? '');
     // back to reads only
     vis('main [data-access-log-writes]')[0]?.click(); type(vis('main [data-access-log-methods]')[0], ''); await __t.sleep(300);
     return 'refused: ' + /can change data/.test(refused?.error ?? '') + ' | with the toggle: ' + withPost + (withPost ? '' : ' (' + (allowed?.ok ?? allowed?.error ?? 'nothing').slice(0, 120) + ')');`,
  ),
  step(
    'the-log-is-replayed-at-its-pace',
    `const b = vis('main button').find((x) => x.textContent.trim() === 'Start load test'); if (!b) return 'NO START BUTTON';
     b.click();
     const out = await finished();
     if (!out) return 'NOT FINISHED: ' + (vis('main [data-testid=error-panel], main [role=alert]')[0]?.innerText ?? vis('main')[0]?.innerText.slice(-200));
     const history = await window.aps.invoke('load.history', { limit: 1 });
     return metric(out, 'Requests') + ' | ' + (/every row of the data was used|every iteration was done/.test(out.innerText) ? 'ended with the last row' : 'NO END REASON') + ' | history: ' + String(history[0]?.target ?? '').replace(window.__loadExtrasUrl, 'MOCK');`,
  ),
  step(
    'export-as-jmeter-plan',
    `choose('Target', 'grpc'); await __t.sleep(300);
     const grpc = vis('main [data-jmx-export]')[0];
     const why = grpc?.disabled + ' (' + (grpc?.title ?? '') + ')';
     choose('Target', 'http'); await __t.sleep(300);
     type(await __t.waitFor(() => vis('main [aria-label="Target URL"]')[0], 4000), window.__loadExtrasUrl + '/ping'); await __t.sleep(300);
     const open = vis('main [data-jmx-export]')[0]; if (!open || open.disabled) return 'NO EXPORT BUTTON';
     open.click();
     const dlg = await __t.waitFor(() => document.querySelector('[role=dialog] [data-jmx-dialog]'), 4000); if (!dlg) return 'NO DIALOG';
     const dialog = dlg.closest('[role=dialog]');
     const parts = 'secrets toggle: ' + !!dialog.querySelector('[data-jmx-secrets]') + ', button: ' + (dialog.querySelector('[data-jmx-save]')?.textContent.trim() ?? 'NONE');
     await __t.esc(); await __t.sleep(300);
     // the export itself, written inside the workspace (the dialog saves through the native save dialog)
     await window.aps.invoke('load.exportJmx', { config: { target: { kind: 'http', request: { method: 'GET', url: window.__loadExtrasUrl + '/ping', headers: [{ key: 'Authorization', value: 'Bearer abc.def.ghi-123456' }] } }, virtualUsers: 5, durationSec: 20, rampUpSec: 2, rampDownSec: 2 }, plan: { think: '500' }, name: 'E2E ping', file: 'load/e2e-ping.jmx', force: true }).then((r) => (window.__jmx = r), (e) => (window.__jmx = { error: String(e.message ?? e) }));
     const r = window.__jmx;
     await window.aps.invoke('mock.stop', { collectionId: 'e2e-loadextras' }).catch(() => undefined);
     if (r.error) return 'EXPORT FAILED: ' + r.error;
     return 'gRPC: ' + why + ' | ' + parts + ' | wrote: ' + r.path + ' | samplers: ' + r.summary.samplers + ', timers: ' + r.summary.timers + ' | secret kept out: ' + r.notes.some((n) => /is not written to the file/.test(n)) + ' | ramp-down noted: ' + r.notes.some((n) => /ramp-down/.test(n));`,
  ),
];

module.exports = withExpect(steps, {
  'the-access-log-target-previews-what-would-be-sent':
    /^needs both first: true \(Give the log and where its requests are sent first\) \| 3 requests over 3 s to MOCK: at most 1 a second, 1 on average \(3 GET\)\. Nothing was sent\. .*\| left out: Left out: 1 static file, 1 method POST \| no secret: true \| plan fields: 0$/,
  'a-write-method-needs-its-toggle': /^refused: true \| with the toggle: true$/,
  'the-log-is-replayed-at-its-pace': /^Requests 3 \| ended with the last row \| history: access log e2e-access\.jsonl → MOCK$/,
  'export-as-jmeter-plan':
    /^gRPC: true \(A gRPC load test has no JMeter form: a URL, a collection and flows are exported\) \| secrets toggle: true, button: Export… \| wrote: load\/e2e-ping\.jmx \| samplers: 1, timers: 1 \| secret kept out: true \| ramp-down noted: true$/,
});
