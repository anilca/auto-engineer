import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { SpecTool } from './agent/flavor.ts';

export interface DependencyLinkType {
  /** Jira link type name, e.g. "Blocks". */
  name: string;
  /**
   * Which side of the link means "this issue waits for the other one".
   * Blocks: inward ("is blocked by") → "inward". Depends: outward ("depends on") → "outward".
   */
  waitsOn: 'inward' | 'outward';
}

export interface RepositoryConfig {
  name: string;
  path: string;
  baseBranch: string;
  /** A ticket matches when any listed project key, component or label matches. */
  match?: { projects?: string[]; components?: string[]; labels?: string[] };
}

export interface Config {
  configDir: string;
  dataDir: string;
  server: { host: string; port: number };
  jira: {
    baseUrl: string;
    email: string;
    apiToken: string;
    boardId: number;
    /** Extra JQL ANDed to the board filter. */
    jql: string;
    pollIntervalMinutes: number;
    dependencyLinkTypes: DependencyLinkType[];
    priorityOrder: string[];
    maxAttachmentMB: number;
    fetchLinkedIssues: boolean;
    fetchConfluencePages: boolean;
    /** Also read the parent's other children (sibling tickets). */
    fetchSiblings: boolean;
    maxSiblings: number;
  };
  repositories: RepositoryConfig[];
  defaultRepository?: string;
  git: {
    /** false (default): work directly in the repository checkout, one ticket at a time. */
    useWorktrees: boolean;
    /** Branch name template; placeholders {key} and {slug}. Default "{key}" → e.g. PROJ-123. */
    branchTemplate: string;
    /** Base a dependent ticket's branch on its (single) dependency's branch. */
    stackOnDependencies: boolean;
    /** Fetch origin/<baseBranch> before creating a ticket branch (or resetting it on a re-run) and start from it. */
    fetchBaseBranch: boolean;
    /**
     * Commits from the last N days in every configured repository are written to context/changes.md:
     * commits that mention the ticket, its parent, siblings or linked issues, plus recent commits on each base branch. 0 = off.
     */
    changeHistoryDays: number;
    /** Most commits listed per repository and section in changes.md. */
    maxHistoryCommits: number;
    commitAfterVerify: boolean;
  };
  claude: {
    command: string;
    model?: string;
    /** Reasoning effort passed as --effort. Unset: Claude Code's own settings decide. */
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    permissionMode: 'acceptEdits' | 'auto' | 'bypassPermissions' | 'dontAsk' | 'default';
    allowedTools: string[];
    /** Appended to allowedTools (lists in the config file replace the defaults; this one adds to them). */
    extraAllowedTools: string[];
    disallowedTools: string[];
    maxBudgetUsdPerStage?: number;
    stageTimeoutMinutes: number;
    extraArgs: string[];
  };
  /**
   * Outward actions, all off by default. When on, they still only run when you click the
   * button in the dashboard and confirm the preview; nothing is created or pushed on its own.
   */
  actions: {
    createTickets: {
      enabled: boolean;
      /** Jira project for new tickets; default: the project of the ticket the question came from. */
      projectKey?: string;
      issueType: string;
      /** Put the new ticket under the same parent (epic) as the original ticket. */
      sameParent: boolean;
      assignToMe: boolean;
    };
    pullRequests: {
      enabled: boolean;
      /** Open pull requests as drafts. */
      draft: boolean;
      /** "auto" picks GitHub (gh CLI) or Azure DevOps (az CLI) from the origin URL. */
      provider: 'auto' | 'github' | 'azure-devops';
    };
  };
  workflow: {
    /**
     * "auto": tickets are picked up and worked in order automatically.
     * "manual": nothing starts on its own; only tickets you start ("Work on this now",
     * Retry, Re-run) run. Jira is still synced so you can pick from the dashboard.
     */
    mode: 'auto' | 'manual';
    /** "openspec" = OpenSpec (openspec.dev), "pocock" = spec file + Matt Pocock's implement skill. */
    specTool: SpecTool;
    /** Where Matt Pocock's skill folders live (pocock flow). */
    pocockSkillsDir: string;
    maxParallel: number;
    /** low = escalate more, high = decide almost everything alone. */
    autonomy: 'low' | 'balanced' | 'high';
    verifyFixAttempts: number;
    archiveAfterVerify: boolean;
    initOpenSpecIfMissing: 'ask' | 'always' | 'never';
    /** Only work tickets in these Jira status categories (to do / in progress). */
    statusCategories: string[];
  };
}

