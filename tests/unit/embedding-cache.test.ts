import { beforeEach, describe, expect, it } from 'vitest';
import { forgetEmbeddings, guardedEmbed } from '../../packages/core/src/eval/ai-guard.js';

// A text embedded already is not sent again (eval/ai-guard.ts), per model and provider settings.
let sent: string[][] = [];
const providers = (id: string) => {
  const p = { config: { id, name: id, kind: 'mock' }, embed: (texts: string[]) => (sent.push(texts), Promise.resolve(texts.map((t) => [t.length, id.length]))) };
  return { get: () => p, find: () => p.config } as never;
};
const embed = (texts: string[], id = 'a', model = 'm') => guardedEmbed({ providers: providers(id), provider: id, model, texts, task: 't' }).then((r) => r.vectors);
beforeEach(() => {
  sent = [];
  forgetEmbeddings();
});

describe('embeddings asked for once', () => {
  it('sends only what is new, each text once, and answers in the order asked', async () => {
    expect(await embed(['one', 'three', 'one'])).toEqual([
      [3, 1],
      [5, 1],
      [3, 1],
    ]);
    expect(await embed(['three', 'seventy', 'one'])).toEqual([
      [5, 1],
      [7, 1],
      [3, 1],
    ]);
    expect(await embed(['one'])).toEqual([[3, 1]]);
    expect(sent).toEqual([['one', 'three'], ['seventy']]);
  });
  it('another model or provider is another vector', async () => {
    await embed(['one']);
    await embed(['one'], 'a', 'other');
    expect(await embed(['one'], 'bb')).toEqual([[3, 2]]);
    expect(sent).toHaveLength(3);
  });
});
