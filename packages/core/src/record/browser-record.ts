/**
 * Record what a person does in a browser as a flow with one browser step: a window of the installed Chrome or Edge opens
 * on the address, with a profile of its own (nobody's cookies or sign-ins), and each click, typed value and choice becomes
 * an action of the step (samplers/browser.ts runs them). Password fields become variables to set.
 */
import { ApsError } from '../errors.js';
import { applyFlowEdit } from '../runner/flow-edit.js';
import { assertBrowserAllowed } from '../samplers/browser.js';
import { startBrowser, type Browser } from '../samplers/browser-host.js';
import { Redactor } from '../util/redact.js';
import { RECORD_BINDING, RECORD_SCRIPT } from './browser-record-script.js';

/** One thing the page's listener said. */
export interface BrowserEvent {
  a: 'fill' | 'select' | 'check' | 'uncheck' | 'click' | 'press' | 'expect' | 'goto' | 'back' | 'upload' | 'note';
  /** The element, as a step names it. */
  field?: string;
  value?: string;
  /** Which element a fill is of, so that typing on goes into one action. */
  id?: string;
  secret?: boolean;
}

export interface BrowserRecordOptions {
  /** The address the recording starts at. */
  url: string;
  name?: string;
  redactor?: Redactor;
  /** Called as actions are added or changed, with one line for each. */
  onChange?(lines: string[]): void;
  /** No window (tests and scripts that drive the page themselves). */
  headless?: boolean;
}

export interface RecordedBrowserFlow {
  name: string;
  /** The flow file. */
  text: string;
  /** What was recorded, one line for each action. */
  actions: string[];
  /** Variables to set before the flow runs (what was typed into password fields). */
  secrets: string[];
  notes: string[];
}

const MAX_ACTIONS = 500;

const camel = (s: string) =>
  s
    .replace(/^(css|testid|text)=/, '')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w, i) => (i ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()))
    .join('')
    .slice(0, 40);

/** The actions of a recording; kept apart from the browser so that the turning into a flow can be tested alone. */
export class BrowserActions {
  private list: BrowserEvent[] = []; // bounded: MAX_ACTIONS
  private variables = new Map<string, string>(); // bounded: one per secret field recorded
  readonly notes: string[] = [];

  note(text: string): void {
    if (this.notes.length < 20 && !this.notes.includes(text)) this.notes.push(text);
  }

  add(e: BrowserEvent): void {
    if (e.a === 'note') return this.note(String(e.value));
    const last = this.list.at(-1);
    // typing goes on in the same action; a choice made again replaces the one before
    if ((e.a === 'fill' && last?.a === 'fill' && last.id === e.id) || (e.a === 'select' && last?.a === 'select' && last.field === e.field)) return void (this.list[this.list.length - 1] = e);
    if (e.a === 'expect' && last?.a === 'expect' && last.value === e.value) return;
    if (this.list.length >= MAX_ACTIONS) return this.note(`Only the first ${MAX_ACTIONS} actions are kept.`);
    this.list.push(e);
  }

  /** The variable that stands for what was typed into a secret field. */
  private variable(field: string): string {
    let v = this.variables.get(field);
    if (!v) {
      const base = /^[a-z]/i.test(camel(field)) && !field.startsWith('css=') ? camel(field) : 'password';
      const taken = new Set(this.variables.values());
      v = base;
      for (let i = 2; taken.has(v); i++) v = `${base}_${i}`;
      this.variables.set(field, v);
    }
    return v;
  }

  get secrets(): string[] {
    return [...this.variables.values()];
  }

  /** A masked value would be typed or waited for as it stands: said, so that it is replaced. */
  private masked(was: string, is: string): string {
    if (was !== is) this.note('A value that is a secret of this workspace was masked: put its {{variable}} in its place before you run the flow.');
    return is;
  }

  /** The `do:` list of the step: fields filled one after another share one `fill:`. */
  steps(redactor: Redactor): unknown[] {
    const red = (text: string) => this.masked(text, redactor.redactString(text));
    const out: unknown[] = [];
    let fill: Record<string, string> | undefined;
    for (const e of this.list) {
      if (e.a === 'fill') {
        const value = e.secret ? `{{${this.variable(e.field!)}}}` : red(e.value ?? '');
        if (!fill || e.field! in fill) out.push({ fill: (fill = {}) });
        fill[e.field!] = value;
        continue;
      }
      fill = undefined;
      if (e.a === 'back') out.push('back');
      else if (e.a === 'upload') {
        // (a page never learns where a file came from: the step takes it from files/ of the workspace)
        const files = e.value!.split('\n').map((f) => `files/${red(f)}`);
        this.note(`Put ${files.join(', ')} into the workspace before you run the flow, or change the path.`);
        out.push({ upload: { [e.field!]: files.length === 1 ? files[0] : files } });
      } else if (e.a === 'select') out.push({ select: { [e.field!]: e.value ?? '' } });
      else if (e.a === 'expect') out.push({ waitFor: red(e.value!) });
      else if (e.a === 'goto') out.push({ goto: this.masked(e.value!, redactor.redactUrl(e.value!)) });
      else if (e.a === 'press') out.push({ press: e.value });
      else out.push({ [e.a]: e.field });
    }
    return out;
  }

