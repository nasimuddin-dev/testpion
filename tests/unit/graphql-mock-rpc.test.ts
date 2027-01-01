// The GraphQL mock of the app: started with faults it says so, counts who asked, and tells the window; a new schema keeps them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Backend } from '../../apps/desktop/backend/backend.js';

const home = mkdtempSync(join(tmpdir(), 'tp-gqlmock-'));
const events: string[] = [];
const be = new Backend({ appDir: home, emit: (c) => void events.push(c) });
afterAll(async () => {
  await be.dispose();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});
interface Status {
  url: string;
  requests: number;
  faulted: number;
  faults?: string;
  gaveUp?: number;
}
const ask = (url: string, query: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });

describe('the GraphQL mock of the app', () => {
  it('runs with the faults it is given, and says how it goes', async () => {
    const m = (await be.invoke('gql.mock.start', { sdl: 'type Query { a: String }', faults: { failFirst: '1', errorStatus: '200' } })) as Status;
    expect(m).toMatchObject({ requests: 0, faulted: 0, faults: 'each request answered 200 with errors the first time' });
    const first = (await (await ask(m.url, '{ a }')).json()) as { errors?: unknown[] };
    expect(first.errors).toHaveLength(1);
    expect(await be.invoke('gql.mock.status', {})).toMatchObject({ requests: 1, faulted: 1, gaveUp: 1 });
    const second = (await (await ask(m.url, '{ a }')).json()) as { data?: { a: string } };
    expect(typeof second.data?.a).toBe('string');
    expect(((await be.invoke('gql.mock.status', {})) as Status).gaveUp).toBeUndefined();
    events.length = 0;
    await expect.poll(() => events.includes('gql.mock.changed')).toBe(true);
  });

  it('takes another schema and keeps its address, faults and numbers', async () => {
    const before = (await be.invoke('gql.mock.status', {})) as Status;
    const after = (await be.invoke('gql.mock.start', { sdl: 'type Query { b: Int }' })) as Status;
    expect(after).toMatchObject({ url: before.url, faults: before.faults, requests: 2 });
    await ask(after.url, '{ b }');
    expect(await (await ask(after.url, '{ b }')).json()).toMatchObject({ data: { b: expect.any(Number) } });
  });

  it('starts once when asked twice at once, refuses what makes no sense, and stops', async () => {
    await be.invoke('gql.mock.stop', {});
    expect(await be.invoke('gql.mock.status', {})).toBeNull();
    await expect(be.invoke('gql.mock.start', { sdl: 'type Query { a: String }', faults: { errorRate: '200' } })).rejects.toThrow(/0 to 100/);
    const [a, b] = (await Promise.all([be.invoke('gql.mock.start', { sdl: 'type Query { a: String }' }), be.invoke('gql.mock.start', { sdl: 'type Query { a: String }' })])) as Status[];
    expect(a!.url).toBe(b!.url);
    await be.invoke('gql.mock.stop', {});
    await expect(ask(a!.url, '{ a }')).rejects.toThrow();
  });
});
