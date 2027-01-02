import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { findBrowser } from '../../packages/core/src/samplers/browser-host.js';
import { tempDir } from '../helpers.js';

// The app's side of "Record in a browser": one recording at a time, the flow is written when the window is closed (with
// or without the dialog), and a discard that comes too late says where the flow went.
const tmp = tempDir('tp-record-app-');
const events: Array<{ name: string; data: any }> = [];
const be = new Backend({ appDir: join(tmp.dir, 'app'), emit: (name: string, data: unknown) => void events.push({ name, data }), noMonitors: true });
let web: Server;
let url = '';
beforeAll(async () => {
  process.env.TESTPION_BROWSER_HEADLESS = '1';
  web = createServer((_q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end('<title>Home</title><h1>Hello</h1>'));
  await new Promise<void>((ok) => web.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${(web.address() as { port: number }).port}/`;
});
afterAll(async () => {
  delete process.env.TESTPION_BROWSER_HEADLESS;
  await be.dispose();
  web.closeAllConnections();
  web.close();
  tmp.cleanup();
});

const closedEvent = async () => {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const e = events.find((x) => x.name === 'record.browser' && x.data.closed);
    if (e) return e.data;
  }
  throw new Error('no closed event');
};
/** Close the window of the recording, as a person does. */
// (on macOS a page that has just loaded may answer "Not attached to an active page": asked again)
const closeWindow = async () => {
  const rec = (be as unknown as { browserRecording: { send(m: string): Promise<unknown> } }).browserRecording;
  for (const end = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 100))) {
    try {
      return await rec.send('Page.close');
    } catch (e) {
      if (Date.now() > end) throw e;
    }
  }
};

describe.skipIf(!findBrowser())('record.browser in the app', () => {
  it('records one browser at a time, and writes the flow when its window is closed', { timeout: 120_000 }, async () => {
    const first = be.invoke('record.browser.start', { url, name: 'Closed by hand' });
    // asked again while the browser is still starting
    await expect(be.invoke('record.browser.start', { url })).rejects.toThrow(/already/);
    await first;
    expect(await be.invoke('record.browser.status')).toMatchObject({ url });
    expect(await be.invoke('app.running')).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'browser-recording' })]));

    await closeWindow();
    const done = await closedEvent();
    expect(done.saved.path).toBe('recorded/closed-by-hand.yaml');
    expect(readFileSync(join(be.ws.path('tests'), done.saved.path), 'utf8')).toContain('type: browser');
    expect(await be.invoke('record.browser.status')).toBeNull();
    // the window was closed before the person pressed Discard: the flow is there, and it says so
    expect(await be.invoke('record.browser.stop', { discard: true })).toEqual({ alreadySaved: done.saved.path });
  });

  it('discards without writing', { timeout: 120_000 }, async () => {
    await be.invoke('record.browser.start', { url, name: 'Thrown away' });
    expect(await be.invoke('record.browser.stop', { discard: true })).toBeNull();
    expect(await be.invoke('record.browser.status')).toBeNull();
    expect(() => readFileSync(join(be.ws.path('tests'), 'recorded/thrown-away.yaml'))).toThrow(/ENOENT/);
    expect(await be.invoke('record.browser.stop', {})).toBeNull();
  });
});
