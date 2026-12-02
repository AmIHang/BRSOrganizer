import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { BrowserContext, Cookie } from 'playwright-core';
import {
  BSM_ORIGIN,
  BSM_WORKFLOW_PATH,
  BsmLoginRequiredError,
  type BsmHttp,
  type BsmSession,
} from './bsm.js';
import { OTMA_ORIGIN } from './otma.js';

export interface EdgeBsmOptions {
  /** Edge profile of BRSOrganizer (in the data folder), separate from the user's own Edge. */
  profileDir: string;
  /** How long the login window waits for the user. */
  loginTimeoutMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** The stored BSM/OTMA account; with it the login form is filled in without a window. */
  account?: () => { user: string; password: string } | null;
}

/** Keycloak of BSM and OTMA: the only page the stored password is ever typed into. */
const KEYCLOAK_ORIGIN = 'https://auth.boomsoftware.com';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CLOSE_TIMEOUT_MS = 10_000;

/** Ends the Edge processes running on one profile (Playwright passes it as --user-data-dir). */
function killEdge(profileDir: string): Promise<void> {
  const script =
    'Get-CimInstance Win32_Process -Filter "Name=\'msedge.exe\'" | ' +
    'Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:BRS_EDGE_PROFILE) } | ' +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -PassThru -ErrorAction SilentlyContinue } | ' +
    // Stop-Process returns before the process is gone; the profile lock is freed only then.
    'Wait-Process -Timeout 15 -ErrorAction SilentlyContinue';
  return new Promise((resolve) =>
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        // The path travels in the environment: no quoting of user paths in the command.
        env: { ...process.env, BRS_EDGE_PROFILE: `--user-data-dir=${profileDir}` },
        windowsHide: true,
        timeout: 30_000,
      },
      () => resolve(),
    ),
  );
}

/** BSM and OTMA run on the same web framework (same API, same Keycloak login). */
interface System {
  origin: string;
  label: 'BSM' | 'OTMA';
}

function httpFor(ctx: BrowserContext, { origin, label }: System): BsmHttp {
  return {
    async runWorkflow(body) {
      const res = await ctx.request.post(`${origin}${BSM_WORKFLOW_PATH}`, {
        data: body,
        headers: { Accept: 'application/json' },
        maxRedirects: 0,
        timeout: 30_000,
      });
      // Without a session BSM answers 200 with an HTML page that starts the OAuth login, OTMA 401.
      const type = res.headers()['content-type'] ?? '';
      if (res.status() === 401 || res.status() === 403 || res.status() === 302) {
        throw new BsmLoginRequiredError(label);
      }
      if (!type.includes('json')) {
        if (type.includes('html')) throw new BsmLoginRequiredError(label);
        throw new Error(`${label}: unerwartete Antwort (${res.status()} ${type})`);
      }
      if (!res.ok()) throw new Error(`${label}: HTTP ${res.status()}`);
      return res.json() as Promise<unknown>;
    },
    async download(path) {
      if (!path.startsWith('/')) throw new Error(`${label}: path must start with /`);
      const res = await ctx.request.get(`${origin}${path}`, {
        maxRedirects: 0,
        timeout: 30_000,
      });
      if (!res.ok()) throw new Error(`${label}: HTTP ${res.status()} for an attachment`);
      return res.body();
    },
  };
}

/**
 * BSM and OTMA through Microsoft Edge (playwright-core, installed Edge, no browser download). Requests
 * run in a headless Edge with BRSOrganizer's own profile, so the systems see the user's login
 * cookies. Without a valid login, a visible Edge window opens on the system for the user to sign
 * in (Keycloak, one login for both); the request then runs in that window's session. Cookies stay in the profile and,
 * for session cookies, in this process's memory – never on disk elsewhere, never in logs.
 */
