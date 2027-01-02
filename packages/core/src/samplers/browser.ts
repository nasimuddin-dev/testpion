/**
 * The browser step: does something in a real browser, as a person would, and reads what the page then shows. For the part of an
 * API test that only a page can do: a sign-in form that gives the code, a checkout page after the order was made over the API.
 *
 *   - name: Sign in on the page
 *     type: browser
 *     url: "{{baseUrl}}/login"
 *     do:
 *       - fill: { Email: "{{user}}", Password: "{{password}}" }
 *       - click: Sign in
 *       - waitFor: Welcome back
 *     read: { name: "#user-name", orders: { from: ".order", what: count } }
 *     extract: { userName: $.read.name }
 *     assertions: [{ type: equals, path: $.read.orders, expected: 3 }]
 *
 * A field is named by its label (or placeholder, or name), a button or link by its text; `#id`, `.class`, `[attribute]` and
 * `css=…` are CSS selectors, `testid=…` is a data-testid, `text=…` any text of the page. Every action waits until its element
 * is there, shown, still, enabled and uncovered, so there is nothing to sleep for. The clicks and keys are the browser's own.
 *
 * The answer: `{ url, title, text, read, errors, dialogs }`; `status` is that of the last page loaded. Each step starts in a new
 * private window; steps with the same `session:` go on in one.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { ApsError } from '../errors.js';
import type { TestBase } from '../model/types.js';
import { getNetworkPolicy } from '../net/policy.js';
import type { Sampler } from '../runner/samplers.js';
import { BrowserHost, type Browser, type Closable } from './browser-host.js';
import { isInside } from '../storage/fsutil.js';
import { PAGE_SCRIPT } from './browser-page-script.js';

const ACTIONS = ['goto', 'click', 'fill', 'select', 'check', 'uncheck', 'upload', 'press', 'hover', 'waitFor', 'waitForGone', 'waitForUrl', 'back', 'reload'] as const;
type ActionName = (typeof ACTIONS)[number];
type Action = { name: ActionName; value: string | Record<string, string> };
interface Read {
  from: string;
  /** text (default): the first one's text or value; all: a list of them; count: how many are shown. */
  what?: 'text' | 'all' | 'count';
  attribute?: string;
}
export interface BrowserTest extends Omit<TestBase, 'type'> {
  type: 'browser';
  url?: string;
  do?: Action[];
  read?: Record<string, Read>;
  session?: string;
  viewport?: { width: number; height: number };
  /** Take a self-signed certificate. */
  insecure?: boolean;
  /** Keep a picture of the page at the end (one is always kept when an action fails). */
  screenshot?: boolean;
  /** How alert, confirm and prompt windows are answered (default accept). */
  dialogs?: 'accept' | 'dismiss';
}

const MAX_SESSIONS = 100;
const MAX_NOTES = 50;
const KEEP_PICTURES = 50;
const PICTURES = ['reports', 'browser'];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Keys that are no character: their code, for the page's key handlers. */
const KEYS: Record<string, [code: string, vk: number, text?: string]> = {
  Enter: ['Enter', 13, '\r'],
  Tab: ['Tab', 9],
  Escape: ['Escape', 27],
  Backspace: ['Backspace', 8],
  Delete: ['Delete', 46],
  Space: ['Space', 32, ' '],
  ArrowLeft: ['ArrowLeft', 37],
  ArrowUp: ['ArrowUp', 38],
  ArrowRight: ['ArrowRight', 39],
  ArrowDown: ['ArrowDown', 40],
  Home: ['Home', 36],
  End: ['End', 35],
  PageUp: ['PageUp', 33],
  PageDown: ['PageDown', 34],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, [`F${i + 1}`, 112 + i] as [string, number]])),
};
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** `Control+A` as its modifiers and its key; undefined for a key there is none of. */
export function keyOf(text: string): { modifiers: number; key: string; code: string; vk: number; text?: string } | undefined {
  const parts = text === '+' ? ['+'] : text.replace(/\+\+$/, '+Plus').split('+');
  const last = parts.pop()!;
  let modifiers = 0;
  for (const p of parts) {
    if (!MODIFIERS[p]) return undefined;
    modifiers |= MODIFIERS[p];
  }
  const typed = (modifiers & ~MODIFIERS.Shift!) === 0;
  const known = Object.hasOwn(KEYS, last) ? KEYS[last] : undefined;
  if (known) return { modifiers, key: last === 'Space' ? ' ' : last, code: known[0], vk: known[1], ...(typed && known[2] ? { text: known[2] } : {}) };
  const c = last === 'Plus' ? '+' : last;
  if ([...c].length !== 1) return undefined;
  const code = /[a-z]/i.test(c) ? `Key${c.toUpperCase()}` : /\d/.test(c) ? `Digit${c}` : '';
  return { modifiers, key: c, code, vk: code ? c.toUpperCase().charCodeAt(0) : 0, ...(typed ? { text: c } : {}) };
}

