import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildConfig } from '../src/config.ts';
import { prepareWorkspace, resetTicketBranch } from '../src/workspace.ts';
import { makeRepo } from './helpers.ts';
import type { Ticket } from '../src/types.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd }).toString().trim();

/** origin (bare) + the configured clone, whose local main is behind origin/main. */
function staleClone() {
  const dir = mkdtempSync(join(tmpdir(), 'ae-ws-'));
  const seed = makeRepo(dir, 'seed', false);
  const origin = join(dir, 'origin.git');
  git(dir, 'clone', '-q', '--bare', seed, origin);
  const clone = join(dir, 'clone');
  git(dir, 'clone', '-q', origin, clone);
  // Someone else pushes to main after the clone was made.
  writeFileSync(join(seed, 'new.txt'), 'new\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'newer work on main');
  git(seed, 'push', '-q', origin, 'main');
  return { dir, clone, latest: git(seed, 'rev-parse', 'HEAD') };
}

const ticket = (key: string): Ticket => ({ key, summary: 'x', sessions: {}, attempts: {} } as Ticket);

for (const useWorktrees of [false, true]) {
  test(`a new ticket branch starts from the freshly fetched origin/main (worktrees: ${useWorktrees})`, async () => {
    const { dir, clone, latest } = staleClone();
    const cfg = buildConfig({ dataDir: join(dir, 'data'), jira: { boardId: 1 }, git: { useWorktrees }, repositories: [{ name: 'r', path: clone, baseBranch: 'main' }] }, dir, { requireJira: false });
    const repo = cfg.repositories[0];
    assert.notEqual(git(clone, 'rev-parse', 'main'), latest, 'local main is stale');
    const ws = await prepareWorkspace(cfg, repo, ticket('W-1'));
    assert.equal(ws.baseRef, 'origin/main');
    assert.equal(ws.warning, undefined);
    assert.equal(git(ws.worktree, 'rev-parse', 'HEAD'), latest);
    assert.equal(git(clone, 'config', '--default', '', 'branch.W-1.merge'), '', 'the ticket branch does not track main');

    // A re-run resets to the latest origin/main as well.
    const t = { ...ticket('W-1'), branch: ws.branch, worktree: ws.worktree, baseRef: ws.baseRef };
    writeFileSync(join(ws.worktree, 'w.txt'), 'w\n');
    git(ws.worktree, 'add', '-A');
    git(ws.worktree, 'commit', '-qm', 'W-1: work');
    assert.ok(await resetTicketBranch(cfg, repo, t, 'origin/main'));
    assert.equal(git(clone, 'rev-parse', 'W-1'), latest);
  });
}

test('without a reachable origin it falls back and says so; fetchBaseBranch false keeps the local branch', async () => {
  const { dir, clone } = staleClone();
  git(clone, 'remote', 'set-url', 'origin', join(dir, 'gone.git'));
  const cfg = buildConfig({ dataDir: join(dir, 'data'), jira: { boardId: 1 }, repositories: [{ name: 'r', path: clone, baseBranch: 'main' }] }, dir, { requireJira: false });
  const ws = await prepareWorkspace(cfg, cfg.repositories[0], ticket('W-2'));
  assert.equal(ws.baseRef, 'origin/main');
  assert.match(ws.warning ?? '', /could not fetch main in r .*using the last fetched origin\/main/);

  git(clone, 'checkout', '-q', 'main');
  const off = buildConfig({ dataDir: join(dir, 'data2'), jira: { boardId: 1 }, git: { fetchBaseBranch: false }, repositories: [{ name: 'r', path: clone, baseBranch: 'main' }] }, dir, { requireJira: false });
  const ws2 = await prepareWorkspace(off, off.repositories[0], ticket('W-3'));
  assert.equal(ws2.baseRef, 'main');
  assert.equal(git(clone, 'rev-parse', 'W-3'), git(clone, 'rev-parse', 'main'));
});
