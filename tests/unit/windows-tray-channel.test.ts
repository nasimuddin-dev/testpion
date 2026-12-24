import { afterAll, describe, expect, it, vi } from 'vitest';
import { Backend } from '../../apps/desktop/backend/backend.js';
import { closeMeans, showWindow } from '../../apps/desktop/electron/window-state.js';
import { compareVersions } from '../../apps/desktop/electron/semver.js';
import { tempDir } from '../helpers.js';

vi.mock('electron', () => ({ app: { isPackaged: false, getVersion: () => '0.61.0' } }));

const homes = ['tp-windows-', 'tp-stranger-', 'tp-plain-'].map((p) => tempDir(p));
const home = homes[0]!.dir;
const events: Array<[string, string]> = [];
const opened: string[] = [];
const focused: string[] = [];
const host = (name: string, workspace?: string) => ({ appDir: home, noMonitors: true, workspace, emit: (c: string) => void events.push([name, c]), focusWindow: () => void focused.push(name), openWindow: (root: string) => void opened.push(root) });
const main = new Backend(host('main'));
const other = main.manager.create('Second');
const root = other.root;
other.close();
const all: Backend[] = [main];
afterAll(async () => {
  for (const b of all) await b.dispose();
  for (const h of homes) h.cleanup();
});

describe('a window per workspace', () => {
  it('opens another workspace, once; the one of this window is refused', async () => {
    expect(await main.invoke('app.openWindow', { ref: root })).toEqual({ opened: true });
    expect(opened).toEqual([root]);
    const first = main.ws.root;
    const second = new Backend(host('second', root));
    all.push(second);
    expect(second.ws.root).toBe(root);
    expect(main.manager.loadSettings().lastWorkspace).toBe(first);
    expect(await main.invoke('app.openWindow', { ref: root })).toEqual({ opened: false });
    expect(focused).toEqual(['second']);
    expect(opened).toHaveLength(1);
    await expect(main.invoke('ws.open', { ref: root })).rejects.toThrow(/"Second" is open in another window, which is in front now/);
    await expect(main.invoke('ws.delete', { ref: root })).rejects.toThrow(/close that window first/);
    await expect(second.invoke('app.openWindow', { ref: root })).rejects.toThrow(/open in this window/);
    expect(main.ws.root).toBe(first);
  });

  it('a setting saved in one window counts in the other, and is not written back', async () => {
    const [m, second] = all as [Backend, Backend];
    await second.invoke('settings.save', { ...second.settings, fontSize: 17 });
    expect(m.settings.fontSize).toBe(17);
    expect(events).toContainEqual(['main', 'settings.changed']);
    await m.invoke('settings.save', { ...m.settings, density: 'compact' });
    expect(m.manager.loadSettings()).toMatchObject({ fontSize: 17, density: 'compact' });
    expect(second.settings.density).toBe('compact');
  });

  it('a session of another data folder is left alone', async () => {
    const stranger = new Backend({ ...host('stranger'), appDir: homes[1]!.dir });
    all.push(stranger);
    await all[0]!.invoke('settings.save', { ...all[0]!.settings, fontSize: 12 });
    expect(stranger.settings.fontSize).not.toBe(12);
  });

  it('a host without windows says so', async () => {
    const plain = new Backend({ appDir: homes[2]!.dir, noMonitors: true, emit: () => undefined });
    all.push(plain);
    expect(((await plain.invoke('app.info', {})) as { capabilities: { windows: boolean } }).capabilities.windows).toBe(false);
    await expect(plain.invoke('app.openWindow', { ref: 'x' })).rejects.toThrow(/desktop app/);
  });
});

describe('closing the window', () => {
  it('hides it only with the setting on, an icon to come back by, and no quit or update', () => {
    const on = { keepInTray: true, tray: true, quitting: false, updating: false };
    expect(closeMeans(on)).toBe('hide');
    for (const c of [{ keepInTray: false }, { tray: false }, { quitting: true }, { updating: true }]) expect(closeMeans({ ...on, ...c })).toBe('close');
  });
  it('a hidden window is shown again', () => {
    const calls: string[] = [];
    showWindow({ isDestroyed: () => false, isMinimized: () => false, restore: () => calls.push('restore'), focus: () => calls.push('focus'), show: () => calls.push('show') }, () => calls.push('create'));
    expect(calls).toEqual(['show', 'focus']);
  });
});

describe('test versions', () => {
  it('sorts them before the finished one, and beta.10 after beta.9', () => {
    const v = ['0.61.0', '0.61.0-beta.10', '0.60.1', '0.61.0-beta.9', '0.61.0-beta', '0.61.0-rc.1'];
    expect([...v].sort(compareVersions)).toEqual(['0.60.1', '0.61.0-beta', '0.61.0-beta.9', '0.61.0-beta.10', '0.61.0-rc.1', '0.61.0']);
  });
  it('takes the newest release by version, not by date, and no draft', async () => {
    const { newestRelease } = await import('../../apps/desktop/electron/updater.js');
    const r = (tag_name: string, draft = false) => ({ tag_name, draft });
    expect(newestRelease([r('v0.60.2'), r('v0.61.0-beta.2'), r('v0.62.0', true), r('nightly'), r('v0.61.0-beta.1')])?.tag_name).toBe('v0.61.0-beta.2');
    expect(newestRelease([])).toBeUndefined();
  });
});
