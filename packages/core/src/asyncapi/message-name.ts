import { decodePart } from '../util/json-ref.js';

type Json = Record<string, any>;

/** What a message calls itself, else its key in the document: that of the channel (3.x), or the one its reference ends with. */
export function messageName(m0: unknown, m: Json | undefined, key?: string): string | undefined {
  const ref = (m0 as Json | undefined)?.$ref;
  const own = m?.name ?? m?.title ?? m?.messageId ?? key ?? (typeof ref === 'string' ? decodePart(ref.split('/').pop()!.replace(/~1/g, '/').replace(/~0/g, '~')) : undefined);
  return own === undefined ? undefined : String(own);
}