/** A page in a private context, with its events followed (exported for tests). */
export class Page implements Closable {
  private world?: number;
  private frame = '';
  private off: () => void = () => undefined;
  private sessionId = '';
  private target = '';
  /** The tabs this one was opened from: where to go on when it closes. */
  private openers: string[] = []; // bounded: as deep as a page opens tabs from tabs
  loading = false;
  /** What the page last said about loading since `goto` asked it to open an address. */
  private heard?: boolean;
  /** The page is a document of a server (its status), not the empty one it started with. */
  status = 0;
  headers: Array<[string, string]> = [];
  errors: string[] = [];
  dialogs: string[] = [];
  answer: 'accept' | 'dismiss' = 'accept';
  private setup: { insecure?: boolean; viewport?: { width: number; height: number } } = {};
  /** The document that is loading now; a failed one says why. */
  failed?: string;

  private constructor(
    private browser: Browser,
    private context: string,
  ) {}

  static async open(browser: Browser): Promise<Page> {
    const { browserContextId } = (await browser.send('Target.createBrowserContext', { disposeOnDetach: true })) as { browserContextId: string };
    const p = new Page(browser, browserContextId);
    try {
      await browser.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId });
      const { targetId } = (await browser.send('Target.createTarget', { url: 'about:blank', browserContextId })) as { targetId: string };
      await p.attach(targetId);
      return p;
    } catch (e) {
      await p.close();
      throw e;
    }
  }

  private async attach(targetId: string): Promise<void> {
    this.off();
    const { sessionId } = (await this.browser.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string };
    this.target = targetId;
    this.sessionId = sessionId;
    this.world = undefined;
    this.off = this.browser.listen(sessionId, (method, p) => this.event(method, p));
    const tree = (await this.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
    this.frame = tree.frameTree.frame.id;
    await Promise.all([this.send('Page.enable'), this.send('Runtime.enable'), this.send('Network.enable')]);
    await this.configure(this.setup);
  }

  async configure(o: { insecure?: boolean; viewport?: { width: number; height: number } }): Promise<void> {
    this.setup = o;
    const { width, height } = o.viewport ?? { width: 1280, height: 800 };
    await Promise.all([
      this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
      this.send('Security.setIgnoreCertificateErrors', { ignore: !!o.insecure }),
    ]);
  }

  private send(method: string, params?: Record<string, unknown>) {
    return this.browser.send(method, params, this.sessionId);
  }

  private event(method: string, p: Record<string, any>): void {
    if (method === 'Page.frameStartedLoading' && p.frameId === this.frame) this.loading = this.heard = true;
    else if (method === 'Page.frameStoppedLoading' && p.frameId === this.frame) this.loading = this.heard = false;
    else if (method === 'Page.frameNavigated' && !p.frame.parentId) {
      this.world = undefined;
      this.frame = p.frame.id;
    } else if (method === 'Network.responseReceived' && p.type === 'Document' && p.frameId === this.frame) {
      this.status = p.response.status;
      this.headers = Object.entries(p.response.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]);
    } else if (method === 'Network.loadingFailed' && p.type === 'Document' && !p.canceled) this.failed = p.errorText;
    else if (method === 'Runtime.exceptionThrown') this.note(p.exceptionDetails?.exception?.description?.split('\n')[0] ?? p.exceptionDetails?.text ?? 'an error');
    else if (method === 'Runtime.consoleAPICalled' && p.type === 'error')
      this.note((p.args as Array<{ value?: unknown; description?: string }>).map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? ''))).join(' '));
    else if (method === 'Page.javascriptDialogOpening') {
      if (this.dialogs.length < MAX_NOTES) this.dialogs.push(String(p.message).slice(0, 500));
      // (leaving a page that asks "are you sure" always goes on: nothing could follow otherwise)
      void this.send('Page.handleJavaScriptDialog', { accept: p.type === 'beforeunload' || this.answer === 'accept', ...(p.defaultPrompt ? { promptText: p.defaultPrompt } : {}) }).catch(
        () => undefined,
      );
    }
  }
  private note(text: string): void {
    if (this.errors.length < MAX_NOTES) this.errors.push(text.slice(0, 500));
  }

  /** Go on in the tab the page opened, as a person's browser does. */
  async follow(): Promise<void> {
    while (this.browser.closedTabs.has(this.target) && this.openers.length) await this.attach(this.openers.pop()!).catch(() => undefined);
    const next = this.browser.opened.get(this.target);
    if (!next) return;
    this.browser.opened.delete(this.target);
    const from = this.target;
    await this.attach(next).then(
      () => this.openers.push(from),
      () => undefined, // (closed again already: stay here)
    );
  }

  /** Call the page script; undefined while a page is being replaced by the next. */
  async ask<T>(call: string, ...args: unknown[]): Promise<T | undefined> {
    try {
      if (this.world === undefined) {
        const { executionContextId } = (await this.send('Page.createIsolatedWorld', { frameId: this.frame, worldName: 'testpion' })) as { executionContextId: number };
        await this.send('Runtime.evaluate', { expression: `globalThis.tp = ${PAGE_SCRIPT}; 0`, contextId: executionContextId });
        this.world = executionContextId;
      }
      const r = (await this.send('Runtime.evaluate', { expression: `tp.${call}(${args.map((a) => JSON.stringify(a) ?? 'undefined').join(',')})`, contextId: this.world, returnByValue: true })) as {
        result: { value?: T };
        exceptionDetails?: { exception?: { description?: string }; text?: string };
      };
      if (r.exceptionDetails) throw new PageError(r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text ?? 'the page answered with an error');
      return r.result.value;
    } catch (e) {
      if (e instanceof ApsError || e instanceof PageError) throw e;
      this.world = undefined; // the document went away under the question: it is asked again
      return undefined;
    }
  }

  async goto(url: string): Promise<void> {
    this.failed = undefined;
    // (set before the question: a quick page has stopped loading by the time its answer is read here)
    const before = this.loading;
    this.loading = true;
    this.heard = undefined;
    const r = (await this.send('Page.navigate', { url })) as { errorText?: string; loaderId?: string };
    if (r.errorText && r.errorText !== 'net::ERR_ABORTED')
      throw new ApsError('NetworkError', `The browser could not open ${url}: ${r.errorText.replace(/^net::/, '')}`, {
        suggestions: /CERT|SSL/.test(r.errorText) ? ['For a self-signed certificate of your own server: insecure: true.'] : ['Check that the address is reachable from this computer.'],
      });
    // (a jump inside the page loads nothing: what the page said meanwhile counts, else what was so before)
    if (!r.loaderId) this.loading = this.heard ?? before;
    this.world = undefined;
  }
  async history(back: boolean): Promise<boolean> {
    if (!back) {
      this.loading = true;
      await this.send('Page.reload');
      return true;
    }
    const h = (await this.send('Page.getNavigationHistory')) as { currentIndex: number; entries: Array<{ id: number }> };
    const to = h.entries[h.currentIndex - 1];
    if (!to || h.currentIndex <= 1) return false; // (the first entry is the empty page the window starts with)
    await this.send('Page.navigateToHistoryEntry', { entryId: to.id });
    return true;
  }

  async mouse(type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type, x, y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 }) });
  }
  async type(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
  }
  async press(k: NonNullable<ReturnType<typeof keyOf>>): Promise<void> {
    const same = { modifiers: k.modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk };
    await this.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...same, ...(k.text ? { text: k.text } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...same });
  }
  /** Give a file field its files, as choosing them in the window would. A text: why it cannot be done yet. */
  async upload(field: string, files: string[]): Promise<string | undefined> {
    await this.ask('page'); // (the script is in the page)
    if (this.world === undefined) return 'the page is being loaded';
    const r = (await this.send('Runtime.evaluate', { expression: `tp.fileField(${JSON.stringify(field)})`, contextId: this.world })) as { result: { objectId?: string; value?: string } };
    if (!r.result.objectId) return r.result.value ?? 'nothing on the page matches';
    await this.send('DOM.setFileInputFiles', { files, objectId: r.result.objectId });
  }

  async picture(): Promise<Buffer> {
    const { data } = (await this.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
    return Buffer.from(data, 'base64');
  }

  async close(): Promise<void> {
    this.off();
    this.browser.opened.delete(this.target);
    await this.browser.send('Target.disposeBrowserContext', { browserContextId: this.context }).catch(() => undefined);
  }
}
/** An error of the page script itself (a selector that is no selector). */
class PageError extends Error {}

