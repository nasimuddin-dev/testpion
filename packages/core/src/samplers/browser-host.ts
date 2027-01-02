/**
 * The browser of the browser steps: the Edge, Chrome or Chromium that is installed, started without a window and with a
 * profile of its own that is deleted afterwards (nobody's cookies, history or sign-ins). It is driven over a pair of pipes,
 * so no port is open for other programs. One browser per run, started by the first browser step; every page is in a private
 * context of its own.
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { spawnChecked } from '../net/process.js';
import { ApsError } from '../errors.js';

type ChildProcess = ReturnType<typeof spawnChecked>;

type Params = Record<string, unknown>;
type Listener = (method: string, params: Params) => void;

/** The browser to use: TESTPION_BROWSER (its path), else what is installed. */
export function findBrowser(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.TESTPION_BROWSER?.trim()) return env.TESTPION_BROWSER.trim();
  const at: string[] = [];
  if (process.platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter((x): x is string => !!x);
    for (const exe of ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe', 'Chromium/Application/chrome.exe']) for (const r of roots) at.push(join(r, exe));
  } else if (process.platform === 'darwin') {
    for (const a of ['Google Chrome', 'Microsoft Edge', 'Chromium']) at.push(`/Applications/${a}.app/Contents/MacOS/${a}`);
  } else
    for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable'])
      at.push(`/usr/bin/${n}`, `/usr/local/bin/${n}`, `/snap/bin/${n}`);
  return at.find((p) => existsSync(p));
}

/** One running browser: commands and events, as JSON messages that end with a zero byte. */
class Browser {
  private next = 1;
  private waiting = new Map<number, { method: string; session?: string; resolve(v: Params): void; reject(e: Error): void }>(); // bounded: the commands on their way
  private listeners = new Map<string, Listener>(); // bounded: one per open page, taken off when it closes
  /** Tabs a page opened itself, by the tab that opened them. */
  readonly opened = new Map<string, string>(); // bounded: tabs not followed yet; dropped with their page
  /** Tabs that were closed (a sign-in window that closes itself): whoever was in one goes back. */
  readonly closedTabs = new Set<string>(); // bounded: one per tab closed in the life of one browser
  ended?: string;
  /** What happens to tabs (created, changed, closed), for the recorder. */
  onTarget?: (method: string, params: Params) => void;
  private errors = '';
  /** Resolves when the browser has ended, by itself or closed. */
  readonly exited: Promise<void>;

  constructor(
    private child: ChildProcess,
    private profile: string,
  ) {
    const out = child.stdio[4] as Readable;
    let rest: Buffer[] = [];
    out.on('data', (d: Buffer) => {
      for (let from = 0; ;) {
        const end = d.indexOf(0, from);
        if (end < 0) return void rest.push(d.subarray(from));
        const text = Buffer.concat([...rest, d.subarray(from, end)]).toString('utf8');
        rest = [];
        from = end + 1;
        this.take(text);
      }
    });
    child.stderr?.on('data', (d: Buffer) => (this.errors = (this.errors + d.toString()).slice(-2000)));
    const end = (why: string) => {
      this.ended ??= why;
      for (const w of this.waiting.values()) w.reject(this.gone());
      this.waiting.clear();
    };
    out.on('error', () => undefined);
    (child.stdio[3] as Writable).on('error', () => undefined);
    this.exited = new Promise((r) => {
      child.once('error', (e) => (end(e.message), r()));
      child.once('exit', (code) => (end(`it ended with code ${code}. ${this.errors.trim().split('\n').slice(-3).join(' ')}`.trim()), r()));
    });
  }

  gone(): ApsError {
    const root = /no-sandbox/i.test(this.errors);
    return new ApsError('NetworkError', 'The browser is not running', {
      why: this.ended ?? 'It was closed.',
      suggestions: root ? ['A browser does not run as root: run the tests as another user.'] : ['Name another browser with the environment variable TESTPION_BROWSER (its full path).'],
    });
  }