const DEFAULTS = {
  server: { host: '127.0.0.1', port: 4317 },
  jira: {
    jql: 'assignee = currentUser() AND statusCategory != Done',
    pollIntervalMinutes: 15,
    dependencyLinkTypes: [
      { name: 'Blocks', waitsOn: 'inward' },
      { name: 'Dependency', waitsOn: 'outward' },
      { name: 'Depends', waitsOn: 'outward' },
    ],
    priorityOrder: ['Highest', 'Blocker', 'Critical', 'High', 'Major', 'Medium', 'Low', 'Minor', 'Lowest', 'Trivial'],
    maxAttachmentMB: 10,
    fetchLinkedIssues: true,
    fetchConfluencePages: true,
    fetchSiblings: true,
    maxSiblings: 30,
  },
  git: { useWorktrees: false, branchTemplate: '{key}', stackOnDependencies: true, fetchBaseBranch: true, commitAfterVerify: true, changeHistoryDays: 90, maxHistoryCommits: 30 },
  claude: {
    command: 'claude',
    permissionMode: 'acceptEdits',
    allowedTools: [
      'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Skill', 'TodoWrite', 'Task',
      'Bash(openspec *)', 'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)',
      'Bash(git add*)', 'Bash(git commit*)', 'Bash(git show*)',
      'Bash(npm *)', 'Bash(npx *)', 'Bash(pnpm *)', 'Bash(yarn *)', 'Bash(node *)',
      'Bash(ls*)', 'Bash(cat *)', 'Bash(mkdir *)',
    ],
    extraAllowedTools: [] as string[],
    disallowedTools: ['Bash(git push*)', 'Bash(git checkout*)', 'Bash(git switch*)', 'Bash(git reset --hard*)', 'AskUserQuestion'],
    stageTimeoutMinutes: 60,
    extraArgs: [] as string[],
  },
  actions: {
    createTickets: { enabled: false, issueType: 'Task', sameParent: true, assignToMe: true },
    pullRequests: { enabled: false, draft: true, provider: 'auto' },
  },
  workflow: {
    mode: 'auto',
    specTool: 'openspec',
    pocockSkillsDir: '~/.agents/skills',
    maxParallel: 1,
    autonomy: 'balanced',
    verifyFixAttempts: 2,
    archiveAfterVerify: false,
    initOpenSpecIfMissing: 'ask',
    statusCategories: ['To Do', 'In Progress', 'new', 'indeterminate'],
  },
};

function expandHome(p: string): string {
  return p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge where arrays and scalars from `over` replace those in `base`. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObject(base) || !isObject(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export class ConfigError extends Error {}

export function loadConfig(path: string, opts: { requireJira?: boolean } = {}): Config {
  const configPath = resolve(path);
  if (!existsSync(configPath)) {
    throw new ConfigError(`Config file not found: ${configPath}. Copy auto-engineer.config.example.json to start.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new ConfigError(`Config is not valid JSON (${configPath}): ${(e as Error).message}`);
  }
  return buildConfig(raw, dirname(configPath), opts);
}

export function buildConfig(raw: unknown, configDir: string, opts: { requireJira?: boolean } = {}): Config {
  if (!isObject(raw)) throw new ConfigError('Config must be a JSON object');
  const merged = deepMerge(DEFAULTS as unknown as Record<string, unknown>, raw) as Record<string, any>;
  const rel = (p: string) => (isAbsolute(expandHome(p)) ? expandHome(p) : resolve(configDir, p));

  const jira = merged.jira ?? {};
  const cfg: Config = {
    configDir,
    dataDir: rel(merged.dataDir ?? '.auto-engineer'),
    server: merged.server,
    jira: {
      ...jira,
      baseUrl: String(jira.baseUrl ?? process.env.JIRA_BASE_URL ?? '').replace(/\/+$/, ''),
      email: String(jira.email ?? process.env.JIRA_EMAIL ?? ''),
      apiToken: String(process.env.JIRA_API_TOKEN ?? jira.apiToken ?? ''),
      boardId: Number(jira.boardId),
    },
    repositories: (merged.repositories ?? []).map((r: any) => ({
      name: String(r.name),
      path: rel(String(r.path)),
      baseBranch: String(r.baseBranch ?? 'main'),
      match: r.match,
    })),
    defaultRepository: merged.defaultRepository,
    git: merged.git,
    claude: merged.claude,
    actions: merged.actions,
    workflow: { ...merged.workflow, pocockSkillsDir: rel(String(merged.workflow.pocockSkillsDir)) },
  };

  const errors: string[] = [];
  if (opts.requireJira !== false) {
    if (!cfg.jira.baseUrl) errors.push('jira.baseUrl (or JIRA_BASE_URL) is required');
    if (!cfg.jira.email) errors.push('jira.email (or JIRA_EMAIL) is required');
    if (!cfg.jira.apiToken) errors.push('JIRA_API_TOKEN env var is required (keep it out of the config file)');
    if (!Number.isFinite(cfg.jira.boardId) || cfg.jira.boardId <= 0) errors.push('jira.boardId must be a positive number');
  }
  if (cfg.repositories.length === 0) errors.push('at least one entry in "repositories" is required');
  const names = new Set(cfg.repositories.map((r) => r.name));
  if (cfg.defaultRepository && !names.has(cfg.defaultRepository)) {
    errors.push(`defaultRepository "${cfg.defaultRepository}" is not in repositories`);
  }
  if (!cfg.git.branchTemplate.includes('{key}')) errors.push('git.branchTemplate must contain {key}');
  if (cfg.workflow.maxParallel < 1) errors.push('workflow.maxParallel must be >= 1');
  if (!['auto', 'manual'].includes(cfg.workflow.mode)) errors.push('workflow.mode must be auto|manual');
  if (!['openspec', 'pocock'].includes(cfg.workflow.specTool)) errors.push('workflow.specTool must be openspec|pocock');
  if (!['auto', 'github', 'azure-devops'].includes(cfg.actions.pullRequests.provider)) {
    errors.push('actions.pullRequests.provider must be auto|github|azure-devops');
  }
  if (cfg.claude.effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(cfg.claude.effort)) {
    errors.push('claude.effort must be low|medium|high|xhigh|max');
  }
  if (!['low', 'balanced', 'high'].includes(cfg.workflow.autonomy)) errors.push('workflow.autonomy must be low|balanced|high');
  if (errors.length) throw new ConfigError('Invalid config:\n  - ' + errors.join('\n  - '));
  return cfg;
}