  /** One line for each action, for people: values of secret fields are not in it. */
  lines(redactor: Redactor = new Redactor(), steps = this.steps(redactor)): string[] {
    return steps.map((s) => {
      if (typeof s === 'string') return s;
      const [name, v] = Object.entries(s as Record<string, unknown>)[0]!;
      return `${name} ${typeof v === 'object' ? Object.entries(v as Record<string, string>).map(([k, x]) => `"${k}" = ${JSON.stringify(x)}`).join(', ') : JSON.stringify(v)}`;
    });
  }

  /** The flow: the step, and the checks that it ends where the recording ended. */
  flow(start: string, end: { url: string; title: string }, name: string, redactor: Redactor): RecordedBrowserFlow {
    const url = this.masked(start, redactor.redactUrl(start));
    const actions = this.steps(redactor);
    const path = (u: string) => {
      try {
        return new URL(u).pathname;
      } catch {
        return '';
      }
    };
    const to = path(end.url);
    const there = this.masked(to, redactor.redactString(to));
    if (actions.length && to.length > 1 && to !== path(start) && there === to) actions.push({ waitForUrl: to });
    const title = this.masked(end.title.trim(), redactor.redactString(end.title.trim()));
    const step = {
      name: `${title || 'The page'} in the browser`.slice(0, 80),
      type: 'browser',
      url,
      ...(actions.length ? { do: actions } : {}),
      ...(title && title === end.title.trim() ? { assertions: [{ type: 'equals', path: '$.title', expected: title }] } : {}),
    };
    const secrets = this.secrets;
    const notes = [...(secrets.length ? [`Set ${secrets.map((s) => `{{${s}}}`).join(', ')} in an environment before running: secrets are never written to the file.`] : []), ...this.notes];
    const header = [`# Recorded in a browser on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`, ...notes.map((n) => `# ${n.replace(/\s+/g, ' ')}`)];
    let text = applyFlowEdit(`${header.join('\n')}\nname: ${JSON.stringify(name)}\ntests: []\n`, { op: 'addSteps', steps: [step] }).text;
    if (!text.endsWith('\n')) text += '\n';
    return { name, text, actions: this.lines(redactor, actions), secrets, notes };
  }
}

/** Where the recording starts: a web address; `localhost:3000` is read as one. */
export function recordingAddress(text: string): string {
  const t = text.trim();
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `${/^(localhost|127\.|\[::1\])/i.test(t) ? 'http' : 'https'}://${t}`;
  let u: URL | undefined;
  try {
    u = new URL(full);
  } catch {
    /* said below */
  }
  if (!t || !u || !/^https?:$/.test(u.protocol)) throw new ApsError('ValidationError', `"${t}" is not the address of a page`, { suggestions: ['Write it in full: https://shop.example.com/login.'] });
  return u.toString();
}

