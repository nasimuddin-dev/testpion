import { expect, it } from 'vitest';
import { Page } from '../../packages/core/src/samplers/browser.js';

// `goto` to a place inside the page loads nothing; what the page says about loading while the question is out must count.
type Event = (method: string, p: Record<string, unknown>) => void;
async function jump(o: { before: boolean; during?: string; loaderId?: string }): Promise<boolean> {
  let hear: Event = () => undefined;
  const answers: Record<string, unknown> = {
    'Target.createBrowserContext': { browserContextId: 'c' },
    'Target.createTarget': { targetId: 't' },
    'Target.attachToTarget': { sessionId: 's' },
    'Page.getFrameTree': { frameTree: { frame: { id: 'f' } } },
    'Page.navigate': { loaderId: o.loaderId },
  };
  const browser = {
    opened: new Map(),
    listen: (_s: string, l: Event) => ((hear = l), () => undefined),
    send: (method: string) => {
      if (method === 'Page.navigate' && o.during) hear(o.during, { frameId: 'f' });
      return Promise.resolve(answers[method] ?? {});
    },
  };
  const page = await Page.open(browser as never);
  page.loading = o.before;
  await page.goto('https://x.test/#details');
  return page.loading;
}

it('a page that finished loading during a jump inside it is not waited for', async () => {
  expect(await jump({ before: true, during: 'Page.frameStoppedLoading' })).toBe(false);
  expect(await jump({ before: true })).toBe(true);
  expect(await jump({ before: false })).toBe(false);
  expect(await jump({ before: false, during: 'Page.frameStartedLoading' })).toBe(true);
  expect(await jump({ before: false, loaderId: 'l' })).toBe(true);
});
