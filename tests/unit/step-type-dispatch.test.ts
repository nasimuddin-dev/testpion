// A written step type reaches the step it names: `type: kafka` is the kafka step when it says produce / consume or names
// its brokers, and the realtime test over kafka:// when it has send / subscribe; aliases (jms, rabbitmq …) pass lint.
import { describe, expect, it } from 'vitest';
import { lintTestFile, loadTestsFromFile } from '../../packages/core/src/index.js';

const load = async (text: string) => {
  const out = [];
  for await (const t of loadTestsFromFile('steps.yaml', text)) out.push(t as unknown as Record<string, unknown>);
  return out;
};
const errors = (text: string) => lintTestFile(text, { file: 'steps.yaml' }).filter((p) => p.severity === 'error' || p.severity === 'warning');

describe('type: kafka', () => {
  const step = `tests:
  - name: Produce an order
    type: kafka
    brokers: "{{kafkaHost}}:9092"
    produce: { topic: orders, key: o-1, value: { id: 1 } }
  - name: Read it back
    type: kafka
    url: kafka://broker:9092
    consume: { topic: orders, messages: 1 }
`;
  const realtime = `defaults:
  type: kafka
  url: kafka://127.0.0.1:4017
tests:
  - name: History
    subscribe:
      - { topic: clinic.events, fromBeginning: true }
  - name: Booked
    subscribe: [appointments]
    send:
      - { topic: appointments, key: pet-3, value: { type: booked } }
`;

  it('with produce / consume or brokers is the kafka step, read by its own reader', async () => {
    const [produce, consume] = await load(step);
    expect(produce).toMatchObject({ type: 'kafka', brokers: ['{{kafkaHost}}:9092'], produce: { topic: 'orders' } });
    expect(consume).toMatchObject({ type: 'kafka', brokers: ['kafka://broker:9092'], consume: { topic: 'orders' } });
    expect(errors(step)).toEqual([]);
  });

  it('with send / subscribe stays the realtime test over kafka://', async () => {
    const [history, booked] = await load(realtime);
    expect(history).toMatchObject({ type: 'websocket', mode: 'kafka', url: 'kafka://127.0.0.1:4017' });
    expect(booked).toMatchObject({ type: 'websocket', mode: 'kafka' });
    expect((booked!.send as unknown[]).length).toBe(1);
    expect(errors(realtime)).toEqual([]);
  });
});

describe('aliases of step types', () => {
  it('pass lint as the type they name, with that type keys', () => {
    const text = `tests:
  - name: A JMS queue
    type: jms
    url: stomp://broker:61613
    send: { destination: /queue/orders, body: hello }
  - name: Rabbit
    type: rabbitmq
    url: amqp://broker:5672
    publish: { routingKey: orders, body: hello }
`;
    expect(errors(text)).toEqual([]);
    expect(lintTestFile(text.replace('destination:', 'destinaton:'), { file: 'steps.yaml' }).length).toBeGreaterThan(0);
  });

  it('an unknown type names the step types there are', async () => {
    await expect(load('tests:\n  - name: x\n    type: kafak\n')).rejects.toMatchObject({ suggestions: [expect.stringMatching(/kafka.*ldap|ldap.*kafka/)] });
  });
});
