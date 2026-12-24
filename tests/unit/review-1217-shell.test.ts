import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { DISPOSE, DISPOSE_BUDGET_MS } from '../../apps/desktop/backend/backend-health.js';
import { guardedOpener, openableUrl } from '../../apps/desktop/backend/external-url.js';
import { argsBeforeLinks, openLinksIn } from '../../apps/desktop/backend/open-links.js';
import { liveWindow, showWindow, unloadGoesAhead, type WindowLike } from '../../apps/desktop/electron/window-state.js';
import { FEEDBACK_EMAIL } from '../../packages/core/src/index.js';
import { tempDir } from '../helpers.js';

// The fixes of the 2026-12-17 review in the desktop shell (electron/main.ts) and what it calls: the decisions are pure
// functions tested here, and main.ts is read to see that it uses them (it cannot be loaded without Electron).
const main = readFileSync(join(__dirname, '..', '..', 'apps', 'desktop', 'electron', 'main.ts'), 'utf8').replace(/\r\n/g, '\n');

describe('what the operating system is asked to open', () => {
  it('web addresses pass, and the mail of the Feedback form; nothing else does', () => {
    for (const u of ['https://auth.example.com/authorize?client_id=a&redirect_uri=http%3A%2F%2F127.0.0.1%3A7777', 'http://localhost:8080/login', 'HTTPS://EXAMPLE.COM/', `mailto:${FEEDBACK_EMAIL}?subject=x`])
      expect(openableUrl(u), u).toBe(true);
    for (const u of [
      'file:///C:/Windows/System32/calc.exe',
      'file://server/share/run.bat',
      '\\\\server\\share\\run.exe',
      'C:\\Windows\\System32\\calc.exe',
      'ms-msdt:/id PCWDiagnostic',
      'search-ms:query=x',
      'javascript:alert(1)',
      'testpion://open?kind=request',
      'mailto:someone@example.com?subject=x',
      'smb://server/share',
      'https://',
      ' https://example.com',
      '',
      `https://example.com/${'a'.repeat(9000)}`,
    ])
      expect(openableUrl(u), u).toBe(false);
    for (const u of [undefined, null, 5, {}, ['https://example.com']]) expect(openableUrl(u)).toBe(false);
  });

  it('the opener of the app refuses the others with a clear error and does not call the system', async () => {
    const opened: string[] = [];
    const open = guardedOpener((u) => void opened.push(u));
    await open('https://auth.example.com/authorize');
    await expect(open('file:///C:/Windows/System32/calc.exe')).rejects.toMatchObject({ kind: 'ValidationError', message: 'Only http and https addresses are opened in the browser' });
    await expect(open('ms-msdt:/id PCWDiagnostic')).rejects.toThrow(/Only http and https/);
    expect(opened).toEqual(['https://auth.example.com/authorize']);
  });

  it('the desktop shell opens nothing but through it', () => {
    expect(main).toContain('const openWeb = guardedOpener((url) => shell.openExternal(url));');
    expect(main).toMatch(/\n    openExternal: openWeb,\n/); // the backend's host: OAuth authorization URLs, app.openExternal
    // shell.openExternal appears once: inside the guarded opener
    expect(main.match(/shell\.openExternal\(/g)).toHaveLength(1);
  });
});

describe('a link never chooses how the program runs', () => {
  const exe = 'C:\\Program Files\\TestPion\\TestPion.exe';
  it('switches count only before the first testpion:// link', () => {
    expect(argsBeforeLinks([exe, '--cli', 'run', 'tests'])).toEqual([exe, '--cli', 'run', 'tests']);
    expect(argsBeforeLinks([exe, '--mcp-server', '--workspace', 'w'])).toEqual([exe, '--mcp-server', '--workspace', 'w']);
    // a link that carries switches with it (a quote in the link, a handler registered without quotes)
    for (const argv of [
      [exe, 'testpion://open?kind=request', '--cli', 'run', 'x'],
      [exe, 'testpion://open?x=1', '--merge-driver', 'a', 'b', 'c'],
      [exe, 'TESTPION://open', '--textconv', 'C:\\secret.json'],
      [exe, '"testpion://open', '--mcp-server'],
      [exe, 'testpion:open', '--testpion-capture'],
    ]) {
      const mode = argsBeforeLinks(argv);
      expect(mode, argv.join(' ')).toEqual([exe]);
      for (const s of ['--cli', '--merge-driver', '--textconv', '--mcp-server', '--testpion-capture']) expect(mode.includes(s)).toBe(false);
    }
    // the command line's own use keeps working: the switch comes first, and its index is the same in the full list
    const cli = [exe, '--cli', 'open', 'testpion://open?kind=request&id=r1'];
    expect(argsBeforeLinks(cli)).toEqual([exe, '--cli', 'open']);
    expect(argsBeforeLinks(cli).indexOf('--cli')).toBe(cli.indexOf('--cli'));
    // the links themselves are still found in the whole command line
    expect(openLinksIn([exe, 'testpion://open?kind=request', '--cli'])).toEqual(['testpion://open?kind=request']);
  });

  it('the desktop shell reads every mode switch from that part only', () => {
    expect(main).toContain('const modeArgs = argsBeforeLinks(process.argv);');
    expect(main).toContain("modeArgs.indexOf('--merge-driver')");
    expect(main).toContain("modeArgs.indexOf('--textconv')");
    expect(main).toContain("modeArgs.indexOf('--cli')");
    expect(main).toContain('parseMcpMode(modeArgs)');
    expect(main).toContain('captureScript(process.env, modeArgs, app.isPackaged)');
    expect(main).not.toMatch(/process\.argv\.(indexOf|includes)\(/);
    expect(main).not.toContain('parseMcpMode(process.argv)');
  });
});

describe('a window that was closed is not used again', () => {
  const win = (o: { destroyed?: boolean; minimized?: boolean } = {}) => {
    const calls: string[] = [];
    const gone = () => {
      throw new TypeError('Object has been destroyed');
    };
    const w: WindowLike = {
      isDestroyed: () => !!o.destroyed,
      isMinimized: () => (o.destroyed ? gone() : !!o.minimized),
      restore: () => (o.destroyed ? gone() : void calls.push('restore')),
      focus: () => (o.destroyed ? gone() : void calls.push('focus')),
    };
    return { w, calls };
  };

  it('a second launch shows the window there is, and opens one when it was closed or never made', () => {
    let created = 0;
    const create = () => void created++;
    const open = win();
    expect(showWindow(open.w, create)).toBe(false);
    expect(open.calls).toEqual(['focus']);
    const small = win({ minimized: true });
    showWindow(small.w, create);
    expect(small.calls).toEqual(['restore', 'focus']);
    expect(created).toBe(0);
    // closed (macOS keeps the app): calling it threw "Object has been destroyed" in the main process
    expect(showWindow(win({ destroyed: true }).w, create)).toBe(true);
    expect(showWindow(null, create)).toBe(true);
    expect(created).toBe(2);
    expect(liveWindow(win({ destroyed: true }).w)).toBeNull();
    expect(liveWindow(undefined)).toBeNull();
    expect(liveWindow(open.w)).toBe(open.w);
  });

  it('the desktop shell forgets a closed window, and asks before it uses one', () => {
    expect(main).toMatch(/win\.on\('closed', \(\) => \{[^}]*if \(win === created\) win = null;/);
    expect(main).toMatch(/app\.on\('second-instance'[\s\S]{0,300}showWindow\(win, createWindow\)/);
    expect(main).not.toContain('showMessageBox(win!');
    expect(main).toContain('const parent = liveWindow(win);');
  });
});

describe('quitting waits for what must be saved', () => {
  it("the shell's last resort is longer than everything the backend may wait", () => {
    expect(DISPOSE_BUDGET_MS).toBeGreaterThanOrEqual(DISPOSE.debuggerMs + DISPOSE.runsMs + DISPOSE.closeMs);
    expect(main).toContain('setTimeout(done, DISPOSE_BUDGET_MS + 1000)');
    expect(main).not.toMatch(/setTimeout\(done, \d+\)/);
  });

  const tmp = tempDir('tp-review-quit-');
  afterAll(() => tmp.cleanup());

  it('sessions that never answer cost one wait together, and the values scripts set are written before any of them is asked', async () => {
    const be = new Backend({ appDir: tmp.dir, emit: () => undefined, noMonitors: true });
    await be.invoke('ws.current', {});
    const order: string[] = [];
    const flush = be.currentValues!.flush.bind(be.currentValues);
    be.currentValues!.flush = () => (order.push('values'), flush());
    const never = () => new Promise<void>(() => undefined);
    for (const id of ['a', 'b', 'c', 'd', 'e']) be.mcpSessions.set(id, { close: () => (order.push(`mcp ${id}`), never()) } as never);
    for (const id of ['m1', 'm2', 'm3']) be.mocks.set(id, { close: () => (order.push(`mock ${id}`), never()), url: 'http://127.0.0.1:1' } as never);
    const t0 = Date.now();
    await be.dispose();
    const ms = Date.now() - t0;
    // eight hanging closes: one cap (each had its own second before, eight in all)
    expect(ms).toBeLessThan(DISPOSE.closeMs + 1500);
    expect(order.filter((o) => o !== 'values')).toHaveLength(8);
    expect(order[0]).toBe('values');
    expect(order.lastIndexOf('values')).toBeLessThan(order.findIndex((o) => o.startsWith('mcp') || o.startsWith('mock')));
  });
});

describe('closing the window over unsaved work', () => {
  it('only a close or a quit can be stopped by the page', () => {
    expect(unloadGoesAhead({ closing: true, updating: false, disposed: false })).toBe(false);
    expect(unloadGoesAhead({ closing: false, updating: false, disposed: false })).toBe(true); // a reload
    expect(unloadGoesAhead({ closing: true, updating: true, disposed: false })).toBe(true);
    expect(unloadGoesAhead({ closing: true, updating: false, disposed: true })).toBe(true);
  });

  it('Quit closes the window (which may ask) before the backend shuts down', () => {
    const at = main.indexOf("app.on('before-quit'");
    const body = main.slice(at);
    expect(body.indexOf('for (const w of open) w.close()')).toBeGreaterThan(0);
    expect(body.indexOf('for (const w of open) w.close()')).toBeLessThan(body.indexOf('backend.dispose()'));
    expect(main).toContain("process.platform !== 'darwin' || quitAfterClose");
  });
});
