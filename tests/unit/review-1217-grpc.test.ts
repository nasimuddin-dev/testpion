// Review of 2026-12-17: a gRPC load test passes one AbortSignal to every call; a finished call must take its listener with it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startGrpcMockServer, type GrpcMockServer, type ProtoFile } from '../../packages/core/src/index.js';
import { prepareGrpcCall } from '../../packages/core/src/protocols/grpc/grpc.js';

const FILES: ProtoFile[] = [
  {
    name: 'ping.proto',
    text: `syntax = "proto3";
package ping.v1;
message Ask { string text = 1; }
message Answer { string text = 1; }
service Ping {
  rpc Once(Ask) returns (Answer);
  rpc Many(Ask) returns (stream Answer);
}`,
  },
];

/** A long-lived AbortController whose 'abort' listeners are counted. */
function countedController(): { ctrl: AbortController; live: Set<unknown>; added: () => number } {
  const ctrl = new AbortController();
  const live = new Set<unknown>();
  let added = 0;
  const add = ctrl.signal.addEventListener.bind(ctrl.signal);
  const remove = ctrl.signal.removeEventListener.bind(ctrl.signal);
  ctrl.signal.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: AddEventListenerOptions | boolean) => {
    if (type === 'abort') (live.add(fn), added++);
    add(type, fn, o);
  }) as typeof ctrl.signal.addEventListener;
  ctrl.signal.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: EventListenerOptions | boolean) => {
    if (type === 'abort') live.delete(fn);
    remove(type, fn, o);
  }) as typeof ctrl.signal.removeEventListener;
  return { ctrl, live, added: () => added };
}

let mock: GrpcMockServer;
beforeAll(async () => {
  mock = await startGrpcMockServer(FILES, { listLength: 2 });
});
afterAll(() => mock.close());

describe('the caller of a gRPC load test', () => {
  for (const method of ['ping.v1.Ping/Once', 'ping.v1.Ping/Many']) {
    it(`${method}: 25 calls on one signal leave no listener behind`, async () => {
      const caller = await prepareGrpcCall({ target: mock.address, method, protoFiles: FILES, message: '{"text":"hi"}', timeoutMs: 5000 });
      const { ctrl, live, added } = countedController();
      try {
        for (let i = 0; i < 25; i++) expect((await caller.call(ctrl.signal)).code).toBe(0);
        expect(added()).toBe(25);
        expect(live.size).toBe(0);
      } finally {
        caller.close();
      }
    });
  }

  it('a call under way is still cancelled by the signal', async () => {
    const caller = await prepareGrpcCall({ target: '127.0.0.1:9', method: 'ping.v1.Ping/Once', protoFiles: FILES, message: '{}', timeoutMs: 5000 });
    const ctrl = new AbortController();
    const pending = caller.call(ctrl.signal);
    ctrl.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    caller.close();
  });
});
