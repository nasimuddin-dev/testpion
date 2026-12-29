import { describe, expect, it } from 'vitest';
import { asyncApiOutline } from '../../packages/core/src/asyncapi/outline.js';
import { readAsyncApi } from '../../packages/core/src/import/asyncapi.js';
import { checkAsyncApiMessages } from '../../packages/core/src/asyncapi/contract.js';

/** Faults found when the AsyncAPI preview and check were reviewed (2026-12-29). */
const v2 = {
  asyncapi: '2.6.0',
  info: { title: 'E', version: '1' },
  channels: {
    orders: {
      publish: { message: { oneOf: [{ payload: { type: 'object', required: ['a'], properties: { a: { type: 'number' } } } }, { payload: { type: 'string' } }, { $ref: '#/components/messages/Paid' }] } },
      subscribe: { message: { $ref: '#/components/messages/Paid' } },
    },
  },
  components: { messages: { Paid: { payload: { type: 'boolean' } } } },
};
const v3 = {
  asyncapi: '3.0.0',
  info: { title: 'E', version: '1' },
  channels: { 'user/signedup': { address: 'user/signedup', messages: { SignedUp: { payload: { type: 'string' } }, Left: { payload: { type: 'number' } } } } },
  operations: { on: { action: 'receive', channel: { $ref: '#/channels/user~1signedup' } } },
};

describe('the outline of an AsyncAPI document', () => {
  it('has every message, those without a name too, and one that goes both ways once', () => {
    const [ch] = asyncApiOutline(JSON.stringify(v2)).channels;
    expect(ch!.messages.map((m) => [m.name, m.payload])).toEqual([['Message 1', expect.any(String)], ['Message 2', 'string'], ['Paid', 'boolean']]);
    expect(ch!.actions).toEqual(['receive', 'send']);
  });
  it('knows a channel with a / in its id, and messages by their key', () => {
    const [ch] = asyncApiOutline(JSON.stringify(v3)).channels;
    expect(ch).toMatchObject({ actions: ['receive'], messages: [{ name: 'SignedUp' }, { name: 'Left' }] });
  });
});

it('the asyncapi check names the messages the same way', () => {
  expect(checkAsyncApiMessages(v3, [{ topic: 'user/signedup', data: true }]).problems[0]).toMatch(/SignedUp: .* \| Left: /);
  expect(checkAsyncApiMessages(v2, [{ topic: 'orders', data: 'x' }]).passed).toBe(true);
});

it('an import takes the messages of a channel with a / in its id along, by their key', () => {
  const doc = { ...v3, servers: { main: { host: 'broker:9092', protocol: 'kafka' } } };
  expect(readAsyncApi(JSON.stringify(doc)).channels[0]!.send.map((m) => m.name)).toEqual(['SignedUp', 'Left']);
  const listed = { ...doc, operations: { on: { ...v3.operations.on, messages: [{ $ref: '#/channels/user~1signedup/messages/Left' }] } } };
  expect(readAsyncApi(JSON.stringify(listed)).channels[0]!.send.map((m) => m.name)).toEqual(['Left']);
});
