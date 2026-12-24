/**
 * Application updates.
 *
 * - Windows (installed with the NSIS installer) and Linux (AppImage): the update is downloaded from the
 *   GitHub release, its SHA-512 checked against the release's latest*.yml, and installed in place;
 *   the app restarts. Workspaces, settings and secrets are kept.
 * - macOS, the Windows portable builds (.zip and portable .exe), .deb and .rpm: in-place updates aren't possible (macOS requires a
 *   signed app; packages are owned by the system package manager), so the user is told about the new
 *   version and sent to the download page.
 */
import { app } from 'electron';
import type { AppUpdater, UpdateInfo } from 'electron-updater';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compareVersions } from './semver.js';

/** Was this copy put here by an installer (the uninstaller is beside it)? The unpacked .zip was not. */
const installedByInstaller = (): boolean => existsSync(join(dirname(process.execPath), 'Uninstall TestPion.exe'));

export { compareVersions };

const REPO = 'nasimuddin-dev/testpion';
const DOWNLOAD_PAGE = 'https://nasimuddin-dev.github.io/testpion/download';

export interface UpdateCheckResult {
  current: string;
  /** Newer version, or null when up to date. */
  version: string | null;
  notes: string;
  /** True when "Update Now" can download and install in place. */
  installable: boolean;
  /** Page to open when the update can't be installed in place. */
  url: string;
}

/** Whether this installation can replace itself. */
export function canInstallInPlace(): boolean {
  if (!app.isPackaged) return false;
  // only a copy an installer put there (User or System Installer): the portable .exe (PORTABLE_EXECUTABLE_DIR, set by its
  // launcher) and the unpacked .zip have no installer to run, and running one would add a second copy
  if (process.platform === 'win32') return !process.env.PORTABLE_EXECUTABLE_DIR && !process.env.TESTPION_PORTABLE_DATA && installedByInstaller();
  if (process.platform === 'linux') return !!process.env.APPIMAGE;
  return false;
}

function notesText(notes: UpdateInfo['releaseNotes'] | string | null | undefined): string {
  if (!notes) return '';
  if (typeof notes === 'string') return notes;
  return notes.map((n) => n.note ?? '').join('\n\n');
}

export type UpdateLog = (level: 'info' | 'warn' | 'error', message: string) => void;

let configured: Promise<AppUpdater> | undefined;
/** electron-updater, loaded with the first check (not at startup) and configured once. */
function configure(onProgress: (downloaded: number, total: number | null) => void, log: UpdateLog): Promise<AppUpdater> {
  return (configured ??= import('electron-updater').then((m) => {
    const autoUpdater = (m.autoUpdater ?? (m as unknown as { default: { autoUpdater: AppUpdater } }).default.autoUpdater) as AppUpdater;
    setUp(autoUpdater, onProgress, log);
    return autoUpdater;
  }));
}

function setUp(autoUpdater: AppUpdater, onProgress: (downloaded: number, total: number | null) => void, log: UpdateLog): void {
  // electron-updater's own messages (feed URL, download, signature checks) go to the app log
  autoUpdater.logger = {
    info: (m?: unknown) => log('info', `updater: ${String(m)}`),
    warn: (m?: unknown) => log('warn', `updater: ${String(m)}`),
    error: (m?: unknown) => log('error', `updater: ${String(m)}`),
    debug: () => undefined,
  };
  autoUpdater.autoDownload = false;
  // Differential downloads send multi-range requests, which GitHub's release download servers reject
  // (HTTP 501); some networks reset the connection instead. Always download the whole (verified) file.
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('download-progress', (p) => onProgress(p.transferred, p.total || null));
}

/** Which releases are offered: finished ones, or test versions (0.61.0-beta.1) too. */
export type UpdateChannel = 'stable' | 'beta';

/**
 * electron-updater on a channel. `beta` reads the newest release of any kind (its beta.yml, else its latest.yml); naming a
 * channel lets the updater go back to older versions, which an update never does here.
 */
function setChannel(autoUpdater: AppUpdater, channel: UpdateChannel): void {
  autoUpdater.allowPrerelease = channel === 'beta';
  autoUpdater.channel = channel === 'beta' ? 'beta' : 'latest';
  autoUpdater.allowDowngrade = false;
}

interface GithubRelease {
  tag_name: string;
  body?: string;
  html_url: string;
  draft?: boolean;
}

/** The newest of the releases by version (GitHub lists them by date: a fix of an older line can come later). */
export function newestRelease<R extends Pick<GithubRelease, 'tag_name' | 'draft'>>(list: R[]): R | undefined {
  return list.filter((r) => !r.draft && /^v?\d+\.\d+\.\d+/.test(r.tag_name)).sort((a, b) => compareVersions(b.tag_name, a.tag_name))[0];
}

/** Ask GitHub for the latest release (used where electron-updater can't install in place). */
async function latestRelease(channel: UpdateChannel): Promise<{ version: string; notes: string; url: string }> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases${channel === 'beta' ? '?per_page=20' : '/latest'}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': `TestPion/${app.getVersion()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status}`);
  const body = (await res.json()) as GithubRelease | GithubRelease[];
  const j = Array.isArray(body) ? newestRelease(body) : body;
  if (!j) throw new Error('GitHub lists no release');
  const version = j.tag_name.replace(/^v/, '');
  // the download page has the finished versions; a test version is on its own release page
  return { version, notes: j.body ?? '', url: version.includes('-') ? `https://github.com/${REPO}/releases/tag/${encodeURIComponent(j.tag_name)}` : DOWNLOAD_PAGE };
}

export function createUpdater(emit: (channel: string, payload: unknown) => void, log: UpdateLog = () => undefined, channel: () => UpdateChannel = () => 'stable') {
  const progress = (downloaded: number, total: number | null) => emit('update.progress', { downloaded, total });
  return {
    async check(): Promise<UpdateCheckResult> {
      const current = app.getVersion();
      if (canInstallInPlace()) {
        const autoUpdater = await configure(progress, log);
        setChannel(autoUpdater, channel());
        const r = await autoUpdater.checkForUpdates();
        const info = r?.updateInfo;
        const newer = info && compareVersions(info.version, current) > 0;
        return { current, version: newer ? info.version : null, notes: newer ? notesText(info.releaseNotes) : '', installable: true, url: DOWNLOAD_PAGE };
      }
      const latest = await latestRelease(channel());
      const newer = compareVersions(latest.version, current) > 0;
      return { current, version: newer ? latest.version : null, notes: newer ? latest.notes : '', installable: false, url: latest.url };
    },

    /** Download (with progress events), verify and install; the app quits and restarts into the new version. */
    async install(): Promise<void> {
      if (!canInstallInPlace()) throw new Error('This installation can’t be updated in place; download the new version instead.');
      const autoUpdater = await configure(progress, log);
      // a dropped connection is retried twice before giving up
      for (let attempt = 0; ; attempt++) {
        try {
          await autoUpdater.downloadUpdate();
          break;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const transient = /net::ERR_|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timed? ?out/i.test(msg);
          if (!transient || attempt >= 2) throw e;
          log('warn', `Update download failed (${msg}); retrying (attempt ${attempt + 2} of 3)`);
          emit('update.progress', { downloaded: 0, total: null, retry: attempt + 1 });
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
      emit('update.progress', { downloaded: 1, total: 1, installing: true });
      // isSilent=false shows the installer's progress on Windows; forceRunAfter restarts the app afterwards
      setImmediate(() => autoUpdater.quitAndInstall(false, true));
    },
  };
}
