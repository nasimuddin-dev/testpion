import type { BodyConfig } from '../model/types.js';

/** The kinds of body a test file can name; an object without one of them as its `type` is the JSON to send. */
const BODY_TYPES = ['none', 'json', 'xml', 'text', 'html', 'form-urlencoded', 'multipart', 'binary'];

/** Whether a test file's `body` describes a body (`{ type: text, content: … }`) rather than being the JSON itself. */
export const isBodyConfig = (v: unknown): v is BodyConfig => typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string' && BODY_TYPES.includes((v as { type: string }).type);

/** JSON to write as a test file's `body`: as it is, unless it would be read as a description of a body (`{ type: "text", … }`). */
export const jsonBody = (v: unknown): unknown => (isBodyConfig(v) ? { type: 'json', content: JSON.stringify(v, null, 2) } : v);
