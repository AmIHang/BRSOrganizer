// Shapes of the daemon's REST API. The app talks HTTP only and does not import @brsorganizer/core.

export type ItemType = 'todo' | 'pr' | 'event';
export type ItemStatus = 'open' | 'done' | 'archived';
/** `tfs`: Azure DevOps PRs (API or mail fallback); `mail` is legacy. */
export type ItemSource = 'manual' | 'github' | 'calendar' | 'tfs' | 'mail';
export type SyncSourceId = 'github' | 'calendar' | 'tfs' | 'mail';
export type Actor = 'user' | 'claude' | 'copilot' | 'other' | 'sync';

export interface Item {
  id: string;
  type: ItemType;
  title: string;
  notes: string | null;
  link: string | null;
  dueAt: string | null;
  startsAt: string | null;
  endsAt: string | null;
  status: ItemStatus;
  source: ItemSource;
  externalId: string | null;
  meta: Record<string, unknown> | null;
  createdBy: Actor;
  updatedBy: Actor;
  statusChangedBy: Actor;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  lastSeenAt: string | null;
  bsmUrl: string | null;
  otmaUrl: string | null;
}

/** One entry of a row's "…" menu. */
export interface MenuEntry {
  label: string;
  onclick: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

/** GET /api/prs/clone-sync – per PR item id. */
export interface CloneSync {
  cloned: boolean;
  /** Commits on the server not yet in the local clone. */
  behind: number | null;
  remoteGone: boolean;
  /** IIS URLs of the clone's web projects (older daemons: missing). */
  webUrls?: string[];
}

/** What the "new" dialog creates. */
export type NewItem =
  | {
      type: 'todo';
      title: string;
      dueAt: string | null;
      bsmUrl: string | null;
      otmaUrl: string | null;
      /** Instruction for Claude ("An Claude"); stored as the todo's notes. */
      notes: string | null;
      /** Project the new todo is filed under (from the "+" of a project). */
      project?: string | null;
    }
  | { type: 'event'; title: string; startsAt: string; endsAt: string };

export interface Settings {
  syncIntervalMinutes: number;
  daemonPort: number;
  github: { enabled: boolean; includeAuthored: boolean; includeAssigned: boolean };
  calendar: { enabled: boolean; provider: 'ics' | 'outlook'; lookAheadDays: number };
  tfs: { enabled: boolean; collectionUrl: string; includeAuthored: boolean };
  workspace: {
    projectsRoot: string;
    projects: string[];
    hiddenProjects: string[];
    /** OTMA project → customer folder (learned when taking a ticket over as a todo). */
    otmaProjects: Record<string, string>;
    /** BSM customer ID ("STBBRS" of "STBBRSg0034") → customer folder (learned like otmaProjects). */
    bsmProjects: Record<string, string>;
    /** Projects outside the projects folder (TFVC): name → local folder; agents shelve there. */
    projectFolders: Record<string, string>;
  };
  mail: { enabled: boolean; outlookFolder: string; lookBackDays: number };
  /** Folded list parts ("section:<key>", "project:<name>"), kept in the daemon's DB. */
  /** onHold: ids of PRs/todos the user put on hold (greyed out, compact, last). */
  ui: { collapsed: string[]; onHold: string[] };
}

export interface SourceStatus {
  github: 'ready' | 'disabled' | 'missing-token';
  calendar: 'ready' | 'disabled' | 'missing-url';
  tfs: 'ready' | 'disabled' | 'missing-url';
  mail: 'ready' | 'disabled' | 'standby';
}

export interface SyncRun {
  id: number;
  source: SyncSourceId;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean;
  added: number;
  updated: number;
  closed: number;
  reopened: number;
  error: string | null;
}

/** Newer release on GitHub? latest null: could not be checked. */
/** One of the user's open OTMA work packages (GET /api/otma/tickets). */
export interface OtmaTicket {
  key: string;
  url: string;
  title: string;
  /** Linked BSM ticket key, '' if none. */
  bsm: string;
  status: string;
  responsible: string;
  project: string;
  changedAt: string | null;
}

export interface UpdateInfo {
  current: string;
  latest: string | null;
  url: string | null;
  available: boolean;
}

export interface DaemonStatus {
  version: string;
  sources: SourceStatus;
  nextSyncAt: string | null;
  lastRuns: SyncRun[];
}

export interface SecretsStatus {
  githubToken: boolean;
  calendarIcsUrl: boolean;
  tfsToken: boolean;
  /** BSM/OTMA account (same login for both); the password is never sent back. */
  ticketUser: string | null;
  ticketPassword: boolean;
}

/** GET /api/prs/:id – PR details from TFS plus the local checkout. */
export interface PrDetails {
  pr: {
    id: number;
    title: string;
    status: string;
    isDraft: boolean;
    mergeStatus: string | null;
    sourceBranch: string;
    targetBranch: string;
    author: string | null;
    reviewers: Array<{ name: string; vote: string; isGroup: boolean; isMe: boolean }>;
    webUrl: string;
  };
  local:
    | { state: 'not-configured' }
    | { state: 'no-repo'; projectsRoot: string }
    | {
        state: 'ok';
        customer: string;
        repoName: string;
        clonePath: string;
        cloned: boolean;
        managed: boolean;
        solution: string | null;
        webUrls: string[];
        head: { sha: string; subject: string; when: string } | null;
        behind: number | null;
        remoteGone: boolean;
      };
}

/** Leftover of the PR workspace (settings → Aufräumen). */
export interface Leftover {
  /** The folder, or `pool:<name>` for an IIS app pool whose folder is gone. */
  id: string;
  kind: 'pr' | 'todo' | 'pool';
  customer: string;
  path: string;
  pool: string | null;
  /** Why it should rather stay (not preselected). */
  note: string | null;
}

export interface CompleteResult {
  status: string;
  mergeStatus: string | null;
  mergeCommit: string | null;
  approved: boolean;
}

export type StreamEvent =
  | { type: 'items-changed'; data: { reason: string; actor: Actor; ids: string[] } }
  | { type: 'items-added'; data: { source: SyncSourceId; items: Item[] } }
  | { type: 'sync-finished'; data: { source: string; ok: boolean; error: string | null } }
  | { type: 'notice'; data: { title: string; body: string } };
