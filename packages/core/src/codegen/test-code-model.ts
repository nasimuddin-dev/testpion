/** What the test-code writers are given: the requests, their checks and the variables they use. */
export const TEST_CODE_FORMATS = ['k6', 'playwright', 'pytest'] as const;
export type TestCodeFormat = (typeof TEST_CODE_FORMATS)[number];
export const isTestCodeFormat = (f: string): f is TestCodeFormat => (TEST_CODE_FORMATS as readonly string[]).includes(f);

export type CodeCheck =
  /** `codes`: one status, or a pattern the status matches as text. */
  | { kind: 'status'; label: string; code?: number; pattern?: string }
  | { kind: 'latency'; label: string; max: number }
  | { kind: 'exists'; label: string; path: Array<string | number> }
  | { kind: 'equals'; label: string; path: Array<string | number>; expected: string | number | boolean | null }
  | { kind: 'contains'; label: string; text: string }
  | { kind: 'header'; label: string; name: string; text?: string };

export interface CodeRequest {
  name: string;
  method: string;
  /** May hold `{{variables}}`, like every text here. */
  url: string;
  params: Array<[string, string]>;
  headers: Array<[string, string]>;
  basic?: [string, string];
  body?:
    | { kind: 'text'; text: string }
    | { kind: 'form'; fields: Array<[string, string]> }
    | { kind: 'multipart'; fields: Array<{ key: string; value: string; file?: boolean }> }
    | { kind: 'file'; path: string };
  noRedirect?: boolean;
  checks: CodeCheck[];
  /** What the test does not do that the request in TestPion does: comments in the code. */
  left: string[];
}

export interface CodeVariable {
  name: string;
  /** Undefined: the environment has to give it (a secret, or a value that is only in an environment). */
  value?: string;
}

const VARIABLE = /\{\{\s*([\w.$-]+)\s*\}\}/g;
/** The dynamic variables the generated files can make themselves. */
export const DYNAMIC = ['$guid', '$randomUUID', '$timestamp', '$isoTimestamp', '$randomInt'];

export const envName = (name: string) => `TP_${name.replace(/\W/g, '_')}`;

/** The variables the requests use, and those their values use, each once. */
export function variablesOf(requests: CodeRequest[], valueOf: (name: string) => string | undefined): CodeVariable[] {
  const out = new Map<string, CodeVariable>();
  const scan = (text: string) => {
    for (const m of text.matchAll(VARIABLE)) {
      const name = m[1]!;
      if (out.has(name) || DYNAMIC.includes(name)) continue;
      const value = valueOf(name);
      out.set(name, { name, ...(value !== undefined ? { value } : {}) });
      if (value) scan(value);
    }
  };
  // (as JSON: every text of a request, wherever it is)
  scan(JSON.stringify(requests));
  return [...out.values()];
}
