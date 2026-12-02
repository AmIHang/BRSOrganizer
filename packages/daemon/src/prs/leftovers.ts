import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Item } from '@brsorganizer/core';
import { pullRequestApiUrl } from '@brsorganizer/core';
import { agentSessionName } from './agents.js';
import { CLONE_MARKER, unsavedWork } from './workspace.js';

/** Something the PR workspace left behind that no open item needs any more. */
export interface Leftover {
  /** The folder, or `pool:<name>` for an IIS app pool whose folder is gone. */
  id: string;
  kind: 'pr' | 'todo' | 'pool';
  customer: string;
  /** Folder (for a pool: where its clone was; it no longer exists). */
  path: string;
  /** IIS app pool that goes too; null when none is known. */
  pool: string | null;
  /** Why it should rather stay (not preselected), e.g. unsaved work. */
  note: string | null;
}

export const IIS_CONFIG = join(
  process.env.windir ?? 'C:\\Windows',
  'System32',
  'inetsrv',
  'config',
  'applicationHost.config',
);

/**
 * IIS app pools PR<nr> (Clone-Branch.ps1) with the clone folder of their first web app (null if
 * it has none). Empty without IIS or admin rights (the config is readable for admins only).
 */
export function prAppPools(configFile: string): Map<string, string | null> {
  let xml: string;
  try {
    xml = readFileSync(configFile, 'utf8');
  } catch {
    return new Map();
  }
  const pools = new Map<string, string | null>();
  const section = /<applicationPools>([\s\S]*?)<\/applicationPools>/.exec(xml)?.[1] ?? '';
  for (const m of section.matchAll(/<add\s[^>]*name="(PR\d+)"/g)) pools.set(m[1]!, null);
  const apps =
    /<application\s[^>]*applicationPool="(PR\d+)"[^>]*>\s*<virtualDirectory\s[^>]*physicalPath="([^"]+)"/g;
  for (const [, pool, physical] of xml.matchAll(apps)) {
    if (!pools.has(pool!) || pools.get(pool!)) continue;
    const parts = physical!.split(/[\\/]+/);
    const at = parts.findIndex((p) => p.toLowerCase() === pool!.toLowerCase());
    if (at > 0) pools.set(pool!, parts.slice(0, at + 1).join('\\'));
  }
  return pools;
}

const dirs = (parent: string): string[] => {
  try {
    return readdirSync(parent).filter((n) => {
      try {
        return statSync(join(parent, n)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
};

/**
 * PR clones (<customer>\PR<nr>), agent folders (Todo-<id>, git worktrees and TFVC workspaces)
 * and PR<nr> app pools that belong to no open item. Found by the naming rules of the scripts in
 * the folders BRSOrganizer knows; a git repo without the clone marker is never listed.
 */
export async function findLeftovers(opts: {
  projectsRoot: string;
  projectFolders: Record<string, string>;
  prs: Item[];
  todos: Item[];
  iisConfig: string;
}): Promise<Leftover[]> {
  const prNumber = (pr: Item) => (pr.link ? (pullRequestApiUrl(pr.link)?.id ?? null) : null);
  const openPrs = new Set(opts.prs.filter((p) => p.status === 'open').map(prNumber));
  const knownPrs = new Set(opts.prs.map(prNumber));
  const openPrIds = new Set(opts.prs.filter((p) => p.status === 'open').map((p) => p.id));
  const todos = new Map(opts.todos.map((t) => [agentSessionName(t.id), t]));
  const todoNeeded = (t: Item) =>
    t.status === 'open' || (typeof t.meta?.prItemId === 'string' && openPrIds.has(t.meta.prItemId));

  const out: Leftover[] = [];
  const addTodo = (customer: string, path: string) => {
    const todo = todos.get(basename(path));
    if (todo && todoNeeded(todo)) return;
    out.push({
      id: path,
      kind: 'todo',
      customer,
      path,
      pool: null,
      note: todo ? null : 'kein Todo im Organizer',
    });
  };
  const pools = prAppPools(opts.iisConfig);

  const root = opts.projectsRoot;
  for (const customer of root ? dirs(root) : []) {
    if (customer.startsWith('_') || customer.startsWith('.')) continue;
    const customerDir = join(root, customer);
    for (const name of dirs(customerDir)) {
      const path = join(customerDir, name);
      if (/^Todo-[a-z0-9]{6}$/.test(name)) {
        addTodo(customer, path);
        continue;
      }
      const nr = /^PR(\d+)$/.exec(name)?.[1];
      if (!nr || openPrs.has(Number(nr))) continue;
      const git = join(path, '.git');
      // A repo without the marker is someone else's; a folder without .git is a clone half deleted.
      if (existsSync(git) && !existsSync(join(git, CLONE_MARKER))) continue;
      const note = !existsSync(git) ? null : await unsavedWork(path, Number(nr)).catch(() => null);
      out.push({
        id: path,
        kind: 'pr',
        customer,
        path,
        pool: pools.has(name) ? name : null,
        note: note ?? (knownPrs.has(Number(nr)) ? null : 'kein PR im Organizer'),
      });
    }
  }

  for (const [project, folder] of Object.entries(opts.projectFolders)) {
    const projectDir = folder.replace(/[\\/]+$/, '');
    // Next to the project folder, or outside if that is mapped (see Start-TodoAgent.ps1).
    for (const parent of [
      dirname(projectDir),
      join(homedir(), 'BRSOrganizer-Agents', basename(projectDir)),
    ]) {
      for (const name of dirs(parent)) {
        if (/^Todo-[a-z0-9]{6}$/.test(name)) addTodo(project, join(parent, name));
      }
    }
  }

  const listed = new Set(out.map((l) => l.pool));
  for (const [pool, clonePath] of pools) {
    if (listed.has(pool) || openPrs.has(Number(pool.slice(2)))) continue;
    if (clonePath && existsSync(clonePath)) continue; // a folder elsewhere: not ours to judge
    const customer = clonePath ? basename(dirname(clonePath)) : 'Ohne Ordner';
    out.push({
      id: `pool:${pool}`,
      kind: 'pool',
      customer,
      path: clonePath ?? join(root || homedir(), pool),
      pool,
      note: null,
    });
  }
  return out.sort(
    (a, b) => a.customer.localeCompare(b.customer, 'de') || a.path.localeCompare(b.path, 'de'),
  );
}
