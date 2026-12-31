import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectionSavedItems, collectionToAsyncApi, collectionToHttpFile, collectionToPact, collectionToTestCode, isTestCodeFormat, type Collection } from '@testpion/core';
import { yellow, findWorkspaceUp, withWorkspace } from '../shared.js';

/** `testpion export` formats written as one text file: .http (REST Client, JetBrains) and AsyncAPI (the connections). */
export async function exportTextFormat(format: string, c: Collection, o: { workspace?: string; out?: string; consumer?: string; provider?: string }): Promise<boolean> {
  let text: string;
  let notes: string[];
  // the gRPC calls and connections live beside the collection in its workspace
  const savedItems = async () => {
    const ws = o.workspace ?? findWorkspaceUp(process.cwd());
    return ws ? await withWorkspace(ws, (store) => collectionSavedItems(store, c.id)) : undefined;
  };
  if (format === 'http') ({ text, notes } = collectionToHttpFile(c, await savedItems()));
  else if (format === 'pact') ({ text, notes } = collectionToPact(c, o));
  else if (isTestCodeFormat(format)) ({ text, notes } = collectionToTestCode(c, format));
  else if (format === 'asyncapi') {
    const items: Parameters<typeof collectionToAsyncApi>[1] = (await savedItems())?.websocket ?? [];
    ({ text, notes } = collectionToAsyncApi(c, items));
  } else return false;
  for (const n of notes) console.error(yellow(isTestCodeFormat(format) ? `note: ${n}` : `not exported: ${n}`));
  if (o.out) writeFileSync(resolve(o.out), text);
  else process.stdout.write(text);
  return true;
}
