import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Config, RepositoryConfig } from './config.ts';
import type { Ticket } from './types.ts';

const exec = promisify(execFile);

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, maxBuffer: 20 * 1024 * 1024 });
  return stdout.trim();
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/** Returns the matching repository, or null if it is ambiguous (caller asks the user). */
export function selectRepository(cfg: Config, t: Ticket): RepositoryConfig | null {
  if (t.repo) return cfg.repositories.find((r) => r.name === t.repo) ?? null;
  if (cfg.repositories.length === 1) return cfg.repositories[0];
  const project = t.key.split('-')[0];
  const lower = (xs: string[] = []) => xs.map((x) => x.toLowerCase());
  for (const r of cfg.repositories) {
    const m = r.match;
    if (!m) continue;
    if (lower(m.projects).includes(project.toLowerCase())) return r;
    if (lower(m.components).some((c) => lower(t.components).includes(c))) return r;
    if (lower(m.labels).some((l) => lower(t.labels).includes(l))) return r;
  }
  return cfg.repositories.find((r) => r.name === cfg.defaultRepository) ?? null;
}

export function branchName(cfg: Config, t: Ticket): string {
  const slug = t.summary
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40)
    .replace(/-$/, '');
  return cfg.git.branchTemplate.replaceAll('{key}', t.key).replaceAll('{slug}', slug).replace(/-+$/, '');
}

export interface Workspace {
  worktree: string;
  branch: string;
}

/**
 * Prepares the ticket's working directory.
 *
 * Without worktrees the ticket branch is checked out in the repository itself.
 * Uncommitted changes are never lost: on another auto-engineer ticket branch
 * (`managedBranches`) they are committed as WIP; on any other branch (your own
 * work) we refuse to switch.
 */
export async function prepareWorkspace(
  cfg: Config, repo: RepositoryConfig, t: Ticket, baseRef?: string, managedBranches: string[] = [],
): Promise<Workspace> {
  if (!existsSync(repo.path)) throw new Error(`repository path does not exist: ${repo.path}`);
  if (!(await gitOk(repo.path, ['rev-parse', '--git-dir']))) throw new Error(`not a git repository: ${repo.path}`);
  const branch = t.branch ?? branchName(cfg, t);
  const base = baseRef ?? repo.baseBranch;
  const branchExists = await gitOk(repo.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);

  if (!cfg.git.useWorktrees) {
    const current = await git(repo.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (current !== branch) {
      const dirty = await git(repo.path, ['status', '--porcelain']);
      if (dirty) {
        if (!managedBranches.includes(current)) {
          throw new Error(`${repo.name} has uncommitted changes on branch "${current}" (not managed by auto-engineer). Commit or stash them, then retry.`);
        }
        await git(repo.path, ['add', '-A']);
        await git(repo.path, ['commit', '-m', `${current}: WIP (auto-engineer switched to ${branch})`]);
      }
      if (branchExists) await git(repo.path, ['checkout', branch]);
      else await git(repo.path, ['checkout', '-b', branch, base]);
    }
    return { worktree: repo.path, branch };
  }

  const worktree = t.worktree ?? join(cfg.dataDir, 'worktrees', repo.name, t.key);
  if (existsSync(join(worktree, '.git'))) return { worktree, branch };
  mkdirSync(join(cfg.dataDir, 'worktrees', repo.name), { recursive: true });
  await git(repo.path, ['worktree', 'prune']);
  if (branchExists) await git(repo.path, ['worktree', 'add', worktree, branch]);
  else await git(repo.path, ['worktree', 'add', '-b', branch, worktree, base]);
  return { worktree, branch };
}

/**
 * Resets a ticket branch to `baseRef` so a re-run starts clean. The previous tip is kept
 * under refs/auto-engineer/backups/<KEY>/<timestamp> (recover with `git branch <name> <ref>`).
 * Returns the backup ref, or null when the branch did not exist yet.
 *
 * Never discards the user's work: in a shared checkout it refuses when the branch is
 * checked out with uncommitted changes.
 */
export async function resetTicketBranch(
  cfg: Config, repo: RepositoryConfig, t: Ticket, baseRef: string,
): Promise<string | null> {
  if (!t.branch) return null;
  if (!(await gitOk(repo.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${t.branch}`]))) return null;
  const backup = `refs/auto-engineer/backups/${t.key}/${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await git(repo.path, ['update-ref', backup, `refs/heads/${t.branch}`]);

  // Worktree mode: the ticket's own folder; it only ever holds this ticket's work.
  if (cfg.git.useWorktrees && t.worktree && existsSync(join(t.worktree, '.git'))) {
    await git(t.worktree, ['reset', '--hard', baseRef]);
    await git(t.worktree, ['clean', '-fd']);
    return backup;
  }
  // Shared checkout: only touch the working tree when it is clean and on this branch.
  const current = await git(repo.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current === t.branch) {
    if (await git(repo.path, ['status', '--porcelain'])) {
      throw new Error(`${repo.name} has uncommitted changes on ${t.branch}; commit or discard them before re-running.`);
    }
    await git(repo.path, ['reset', '--hard', baseRef]);
  } else {
    await git(repo.path, ['branch', '-f', t.branch, baseRef]);
  }
  return backup;
}

export function hasOpenSpec(dir: string): boolean {
  return existsSync(join(dir, 'openspec'));
}

/** Commits any uncommitted changes. Returns true if a commit was made. */
export async function commitAll(dir: string, message: string): Promise<boolean> {
  const status = await git(dir, ['status', '--porcelain']);
  if (!status) return false;
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', message]);
  return true;
}