  private take(text: string): void {
    let m: { id?: number; method?: string; params?: Params; result?: Params; error?: { message: string }; sessionId?: string };
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.id !== undefined) {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.reject(new Error(m.error.message));
      else w?.resolve(m.result ?? {});
      return;
    }
    const info = m.params?.targetInfo as { targetId: string; type: string; openerId?: string } | undefined;
    if (m.method === 'Target.targetCreated' && info?.type === 'page' && info.openerId) this.opened.set(info.openerId, info.targetId);
    if (m.method === 'Target.detachedFromTarget') this.left(String(m.params?.sessionId));
    if (m.method === 'Target.targetDestroyed') this.closedTabs.add(String(m.params?.targetId));
    if (m.sessionId) this.listeners.get(m.sessionId)?.(m.method ?? '', m.params ?? {});
    else if (m.method?.startsWith('Target.')) this.onTarget?.(m.method, m.params ?? {});
  }

  send(method: string, params: Params = {}, sessionId?: string): Promise<Params> {
    if (this.ended) return Promise.reject(this.gone());
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { method, session: sessionId, resolve, reject });
      (this.child.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  /** A tab went away with commands on their way, which may never be answered: a click or a key that closed it is done. */
  private left(session: string): void {
    for (const [id, w] of this.waiting) {
      if (w.session !== session) continue;
      this.waiting.delete(id);
      if (w.method.startsWith('Input.')) w.resolve({});
      else w.reject(new Error('The tab was closed'));
    }
  }

  listen(sessionId: string, l: Listener): () => void {
    this.listeners.set(sessionId, l);
    return () => void this.listeners.delete(sessionId);
  }

  async close(): Promise<void> {
    void this.send('Browser.close').catch(() => undefined);
    const late = setTimeout(() => this.child.kill('SIGKILL'), 3000);
    await this.exited;
    clearTimeout(late);
    // (its helper processes let go of the files a moment later)
    await rm(this.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  }
}
export type { Browser };

/** Start the installed browser with a profile of its own; `headed` opens a window a person works in (the recorder). */
export async function startBrowser(headed = false): Promise<Browser> {
  const file = findBrowser();
  if (!file || !existsSync(file))
    throw new ApsError('ConfigurationError', file ? `There is no browser at ${file} (TESTPION_BROWSER)` : 'No browser was found for the browser step', {
      why: 'A browser step uses the Chrome, Edge or Chromium that is installed; TestPion brings none.',
      suggestions: ['Install one of them, or give the path of another Chromium browser in the environment variable TESTPION_BROWSER.'],
    });
  const profile = mkdtempSync(join(tmpdir(), 'testpion-browser-'));
  const child = spawnChecked(
    'browser step',
    file,
    [
      ...(headed ? [] : ['--headless=new', '--mute-audio', '--hide-scrollbars']),
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--disable-features=Translate,MediaRouter,OptimizationHints,msEdgeFirstRunExperience',
      '--metrics-recording-only',
      '--password-store=basic',
      '--use-mock-keychain',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  const b = new Browser(child, profile);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      b.send('Target.setDiscoverTargets', { discover: true }),
      new Promise((_, no) => (timer = setTimeout(() => no(new ApsError('TimeoutError', 'The browser did not start in 30 s', { why: file })), 30_000))),
    ]);
  } catch (e) {
    child.kill('SIGKILL');
    await b.close();
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return b;
}

/** What a named session keeps between steps; anything with a close. */
export interface Closable {
  close(): Promise<void>;
}

/** The browser of one run and the sessions its steps keep open. */
export class BrowserHost<S extends Closable = Closable> {
  private browser?: Promise<Browser>;
  /** Sessions kept under a name (`session:`), each used by one step at a time. */
  readonly kept = new Map<string, { page: S; busy: Promise<unknown> }>(); // bounded: MAX_SESSIONS, refused beyond; emptied by close

  get(): Promise<Browser> {
    const b = (this.browser ??= startBrowser());
    // one that did not start, or ended meanwhile, is started again by the next step
    return b.then(
      (x) => {
        if (!x.ended) return x;
        if (this.browser === b) this.browser = undefined;
        void x.close();
        return this.get();
      },
      (e) => {
        if (this.browser === b) this.browser = undefined;
        throw e;
      },
    );
  }

  async close(): Promise<void> {
    this.kept.clear();
    const b = this.browser;
    this.browser = undefined;
    await b?.then((x) => x.close()).catch(() => undefined);
  }
}
