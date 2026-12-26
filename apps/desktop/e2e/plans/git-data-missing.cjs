// Data kept out of git (datasets/x.csv.ref) that this computer lacks: the Git view lists it with Download, which gets it from
// its web address, checks it against the checksum and leaves the list; a slow one shows how far it is and has Stop; data in a bucket has its button off, with why.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect } = require('../lib.cjs');

const steps = [
  [
    'two-references-and-a-place-to-get-one',
    `main:
      const { createServer } = require('node:http'); const { createHash } = require('node:crypto');
      const { join } = require('node:path'); const { writeFileSync, mkdirSync } = require('node:fs');
      const data = 'id,name\\n1,Ana\\n2,Bo\\n';
      const server = createServer((q, r) => { if (q.url !== '/slow.csv') return r.end(data); r.writeHead(200, { 'content-length': Buffer.byteLength(data) }); r.write(data.slice(0, 10)); }); await new Promise((ok) => server.listen(0, '127.0.0.1', ok)); server.unref();
      const dir = join(home, 'ws', 'datasets'); mkdirSync(dir, { recursive: true });
      const ref = (name, source) => writeFileSync(join(dir, name + '.ref'), JSON.stringify({ schemaVersion: '1.0', name, bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex'), source }, null, 2) + '\\n');
      ref('patients.csv', 'http://127.0.0.1:' + server.address().port + '/patients.csv'); ref('visits.csv', 's3://team-data/visits.csv'); ref('slow.csv', 'http://127.0.0.1:' + server.address().port + '/slow.csv');
      return 'written';`,
    false,
  ],
  [
    'download-gets-it-and-the-bucket-is-said',
    `(async () => {
      await window.aps.invoke('git.init', {}); await __t.view('Git'); await __t.sleep(800);
      const row = (f) => document.querySelector('[data-large-missing-file="datasets/' + f + '"]');
      const button = (f) => row(f)?.querySelector('button');
      if (!(await __t.waitFor(() => row('patients.csv'), 15000))) return 'NOT LISTED';
      const bucketOff = !!button('visits.csv') && (button('visits.csv').disabled || button('visits.csv').getAttribute('aria-disabled') === 'true');
      const b = button('patients.csv'); b.scrollIntoView({ block: 'center' }); await __t.sleep(200); await __t.real.clickSettled(b);
      const gone = await __t.waitFor(() => !row('patients.csv'), 10000);
      const rows = (await window.aps.invoke('datasets.preview', { name: 'patients.csv' })).count;
      return 'bucket off: ' + bucketOff + ' | downloaded and off the list: ' + !!gone + ' | rows: ' + rows + ' | the other stays: ' + !!row('visits.csv');
    })()`,
  ],
  [
    'a-slow-one-shows-how-far-it-is-and-stops',
    `(async () => {
      const row = () => document.querySelector('[data-large-missing-file="datasets/slow.csv"]');
      const b = row().querySelector('button'); b.scrollIntoView({ block: 'center' }); await __t.sleep(200); await __t.real.clickSettled(b);
      const far = await __t.waitFor(() => /Downloading [1-9]\\d*%/.exec(row()?.textContent ?? '')?.[0], 10000);
      await __t.real.clickSettled(row().querySelector('[data-large-stop]'));
      const back = await __t.waitFor(() => row() && !row().querySelector('[data-large-stop]') && !row().querySelector('button').disabled, 10000);
      return 'shown: ' + far + ' | can be started again: ' + !!back + ' | running: ' + (await window.aps.invoke('app.running', {})).filter((i) => i.label === 'Data file download').length;
    })()`,
  ],
];

module.exports = withExpect(steps, {
  'download-gets-it-and-the-bucket-is-said': /^bucket off: true \| downloaded and off the list: true \| rows: 2 \| the other stays: true$/,
  'a-slow-one-shows-how-far-it-is-and-stops': /^shown: Downloading \d+% \| can be started again: true \| running: 0$/,
});