export interface BrowserRecording {
  /** Resolves when the person closed the window. */
  readonly closed: Promise<void>;
  lines(): string[];
  /** Close the browser and make the flow of what was recorded. */
  stop(): Promise<RecordedBrowserFlow>;
  /** For tests: drive the page as a person would. */
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** Open a browser window on the address and listen until `stop()` or until the window is closed. */
export async function recordBrowser(opts: BrowserRecordOptions): Promise<BrowserRecording> {
  assertBrowserAllowed('A browser cannot be recorded on this server');
  const start = recordingAddress(opts.url);
  const redactor = opts.redactor ?? new Redactor();
  const actions = new BrowserActions();
  // (TESTPION_BROWSER_HEADLESS: for tests, which have no person to use a window)
  const browser: Browser = await startBrowser(!(opts.headless ?? /^(1|true)$/i.test(process.env.TESTPION_BROWSER_HEADLESS ?? '')));
  const end = { url: start, title: '' };
  /** The tab that is listened to; a tab the page opens takes its place, as the step follows it. */
  let tab = { target: '', session: '', frame: '', off: () => {} };
  /** Each tab is attached once and keeps its connection: only the current one is listened to. */
  const tabs = new Map<string, typeof tab>(); // bounded: the tabs of one recording
  /** The tabs the current one was opened from: a sign-in window closes itself and the recording goes on there. */
  const openers: string[] = []; // bounded: as deep as a page opens tabs from tabs
  let at: { index: number; id: number } | undefined;
  let done = false;
  let closed!: () => void;
  const whenClosed = new Promise<void>((r) => (closed = r));
  void browser.exited.then(() => closed());
  const changed = () => opts.onChange?.(actions.lines(redactor));
  const send = (method: string, params?: Record<string, unknown>) => browser.send(method, params, tab.session);

  /** Where the page is now; and an address typed into the bar, and Back, which no click of the page says. */
  const navigated = async () => {
    const h = (await send('Page.getNavigationHistory')) as { currentIndex: number; entries: Array<{ id: number; url: string; title: string; transitionType: string }> };
    const entry = h.entries[h.currentIndex];
    if (!entry) return;
    if (/^https?:/i.test(entry.url)) {
      end.url = entry.url;
      // (a page without a title is shown with its address)
      end.title = entry.title === entry.url.replace(/^https?:\/\//, '') ? '' : entry.title;
    }
    if (at && entry.id !== at.id) {
      if (h.currentIndex < at.index) actions.add({ a: 'back' });
      else if (/^(typed|address_bar|generated|keyword|auto_bookmark)/.test(entry.transitionType) && /^https?:/i.test(entry.url)) actions.add({ a: 'goto', value: entry.url });
      changed();
    }
    at = { index: h.currentIndex, id: entry.id };
  };

  const attach = async (target: string) => {
    const known = tabs.get(target);
    if (known) {
      tab = known;
      at = undefined;
      return void navigated().catch(() => undefined);
    }
    const { sessionId } = (await browser.send('Target.attachToTarget', { targetId: target, flatten: true })) as { sessionId: string };
    tab = { target, session: sessionId, frame: '', off: () => {} };
    at = undefined;
    tabs.set(target, tab);
    const mine = tab;
    mine.off = browser.listen(sessionId, (method, p: Record<string, any>) => {
      if (done || tab !== mine) return;
      if (method === 'Runtime.bindingCalled' && p.name === RECORD_BINDING) {
        try {
          actions.add(JSON.parse(p.payload) as BrowserEvent);
        } catch {
          return;
        }
        changed();
      } else if ((method === 'Page.frameStoppedLoading' || method === 'Page.navigatedWithinDocument') && p.frameId === tab.frame) void navigated().catch(() => undefined);
      else if (method === 'Page.javascriptDialogOpening') actions.note('The page opened a dialog: a browser step accepts it (dialogs: dismiss to answer no).');
    });
    const tree = (await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
    tab.frame = tree.frameTree.frame.id;
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Runtime.addBinding', { name: RECORD_BINDING, executionContextName: 'testpion' });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD_SCRIPT, worldName: 'testpion', runImmediately: true });
  };

  browser.onTarget = (method, p: Record<string, any>) => {
    if (done) return;
    const info = p.targetInfo as { targetId: string; type: string; openerId?: string; url: string; title: string } | undefined;
    if (method === 'Target.targetCreated' && info?.type === 'page' && info.openerId === tab.target && tab.target) {
      const from = tab.target;
      void attach(info.targetId).then(
        () => openers.push(from),
        () => undefined,
      );
    } else if (method === 'Target.targetInfoChanged' && info?.targetId === tab.target && /^https?:/i.test(info.url)) {
      // (a single-page app sets its title after it changed the address)
      end.url = info.url;
      end.title = info.title === info.url.replace(/^https?:\/\//, '') ? '' : info.title;
    } else if (method === 'Target.targetDestroyed') {
      if (p.targetId !== tab.target) return;
      let back = openers.pop();
      while (back && browser.closedTabs.has(back)) back = openers.pop();
      if (back) void attach(back).catch(() => closed());
      else closed();
    }
  };

  try {
    const { targetInfos } = (await browser.send('Target.getTargets')) as { targetInfos: Array<{ targetId: string; type: string }> };
    const page = targetInfos.find((t) => t.type === 'page')?.targetId ?? ((await browser.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string }).targetId;
    await attach(page);
    const r = (await send('Page.navigate', { url: start })) as { errorText?: string };
    if (r.errorText && r.errorText !== 'net::ERR_ABORTED') throw new ApsError('NetworkError', `The browser could not open ${redactor.redactUrl(start)}: ${r.errorText.replace(/^net::/, '')}`);
  } catch (e) {
    await browser.close();
    throw e;
  }

  let result: Promise<RecordedBrowserFlow> | undefined;
  return {
    closed: whenClosed,
    lines: () => actions.lines(redactor),
    send,
    stop: () =>
      (result ??= (async () => {
        // (the title may have come after the page had loaded; a window that was closed has nothing more to say)
        await Promise.race([navigated(), new Promise((r) => setTimeout(r, 2000).unref())]).catch(() => undefined);
        done = true;
        for (const t of tabs.values()) t.off();
        await browser.close();
        const name = opts.name?.trim() || `Browser ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
        return actions.flow(start, end, name, redactor);
      })()),
  };
}
