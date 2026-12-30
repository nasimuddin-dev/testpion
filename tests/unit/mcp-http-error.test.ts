import { describe, expect, it } from 'vitest';
import { normalizeError } from '../../packages/core/src/index.js';

// An MCP server that answers a call with an HTTP error: the person reads what the server says, not the JSON it came in.
const failed = (status: number, text: string, statusText = '') => normalizeError(Object.assign(new Error(`Error POSTing to endpoint: ${text}`), { name: 'SdkHttpError', code: 'CLIENT_HTTP_NOT_IMPLEMENTED', data: { status, statusText, text } }));

describe('an MCP call answered with an HTTP error', () => {
  it('says the message of the server and of the service behind it, with the status; the answer is in the details', () => {
    const answer = { jsonrpc: '2.0', id: 5, error: { code: '-32500', message: 'Error calling tool createUser: 500 Internal Server Error', data: { error: { code: 500, message: 'There was an error processing your request.' }, status: 500 } } };
    const e = failed(500, JSON.stringify(answer), 'Internal Server Error');
    expect(e).toMatchObject({ kind: 'ProtocolError', what: 'Error calling tool createUser: 500 Internal Server Error', why: 'The MCP server answered with HTTP 500 Internal Server Error. It adds: There was an error processing your request.', details: { status: 500, answer } });
    expect(JSON.stringify(e)).not.toContain('CLIENT_HTTP_NOT_IMPLEMENTED');
  });
  it('a plain text, a page of HTML, no body, and a very long text', () => {
    expect(failed(429, 'Too many calls').what).toBe('Too many calls');
    expect(failed(502, '<html><body>Bad gateway</body></html>', 'Bad Gateway').what).toBe('The MCP server answered with HTTP 502 Bad Gateway');
    expect(failed(500, 'null').what).toBe('The MCP server answered with HTTP 500');
    expect(failed(500, '{"error":"no such tool"}').what).toBe('no such tool');
    expect(failed(500, '[1,2]').what).toBe('The MCP server answered with HTTP 500');
    expect(failed(500, 'x'.repeat(5000)).what.length).toBeLessThan(700);
    expect(normalizeError(new Error('Error POSTing to endpoint (HTTP 404): Not Found'))).toMatchObject({ what: 'Not Found', details: { status: 404 } });
    expect(failed(401, 'Unauthorized').suggestions[0]).toMatch(/sign-in/);
  });
});