export function edgeTicketSessions(options: EdgeBsmOptions): { bsm: BsmSession; otma: BsmSession } {
  const loginTimeoutMs = options.loginTimeoutMs ?? 5 * 60_000;
  const log = options.log ?? (() => undefined);
  // Session cookies (no expiry) do not survive closing Edge, and a temporary profile has none at
  // all: the cookies of the last run are carried to the next one.
  let lastCookies: Cookie[] = [];
  // One Edge per profile at a time: runs are serialized.
  let queue: Promise<unknown> = Promise.resolve();
  const tempProfiles = new Map<BrowserContext, string>();

  /** Temporary profiles a stuck Edge kept open when they were closed. */
  const removeTempProfiles = async () => {
    const parent = dirname(options.profileDir);
    const prefix = `${basename(options.profileDir)}-tmp-`;
    const names = await readdir(parent).catch(() => [] as string[]);
    for (const name of names.filter((n) => n.startsWith(prefix))) {
      await rm(join(parent, name), { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const launch = async (headless: boolean) => {
    const { chromium } = await import('playwright-core');
    const open = (dir: string) =>
      chromium.launchPersistentContext(dir, {
        channel: 'msedge',
        headless,
        ...(headless ? {} : { viewport: null }),
      });
    let ctx: BrowserContext | undefined;
    // A leftover Edge still holds the profile: one that was still shutting down after a hung
    // close, or one of a daemon that was killed. Runs are serialized, so it is never in use.
    // After a hung close the lock was seen to outlive one kill: retry with growing pauses (~15 s).
    for (let attempt = 0; !ctx; attempt++) {
      try {
        ctx = await open(options.profileDir);
      } catch (err) {
        const locked = err instanceof Error && /ProcessSingleton|already in use/i.test(err.message);
        if (!locked) throw err;
        if (attempt === 3) {
          // The hung Edge can be stuck exiting (HasExited, yet still holding its handles) and no
          // kill ends it: run in a profile of its own, with the cookies of the last run.
          log('Edge profile stays locked, using a temporary profile');
          await removeTempProfiles();
          const dir = await mkdtemp(`${options.profileDir}-tmp-`);
          ctx = await open(dir);
          tempProfiles.set(ctx, dir);
          break;
        }
        log('Edge profile still in use, ending the leftover Edge', { attempt });
        await killEdge(options.profileDir);
        await sleep(1_000 * 2 ** attempt);
      }
    }
    const now = Date.now() / 1000;
    const valid = lastCookies.filter((c) => c.expires === -1 || c.expires > now);
    if (valid.length) await ctx.addCookies(valid);
    return ctx;
  };

  /**
   * Edge sometimes never finishes closing (seen with headless Edge once another automated Edge
   * was left over). Unbounded, every later run would queue behind it forever; the hung Edge also
   * keeps the profile locked, so it is ended.
   */
  const close = async (ctx: BrowserContext) => {
    const closed = await Promise.race([
      ctx.close().then(
        () => true,
        () => true,
      ),
      sleep(CLOSE_TIMEOUT_MS).then(() => false),
    ]);
    const temp = tempProfiles.get(ctx);
    tempProfiles.delete(ctx);
    if (!closed) {
      log('Edge did not close, ending its processes');
      await killEdge(temp ?? options.profileDir);
    }
    // A stuck Edge keeps its files open; then the folder stays until the next fallback removes it.
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  };

  const remember = async (ctx: BrowserContext) => {
    try {
      lastCookies = await ctx.cookies();
    } catch {
      // context already gone
    }
  };

  /**
   * Opens the system in `ctx` (which starts the OAuth login) and runs `fn` once the page is back on
   * the system with a session. Undefined when the deadline passes; throws when the window was closed.
   */
  async function viaLogin<T>(
    system: System,
    ctx: BrowserContext,
    fn: (http: BsmHttp) => Promise<T>,
    timeoutMs: number,
    visible: boolean,
  ): Promise<{ result: T } | undefined> {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(`${system.origin}/`).catch(() => undefined);
    if (visible) await page.bringToFront().catch(() => undefined);
    const deadline = Date.now() + timeoutMs;
    // Once per attempt: a wrong password must not run into Keycloak's lockout.
    let filled = visible;
    for (;;) {
      if (page.isClosed()) {
        throw new Error(`${system.label}-Anmeldung abgebrochen (Fenster geschlossen)`);
      }
      const url = page.url();
      const onSystem = url.startsWith(`${system.origin}/`) && !/loginoa|LoginOAuth/i.test(url);
      if (onSystem) {
        try {
          return { result: await fn(httpFor(ctx, system)) };
        } catch (err) {
          if (!(err instanceof BsmLoginRequiredError)) throw err;
        }
      }
      if (!filled && new URL(url).origin === KEYCLOAK_ORIGIN) {
        const account = options.account?.();
        if (!account) filled = true;
        else if (await page.locator('#kc-form-login').count()) {
          filled = true;
          await page.fill('#username', account.user);
          await page.fill('#password', account.password);
          // Keeps the SSO login in the profile, so later runs need no password.
          await page.check('#rememberMe').catch(() => undefined);
          await page.click('#kc-login');
          log(`${system.label} login with the stored account`);
        }
      }
      if (Date.now() > deadline) return undefined;
      await sleep(visible ? 2_000 : 500);
    }
  }

  async function run<T>(system: System, fn: (http: BsmHttp) => Promise<T>): Promise<T> {
    const headless = await launch(true);
    try {
      try {
        return await fn(httpFor(headless, system));
      } catch (err) {
        if (!(err instanceof BsmLoginRequiredError)) throw err;
      }
      // No session (e.g. after a restart), but the Keycloak SSO login in the profile
      // usually still holds: the OAuth redirects then log in without any user input.
      const silent = await viaLogin(system, headless, fn, 15_000, false);
      if (silent) {
        log(`${system.label} session renewed via SSO`);
        return silent.result;
      }
    } finally {
      await remember(headless);
      await close(headless);
    }

    log(`${system.label} login required, opening Edge for the user`);
    const ctx = await launch(false);
    try {
      const done = await viaLogin(system, ctx, fn, loginTimeoutMs, true);
      if (!done) throw new Error(`${system.label}-Anmeldung nicht abgeschlossen (Zeitlimit)`);
      log(`${system.label} login done`);
      return done.result;
    } finally {
      await remember(ctx);
      await close(ctx);
    }
  }

  const session =
    (system: System): BsmSession =>
    <T>(fn: (http: BsmHttp) => Promise<T>): Promise<T> => {
      const next = queue
        .then(
          () => run(system, fn),
          () => run(system, fn),
        )
        .catch((err: unknown) => {
          // Edge/Playwright errors as "<system>: <first line>", so the user sees what failed
          // instead of an internal error (the call log behind it is long and of no use there).
          if (!(err instanceof Error) || err.message.startsWith(system.label)) throw err;
          throw new Error(`${system.label}: ${err.message.split('\n')[0]}`, { cause: err });
        });
      queue = next.catch(() => undefined);
      return next;
    };
  return {
    bsm: session({ origin: BSM_ORIGIN, label: 'BSM' }),
    otma: session({ origin: OTMA_ORIGIN, label: 'OTMA' }),
  };
}