/** The browser host of a run. */
export class BrowserSessions extends BrowserHost<Page> {}
/** For a step run outside an engine context. */
const shared = new BrowserSessions();

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const problem = (text: string, where: string) => new ApsError('ConfigurationError', `${text} ${where}`);
const isText = (v: unknown): v is string | number => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number';

function readAction(raw: unknown, where: string): Action {
  if (raw === 'back' || raw === 'reload') return { name: raw, value: '' };
  const keys = isMap(raw) ? Object.keys(raw) : [];
  if (!isMap(raw) || keys.length !== 1 || !ACTIONS.includes(keys[0] as ActionName))
    throw problem(`do: is a list with one action in each entry (${ACTIONS.join(', ')}), not ${JSON.stringify(raw)?.slice(0, 80)}`, where);
  const name = keys[0] as ActionName;
  const v = raw[name];
  if (name === 'fill' || name === 'select') {
    if (!isMap(v) || !Object.keys(v).length) throw problem(`${name}: is a map of fields and values: ${name}: { Email: "a@example.com" }`, where);
    const bad = Object.entries(v).find(([, x]) => x !== null && typeof x === 'object');
    if (bad) throw problem(`${name}: the value of "${bad[0]}" is a text`, where);
    return { name, value: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === null ? '' : String(x)])) };
  }
  if (name === 'upload') {
    const files = (x: unknown) => (Array.isArray(x) ? x : [x]);
    if (!isMap(v) || !Object.keys(v).length || Object.values(v).some((x) => !files(x).length || !files(x).every(isText)))
      throw problem('upload: is a map of file fields and files of the workspace: upload: { Attachment: files/report.pdf }', where);
    // (several files of one field: one a line)
    return { name, value: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, files(x).join('\n')])) };
  }
  if (name === 'back' || name === 'reload') return { name, value: '' };
  if (!isText(v))
    throw problem(
      `${name}: needs ${name === 'goto' || name === 'waitForUrl' ? 'an address' : name === 'press' ? 'a key, such as Enter or Control+A' : 'the text, label or selector of an element'}`,
      where,
    );
  if (name === 'press' && !/\{\{/.test(String(v)) && !keyOf(String(v))) throw problem(`press: there is no key "${String(v)}" (Enter, Tab, Escape, ArrowDown, F5, a, Control+A …)`, where);
  return { name, value: String(v) };
}

/** The file an upload names: one of the workspace, never one outside it (a shared flow must not send files of this computer). */
function workspaceUpload(root: string | undefined, file: string, what: string): string {
  if (!root) throw new ApsError('ConfigurationError', `${what}: files are uploaded from a workspace, and there is none`);
  const abs = resolve(root, file);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new ApsError('ConfigurationError', `${what}: there is no file "${file}" in the workspace`);
  if (isAbsolute(file) || !isInside(realpathSync(root), realpathSync(abs))) throw new ApsError('ConfigurationError', `${what}: "${file}" is not a file of the workspace`, { suggestions: ['Copy it into the workspace and name it by its path there, such as files/report.pdf.'] });
  return abs;
}

/** What an action does, for messages and the trace; the values typed into fields are not in it. */
const said = (a: Action) =>
  typeof a.value === 'string'
    ? `${a.name}${a.value ? ` "${a.value}"` : ''}`
    : `${a.name} ${Object.keys(a.value)
        .map((k) => `"${k}"`)
        .join(', ')}`;

/** A page asks for what it likes, from this computer: not on a server that keeps its users from its own network and programs. */
export function assertBrowserAllowed(message: string): void {
  const policy = getNetworkPolicy();
  if (!policy.allowProcesses || policy.blockPrivateNetworks || policy.allowLocalFiles === false)
    throw new ApsError('ConfigurationError', message, {
      why: 'It may not start programs, or its users may not reach its network, and a page could do both.',
      suggestions: ['Use the desktop app, the command line or your pipeline.'],
    });
}

const sampler: Pick<Sampler, 'type' | 'summary' | 'read'> & {
  run(test: BrowserTest, ...rest: Parameters<Sampler['run']> extends [unknown, ...infer R] ? R : never): ReturnType<Sampler['run']>;
  production(test: BrowserTest): { action: string; changesData: boolean };
  targets(test: BrowserTest, resolve: (t: string) => string): string[];
} = {
  type: 'browser',
  summary: 'browser (do something on a page in the installed Chrome or Edge, and read what it shows)',
  read(raw, where) {
    const out: Record<string, unknown> = {};
    if (raw.url !== undefined && raw.url !== null) {
      if (!isText(raw.url)) throw problem('url: is the address of the page', where);
      out.url = String(raw.url).trim();
    }
    if (raw.do !== undefined && raw.do !== null) {
      if (!Array.isArray(raw.do)) throw problem(`do: is a list of actions (${ACTIONS.join(', ')})`, where);
      out.do = raw.do.map((a) => readAction(a, where));
    }
    if (raw.session !== undefined && raw.session !== null && raw.session !== '') out.session = String(raw.session);
    if (!out.url && !out.session && (out.do as Action[] | undefined)?.[0]?.name !== 'goto')
      throw problem('A browser step needs url: the page to open, or session: the name of a window a step before it opened', where);
    if (raw.read !== undefined && raw.read !== null) {
      if (!isMap(raw.read)) throw problem('read: is a map of names and elements: read: { total: "#total" }', where);
      out.read = Object.fromEntries(
        Object.entries(raw.read).map(([k, v]) => {
          if (isText(v)) return [k, { from: String(v) }];
          if (!isMap(v) || !isText(v.from)) throw problem(`read.${k} is the element to read, or { from, what: text | all | count, attribute }`, where);
          const other = Object.keys(v).filter((x) => !['from', 'what', 'attribute'].includes(x));
          if (other.length) throw problem(`read.${k} has from, what, attribute, not ${other.join(', ')}`, where);
          if (v.what !== undefined && !['text', 'all', 'count'].includes(String(v.what))) throw problem(`read.${k}.what is text, all or count, not "${String(v.what)}"`, where);
          return [k, { from: String(v.from), ...(v.what ? { what: v.what } : {}), ...(v.attribute ? { attribute: String(v.attribute) } : {}) }];
        }),
      );
    }
    if (raw.viewport !== undefined && raw.viewport !== null) {
      const m = isMap(raw.viewport) ? [raw.viewport.width, raw.viewport.height] : String(raw.viewport).split(/[x×]/);
      const [width, height] = m.map(Number);
      if (!(width! >= 100 && width! <= 8000 && height! >= 100 && height! <= 8000)) throw problem('viewport: is the size of the window: 1280x800, or { width, height }', where);
      out.viewport = { width, height };
    }
    if (raw.dialogs !== undefined && raw.dialogs !== null) {
      if (raw.dialogs !== 'accept' && raw.dialogs !== 'dismiss') throw problem('dialogs: is accept (default) or dismiss', where);
      out.dialogs = raw.dialogs;
    }
    for (const k of ['insecure', 'screenshot']) if (raw[k] === true) out[k] = true;
    return out;
  },
  async run(test, scope, svc, span, signal) {
    assertBrowserAllowed('Browser steps do not run on this server');
    const host = svc.browsers ?? shared;
    const t0 = performance.now();
    const limit = test.timeoutMs ?? svc.defaultTimeoutMs;
    // a little under the step's own limit, so that what was missing is said instead of "timed out"
    const until = t0 + Math.max(200, limit - Math.min(2000, limit / 4));
    const name = test.session && scope.resolve(test.session);
    let release: () => void = () => undefined;
    let page: Page;
    const running = () => {
      if (signal.aborted) throw new ApsError('CancelledError', 'Cancelled');
    };
    if (name) {
      // one step at a time in a window: the next one waits for it
      let slot = host.kept.get(name);
      if (!slot) {
        if (!test.url && test.do?.[0]?.name !== 'goto')
          throw new ApsError('ConfigurationError', `No step of this run opened the browser session "${name}"`, { suggestions: ['Give the first step of the session the url: of its page.'] });
        if (host.kept.size >= MAX_SESSIONS)
          throw new ApsError('ConfigurationError', `More than ${MAX_SESSIONS} browser sessions are open in this run`, {
            suggestions: ['Leave out session: where a step needs no window of an earlier one.'],
          });
        const opening = host.get().then((b) => Page.open(b));
        slot = { page: undefined as unknown as Page, busy: opening };
        host.kept.set(name, slot);
        try {
          slot.page = await opening;
        } catch (e) {
          host.kept.delete(name);
          throw e;
        }
      }
      const before = slot.busy;
      slot.busy = new Promise<void>((r) => (release = r));
      await before.catch(() => undefined);
      page = slot.page;
    } else page = await Page.open(await host.get());

    /** Ask until there is an answer that will do; the last reason why not is the error's. */
    const wait = async <T>(what: string, ask: () => Promise<{ done?: T; why?: string }>, kind?: 'field' | 'click'): Promise<T> => {
      let why = 'the page did not answer';
      for (let pause = 20; ; pause = Math.min(pause * 1.5, 200)) {
        running();
        await page.follow();
        const r = await ask();
        if (r.done !== undefined) return r.done;
        why = r.why ?? why;
        if (performance.now() + pause > until) break;
        await sleep(pause);
      }
      const now = await page.ask<{ url: string }>('page');
      const offer = kind && (await page.ask<string[]>('offer', kind));
      throw new ApsError('TimeoutError', `${what}: ${why}`, {
        why: `Waited ${Math.round((performance.now() - t0) / 100) / 10} s on ${now?.url ?? 'the page'}.`,
        suggestions: [
          ...(offer?.length ? [`${kind === 'field' ? 'Fields' : 'Buttons and links'} on the page: ${offer.join(', ')}.`] : []),
          'Name a field by its label and a button by its text, or use a CSS selector (#id, .class, css=…).',
          'Give the step more time: timeoutMs.',
        ],
      });
    };
    type Aim = { missing?: string; x: number; y: number; box: string; checked?: boolean };
    /** The element, once it can be used and has stopped moving. */
    const aim = (what: string, q: string, kind: 'field' | 'click') => {
      let box = '';
      return wait<Aim>(
        what,
        async () => {
          const a = await page.ask<Aim>('aim', q, kind);
          if (!a || a.missing) return { why: a?.missing };
          if (a.box === box) return { done: a };
          box = a.box;
          return { why: 'it does not stop moving' };
        },
        kind,
      );
    };
    const click = async (a: Aim) => {
      await page.mouse('mouseMoved', a.x, a.y);
      await page.mouse('mousePressed', a.x, a.y);
      await page.mouse('mouseReleased', a.x, a.y);
    };
    const loaded = (what: string) =>
      wait(what, async () => (page.failed ? { why: `the page could not be loaded (${page.failed})` } : page.loading ? { why: 'the page is still loading' } : { done: true }));
    const address = (text: string, base?: string) => {
      let u: URL;
      try {
        u = new URL(text, base);
      } catch {
        throw new ApsError('ConfigurationError', `"${text}" is not the address of a page`, { suggestions: ['Write it in full: https://shop.example.com/login.'] });
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ApsError('ConfigurationError', `A browser step opens http and https pages, not ${u.protocol}`);
      return u.toString();
    };
    const go = async (what: string, url: string) => {
      await page.goto(url);
      await loaded(what);
    };

    const act = async (a: Action, what: string): Promise<unknown> => {
      const text = typeof a.value === 'string' ? scope.resolve(a.value) : '';
      switch (a.name) {
        case 'goto':
          return go(what, address(text, (await page.ask<{ url: string }>('page'))?.url));
        case 'click':
          return click(await aim(what, text, 'click'));
        case 'hover': {
          const at = await aim(what, text, 'click');
          return page.mouse('mouseMoved', at.x, at.y);
        }
        case 'check':
        case 'uncheck': {
          const want = a.name === 'check';
          if ((await aim(what, text, 'field')).checked === want) return;
          await click(await aim(what, text, 'field'));
          await wait(what, async () => ((await page.ask<Aim>('aim', text, 'field'))?.checked === want ? { done: true } : { why: 'the click did not change it' }));
          return;
        }
        case 'fill':
          for (const [field, written] of Object.entries(a.value)) {
            const value = scope.resolve(written);
            const name = `${what.split(':')[0]}: fill "${field}"`;
            const at = (await aim(name, scope.resolve(field), 'field')) as Aim & { tag: string; readOnly: boolean };
            if (at.tag === 'SELECT') throw new ApsError('ConfigurationError', `${name}: it is a list of choices`, { suggestions: [`Use select: { "${field}": "…" }.`] });
            if (at.readOnly) throw new ApsError('ConfigurationError', `${name}: it is read-only`);
            const how = await page.ask<string>('ready', value);
            if (how === 'refused')
              throw new ApsError('ConfigurationError', `${name}: the field does not take this value`, { suggestions: ['A date is written 2026-12-24, a time 09:30, a colour #336699.'] });
            if (how === 'type') {
              // (an empty text types nothing: what is selected is deleted instead)
              if (value) await page.type(value);
              else await page.press(keyOf('Delete')!);
            }
          }
          return;
        case 'select':
          for (const [field, written] of Object.entries(a.value)) {
            const value = scope.resolve(written);
            const name = `${what.split(':')[0]}: select "${field}"`;
            await wait(
              name,
              async () => {
                const at = await page.ask<Aim>('aim', scope.resolve(field), 'field');
                if (!at || at.missing) return { why: at?.missing };
                const r = await page.ask<{ missing?: string; problem?: string }>('choose', value);
                if (r?.problem) throw new ApsError('ConfigurationError', `${name}: ${r.problem}`);
                return r && !r.missing ? { done: true } : { why: r?.missing };
              },
              'field',
            );
          }
          return;
        case 'upload':
          for (const [field, written] of Object.entries(a.value)) {
            const name = `${what.split(':')[0]}: upload "${field}"`;
            const files = scope.resolve(written).split('\n').map((f) => workspaceUpload(svc.workspaceRoot, f, name));
            await wait(name, async () => {
              const why = await page.upload(scope.resolve(field), files);
              return why === undefined ? { done: true } : { why };
            }, 'field');
          }
          return;
        case 'press': {
          const k = keyOf(text);
          if (!k) throw new ApsError('ConfigurationError', `${what}: there is no such key`);
          return page.press(k);
        }
        case 'waitFor':
        case 'waitForGone': {
          const there = a.name === 'waitFor';
          await wait(what, async () => {
            const has = await page.ask<boolean>('has', text);
            return has === there ? { done: true } : { why: has === undefined ? undefined : there ? 'it did not appear' : 'it is still there' };
          });
          return;
        }
        case 'waitForUrl':
          await wait(what, async () => {
            const at = (await page.ask<{ url: string }>('page'))?.url;
            return at?.includes(text) ? { done: true } : { why: `the address is ${at ?? 'changing'}` };
          });
          return;
        case 'back':
          if (!(await page.history(true))) throw new ApsError('ConfigurationError', `${what}: there is no page before this one`);
          return loaded(what);
        case 'reload':
          await page.history(false);
          return loaded(what);
      }
    };

    const keep = async (): Promise<string | undefined> => {
      // (not under load: a thousand users would fill the disk with the same picture)
      if (!svc.workspaceRoot || svc.stepWait) return undefined;
      try {
        const png = await page.picture();
        const dir = join(svc.workspaceRoot, ...PICTURES);
        mkdirSync(dir, { recursive: true });
        const file = `${new Date().toISOString().replace(/[:.]/g, '-')}-${test.name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40)}.png`;
        writeFileSync(join(dir, file), png);
        for (const old of readdirSync(dir)
          .filter((f) => f.endsWith('.png'))
          .sort()
          .slice(0, -KEEP_PICTURES))
          rmSync(join(dir, old), { force: true });
        return [...PICTURES, file].join('/');
      } catch {
        return undefined; // the picture is an extra: its failure is not the step's
      }
    };

    const cancel = () => void (name ? undefined : page.close());
    signal.addEventListener('abort', cancel, { once: true });
    try {
      page.answer = test.dialogs ?? 'accept';
      page.errors = [];
      page.dialogs = [];
      if (test.insecure || test.viewport) await page.configure({ insecure: test.insecure, viewport: test.viewport });
      let shot: string | undefined;
      const read: Record<string, unknown> = {};
      try {
        if (test.url) {
          const url = address(scope.resolve(test.url));
          span.event('open', { url: svc.redactor.redactString(url) });
          await go(`Opening ${url}`, url);
        }
        for (const [i, a] of (test.do ?? []).entries()) {
          span.event(a.name, { action: svc.redactor.redactString(said(a)) });
          await act(a, `Action ${i + 1}: ${said(a)}`);
        }
        // a field tells its page that it changed when it is left (a click or the next field does that; nothing comes after the last one)
        if (test.do?.at(-1)?.name === 'fill') await page.ask('left');
        await page.follow();
        await loaded('The page after the last action');
        for (const [k, r] of Object.entries(test.read ?? {})) {
          const from = scope.resolve(r.from);
          // (what is not there yet may still come)
          const got = await wait<{ value: unknown }>(`read.${k} "${from}"`, async () => {
            const v = await page.ask<{ value?: unknown; missing?: string }>('read', { ...r, from });
            return v && !v.missing ? { done: { value: v.value ?? null } } : { why: v?.missing };
          });
          read[k] = got.value;
        }
      } catch (e) {
        running();
        shot = await keep();
        if (e instanceof ApsError && shot)
          throw new ApsError(e.kind, e.message, { why: e.why, suggestions: [`The page then: ${shot}`, ...e.suggestions], details: { ...e.details, screenshot: shot }, cause: e });
        if (e instanceof PageError) throw new ApsError('ConfigurationError', e.message, { suggestions: ['Check the CSS selectors of the step.'] });
        throw e;
      }
      const at = await wait<{ url: string; title: string; text: string }>('Reading the page', async () => ({ done: await page.ask('page') }));
      if (test.screenshot) shot = await keep();
      const body = { url: at.url, title: at.title, text: at.text, read, errors: page.errors, dialogs: page.dialogs, ...(shot ? { screenshot: shot } : {}) };
      return {
        ctx: { status: page.status || 200, headers: page.headers, body, text: at.text, latencyMs: performance.now() - t0 },
        input: [test.url ? `open ${scope.resolve(test.url)}` : `session ${name}`, ...(test.do ?? []).map(said)].join('\n'),
        output: `${at.title}\n${at.url}\n${Object.keys(read).length ? `${JSON.stringify(read, null, 2)}\n` : ''}\n${at.text}`,
        metadata: { url: at.url, title: at.title, ...(shot ? { screenshot: shot } : {}), ...(page.errors.length ? { pageErrors: page.errors.length } : {}) },
      };
    } finally {
      signal.removeEventListener('abort', cancel);
      release();
      if (!name) await page.close();
    }
  },
  // looking at a page changes nothing; what a click does nobody can know
  production: (test) => ({ action: `browser step "${test.name}"`, changesData: !!test.do?.some((a) => ['click', 'press', 'check', 'uncheck', 'select', 'fill', 'upload'].includes(a.name)) }),
  targets: (test, resolve) =>
    [test.url, ...(test.do ?? []).filter((a) => a.name === 'goto').map((a) => a.value as string)]
      .filter((u): u is string => !!u)
      .map(resolve)
      .filter((u) => /^https?:/i.test(u)),
};

export const browserSampler = sampler as unknown as Sampler;
