// A mock server with faults: started with an error rate of 100% every request is answered with the error status and the
// Mock tab says the faults are on and lists the requests as faults; a request that asks for none (x-mock-fault: none) is
// answered by its example; a rate limit typed in the Mock tab lets two requests through and answers the third 429, and the tab says when it comes again without waiting; without server faults a request can still ask for its own (error=429, drop).
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect, step } = require('../lib.cjs');

const steps = [
  step(
    'a-mock-that-always-fails',
    `const col = { schemaVersion: '1.0', id: 'e2e-faults', name: 'Faulty pets', version: 0, variables: [], updatedAt: '', items: [
       { kind: 'http', id: 'list', name: 'List pets', request: { method: 'GET', url: '{{baseUrl}}/pets' }, examples: [{ id: 'l', name: 'All', status: 200, headers: [{ key: 'Content-Type', value: 'application/json' }], body: '[{"id":1,"name":"Rex"}]' }] },
     ] };
     await window.aps.invoke('col.save', col);
     const refused = await window.aps.invoke('mock.start', { collectionId: 'e2e-faults', faults: { errorRate: 70, dropRate: 50 } }).then(() => 'STARTED', (e) => String(e.message ?? e));
     const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-faults', faults: { errorRate: '100', errorStatus: '429' } });
     window.__mockUrl = info.url;
     // the window's CSP allows no fetch to other origins: the app's own engine sends (http.send), as a request tab would
     window.__send = async (fault) => { try { const r = await window.aps.invoke('http.send', { request: { method: 'GET', url: window.__mockUrl + '/pets', headers: fault ? [{ key: 'x-mock-fault', value: fault, enabled: true }] : [] } }); const res = r.response ?? r; return res.status ? String(res.status) : 'no answer'; } catch (e) { return 'no answer'; } };
     return 'refused: ' + /together are more than 100%/.test(refused) + ' | running: ' + info.running + ' | faults: ' + info.faults;`,
  ),
  step(
    'every-request-fails-unless-it-asks-for-none',
    `const a = await window.__send(); const b = await window.__send(); const ok = await window.__send('none');
     return 'by chance: ' + a + ' ' + b + ' | none: ' + ok;`,
  ),
  step(
    'the-mock-tab-says-so',
    `await __t.requests(); await __t.sleep(600);
     await __t.expand('Faulty pets'); const opened = await __t.open('List pets'); if (opened !== 'ok') return opened;
     const crumb = [...document.querySelectorAll('nav[aria-label="Where this request is saved"] button')].find((x) => x.offsetParent); if (!crumb) return 'NO CRUMB'; crumb.click(); await __t.sleep(1500);
     const shown = await __t.tab('Mock'); await __t.sleep(800);
     const row = await __t.waitFor(() => document.querySelector('[data-mock-faults]'), 6000); if (!row) return 'NO FAULTS ROW (tab: ' + shown + ')';
     const fields = ['fail-rate', 'fail-status', 'drop-rate', 'jitter', 'rate-limit', 'fail-first', 'retry-after'].filter((f) => document.querySelector('[data-mock-' + f + ']')).length;
     await window.__send(); await __t.sleep(500);
     const faulted = await __t.waitFor(() => document.querySelector('[data-mock-faulted]'), 4000);
     const said = /fault \\(on purpose\\)/.test(document.body.innerText);
     await window.aps.invoke('mock.stop', { collectionId: 'e2e-faults' });
     return 'faults: ' + row.getAttribute('data-mock-faults') + ' | fields: ' + fields + ' | failed on purpose: ' + (faulted ? faulted.getAttribute('data-mock-faulted') : 'none') + ' | listed as a fault: ' + said;`,
  ),
  step(
    'a-rate-limit-typed-in-the-tab',
    `// (the panel does not hear of a mock that another caller stopped)
     const named = (text) => [...document.querySelectorAll('main button')].find((x) => x.offsetParent && x.textContent.trim() === text);
     const stop = named('Stop'); if (stop) { await __t.real.click(stop); await __t.sleep(500); }
     const field = await __t.waitFor(() => { const f = document.querySelector('[data-mock-rate-limit]'); return f && !f.disabled ? f : null; }, 6000); if (!field) return 'NO FIELD';
     await __t.real.click(field); await __t.real.type('2/1h'); await __t.sleep(300);
     const go = named('Start mock server'); if (!go) return 'NO START'; await __t.real.click(go);
     const row = await __t.waitFor(() => { const r = document.querySelector('[data-mock-faults]'); return r && r.getAttribute('data-mock-faults') ? r : null; }, 6000); if (!row) return 'NOT STARTED';
     window.__mockUrl = (await window.aps.invoke('mock.status', { collectionId: 'e2e-faults' })).url;
     const answers = [await window.__send(), await window.__send(), await window.__send(), await window.__send('none')];
     const said = row.getAttribute('data-mock-faults');
     // the same request again, without waiting: the tab says that the client did not wait
     await window.__send();
     const early = await __t.waitFor(() => document.querySelector('[data-mock-early]'), 4000);
     const line = /did not wait/.test(document.body.innerText);
     await window.aps.invoke('mock.stop', { collectionId: 'e2e-faults' });
     return 'faults: ' + said + ' | answers: ' + answers.join(' ') + ' | did not wait: ' + (early ? early.getAttribute('data-mock-early') : 'none') + ' ' + line;`,
  ),
  step(
    'each-client-has-its-own-limit',
    `const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-faults', faults: { rateLimit: '1/1h per client' } });
     const send = async (key) => { const r = await window.aps.invoke('http.send', { request: { method: 'GET', url: info.url + '/pets', headers: [{ key: 'X-Api-Key', value: key, enabled: true }] } }); return String((r.response ?? r).status); };
     const answers = [await send('ada'), await send('ada'), await send('bob')];
     await window.aps.invoke('mock.stop', { collectionId: 'e2e-faults' });
     const quota = await window.aps.invoke('mock.start', { collectionId: 'e2e-faults', faults: { rateLimit: '100 total' } });
     await window.aps.invoke('mock.stop', { collectionId: 'e2e-faults' });
     return info.faults + ' | answers: ' + answers.join(' ') + ' | ' + quota.faults;`,
  ),
  step(
    'each-request-fails-first-and-works-then',
    `const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-faults', faults: { failFirst: '2', errorStatus: '502', retryAfter: '1' } });
     window.__mockUrl = info.url;
     const answers = [await window.__send(), await window.__send(), await window.__send()];
     await window.aps.invoke('mock.stop', { collectionId: 'e2e-faults' });
     return info.faults + ' | answers: ' + answers.join(' ');`,
  ),
  step(
    'a-request-asks-for-its-own',
    `const info = await window.aps.invoke('mock.start', { collectionId: 'e2e-faults' });
     window.__mockUrl = info.url;
     const plain = await window.__send(); const limited = await window.__send('error=429'); const dropped = await window.__send('drop');
     await window.aps.invoke('mock.stop', { collectionId: 'e2e-faults' });
     await window.aps.invoke('col.delete', { id: 'e2e-faults' }).catch(() => undefined);
     return 'faults: ' + (info.faults ?? 'none') + ' | plain: ' + plain + ' | error=429: ' + limited + ' | drop: ' + dropped;`,
  ),
];

module.exports = withExpect(steps, {
  'a-mock-that-always-fails': /^refused: true \| running: true \| faults: 100% answered 429$/,
  'every-request-fails-unless-it-asks-for-none': /^by chance: 429 429 \| none: 200$/,
  'the-mock-tab-says-so': /^faults: 100% answered 429 \| fields: 7 \| failed on purpose: 1 \| listed as a fault: true$/,
  'a-rate-limit-typed-in-the-tab': /^faults: at most 2 requests an hour \| answers: 200 200 429 200 \| did not wait: 1 true$/,
  'each-client-has-its-own-limit': /^at most 1 request an hour for each client \| answers: 200 429 200 \| at most 100 requests in total$/,
  'each-request-fails-first-and-works-then': 'each request answered 502 the first 2 times, with Retry-After: 1 | answers: 502 502 200',
  'a-request-asks-for-its-own': /^faults: none \| plain: 200 \| error=429: 429 \| drop: no answer$/,
});
