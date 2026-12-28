import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, makeRepo } from './helpers.ts';
import { DEMO_ISSUES, demoScript } from '../src/demo.ts';

test('happy path: context → explore → plan → implement → verify → done on a plain ticket-key branch', async () => {
  const { orch, drain, t, agent, cfg, repo } = setup([
    { key: 'A-1', summary: 'Add thing', comments: [{ author: 'PO', text: 'Please hurry' }], attachments: [{ filename: 'spec.txt', content: 'details' }] },
  ]);
  await orch.sync();
  await drain();
  const tk = t('A-1');
  assert.equal(tk.status, 'done', tk.statusReason);
  assert.equal(tk.stage, 'done');
  assert.deepEqual(agent.calls.map((c) => c.stage), ['explore', 'plan', 'implement', 'verify']);
  assert.equal(tk.changeName, 'a-1-demo-change');
  assert.equal(tk.branch, 'A-1');
  assert.equal(tk.worktree, repo, 'works directly in the repository');
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo }).toString().trim(), 'A-1');
  // Original OpenSpec (default): explore notes go to the ticket context dir, propose gets them as input.
  const notes = join(cfg.dataDir, 'tickets', 'A-1', 'context', 'exploration.md');
  assert.equal(tk.explorationPath, notes);
  assert.ok(existsSync(notes));
  assert.match(agent.calls[0].prompt, /Use the openspec-explore skill/);
  assert.match(agent.calls[1].prompt, /Use the openspec-propose skill/);
  assert.ok(agent.calls[1].prompt.includes(notes));
  assert.doesNotMatch(agent.calls[1].prompt, /--exploration/);
  assert.match(agent.calls[2].prompt, /Use the openspec-apply-change skill/);
  assert.match(agent.calls[3].prompt, /openspec-verify-change[\s\S]*not available[\s\S]*openspec validate/);
  const log = execFileSync('git', ['log', '--oneline', '-1'], { cwd: tk.worktree! }).toString();
  assert.match(log, /A-1: Add thing/);
  const ctx = readFileSync(join(cfg.dataDir, 'tickets', 'A-1', 'context', 'ticket.md'), 'utf8');
  assert.match(ctx, /Please hurry/);
  assert.match(ctx, /Acceptance Criteria/);
  assert.equal(readFileSync(join(cfg.dataDir, 'tickets', 'A-1', 'context', 'attachments', '1-spec.txt'), 'utf8'), 'details');
  // implement prompt carries the change name from planning
  assert.match(agent.calls[2].prompt, /a-1-demo-change/);
});

test('re-running from explore clears the old exploration and change name', async () => {
  const { orch, drain, t } = setup([{ key: 'X-1', summary: 'x' }]);
  await orch.sync();
  await drain();
  assert.ok(t('X-1').explorationPath && t('X-1').changeName);
  orch.pause();
  await orch.rerunFrom('X-1', 'explore');
  assert.equal(t('X-1').explorationPath, undefined);
  assert.equal(t('X-1').changeName, undefined);
  assert.equal(t('X-1').stage, 'explore');
});

test('worktree mode still works when enabled', async () => {
  const { orch, drain, t, cfg } = setup([{ key: 'WT-1', summary: 'Worktree thing' }], () => ({}), { git: { useWorktrees: true, branchTemplate: 'feature/{key}-{slug}' }, workflow: { maxParallel: 2 } });
  assert.equal(orch.maxParallel(), 2);
  await orch.sync();
  await drain();
  const tk = t('WT-1');
  assert.equal(tk.status, 'done', tk.statusReason);
  assert.equal(tk.branch, 'feature/WT-1-worktree-thing');
  assert.ok(tk.worktree!.startsWith(join(cfg.dataDir, 'worktrees')));
  assert.ok(existsSync(join(tk.worktree!, 'WT-1.txt')));
});

test('without worktrees only one ticket runs at a time, even if maxParallel is higher', () => {
  const { orch } = setup([], () => ({}), { workflow: { maxParallel: 3 } });
  assert.equal(orch.maxParallel(), 1);
});

test("never switches away from the user's own uncommitted work", async () => {
  const { orch, drain, t, repo } = setup([{ key: 'U-1', summary: 'x' }]);
  execFileSync('git', ['checkout', '-qb', 'my-own-work'], { cwd: repo });
  writeFileSync(join(repo, 'draft.txt'), 'unsaved idea');
  await orch.sync();
  await drain();
  assert.equal(t('U-1').status, 'failed');
  assert.match(t('U-1').statusReason!, /uncommitted changes on branch "my-own-work"/);
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo }).toString().trim(), 'my-own-work');
  assert.equal(readFileSync(join(repo, 'draft.txt'), 'utf8'), 'unsaved idea');
  // After the user commits, retry works.
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'mine'], { cwd: repo });
  orch.retry('U-1');
  await drain();
  assert.equal(t('U-1').status, 'done');
});

test('demo board: ordering, blocking question, resume, dependency stacking, external blocker, failure', async () => {
  const { orch, drain, t, agent, store } = setup(DEMO_ISSUES, demoScript);
  await orch.sync();
  // DEMO-1 inherits Highest from DEMO-3 → order starts with DEMO-1 / DEMO-2 (both Highest), DEMO-3 waits.
  assert.equal(t('DEMO-3').status, 'blocked');
  assert.match(t('DEMO-3').statusReason!, /waiting for DEMO-1/);
  assert.equal(t('DEMO-4').status, 'blocked');
  assert.match(t('DEMO-4').statusReason!, /OTHER-9/);
  assert.ok(t('DEMO-1').order! < t('DEMO-5').order!);

  await drain();
  assert.equal(t('DEMO-1').status, 'awaiting_input');
  assert.equal(t('DEMO-2').status, 'done');
  assert.equal(t('DEMO-5').status, 'failed');
  assert.equal(t('DEMO-5').stage, 'implement');
  assert.equal(t('DEMO-3').status, 'blocked');
  assert.equal(t('DEMO-1').decisions[0].topic, 'Endpoint path');

  const open = store.openQuestions('DEMO-1');
  assert.equal(open.length, 3);
  assert.equal(open.filter((q) => q.ticketDraft).length, 1, 'one demo question proposes a separate ticket');
  const blocking = open.find((q) => q.blocking)!;
  orch.answer(blocking.id, 'Stream all rows');
  assert.notEqual(t('DEMO-1').status, 'awaiting_input');
  await drain();

  const resumed = agent.calls.find((c) => c.key === 'DEMO-1' && c.stage === 'explore' && c.resume);
  assert.equal(resumed?.resume, 'sess-DEMO-1-explore');
  assert.match(resumed!.prompt, /Stream all rows/);
  assert.equal(t('DEMO-1').status, 'done');
  assert.equal(t('DEMO-3').status, 'done');
  // DEMO-3 is based on DEMO-1's branch (throws if not an ancestor)
  execFileSync('git', ['merge-base', '--is-ancestor', 'DEMO-1', 'DEMO-3'], { cwd: t('DEMO-3').worktree! });
  assert.match(execFileSync('git', ['show', 'DEMO-3:DEMO-1.txt'], { cwd: t('DEMO-3').worktree! }).toString(), /implemented DEMO-1/);
  // DEMO-5 failed mid-implement with uncommitted files: they were saved as a WIP commit on its own branch before switching.
  assert.match(execFileSync('git', ['log', '--oneline', 'DEMO-5'], { cwd: t('DEMO-5').worktree! }).toString(), /DEMO-5: WIP/);

  // Non-blocking questions stay open but do not block.
  assert.equal(store.openQuestions('DEMO-1').length, 2);

  // External blocker: ignore it and the ticket runs.
  orch.ignoreDependencies('DEMO-4');
  await drain();
  assert.equal(t('DEMO-4').status, 'done');

  // Failed ticket: retry succeeds (script fails only the first call).
  orch.retry('DEMO-5');
  await drain();
  assert.equal(t('DEMO-5').status, 'done');
});

test('stop interrupts running stages; work-on runs one ticket while paused; resume continues the session', async () => {
  const { orch, drain, t, agent } = setup([{ key: 'S-1', summary: 'one', priority: 'High' }, { key: 'S-2', summary: 'two', priority: 'Low' }], () => ({}), {}, 400);
  await orch.sync();
  orch.tick(); // context S-1
  await orch.idle();
  orch.tick(); // explore S-1 starts (400ms)
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(orch.isRunning('S-1'));
  orch.stop();
  await orch.idle();
  assert.equal(t('S-1').status, 'interrupted');
  assert.equal(t('S-1').resume, true);
  assert.equal(orch.store.state.runtime.paused, true);

  // Paused: nothing runs on its own.
  orch.tick();
  assert.equal(orch.isRunning('S-1') || orch.isRunning('S-2'), false);

  // "Work on S-2 now" runs S-2 to completion even while paused; S-1 stays.
  await orch.workOn('S-2');
  await drain();
  assert.equal(t('S-2').status, 'done');
  assert.equal(t('S-1').status, 'interrupted');

  orch.resume();
  await drain();
  assert.equal(t('S-1').status, 'done');
  const calls = agent.calls.filter((c) => c.key === 'S-1' && c.stage === 'explore');
  assert.equal(calls.at(-1)!.resume, 'sess-S-1-explore');
});

test('asks which repository when no rule matches, then uses the answer', async () => {
  const { orch, drain, t, store, dir, cfg } = setup([{ key: 'R-1', summary: 'where?' }]);
  const second = makeRepo(dir, 'other');
  cfg.repositories.push({ name: 'other', path: second, baseBranch: 'main' });
  await orch.sync();
  await drain();
  assert.equal(t('R-1').status, 'awaiting_input');
  const q = store.openQuestions('R-1')[0];
  assert.equal(q.kind, 'repo');
  assert.deepEqual(q.options, ['repo', 'other']);
  assert.throws(() => orch.answer(q.id, 'nope'), /unknown repository/);
  orch.answer(q.id, 'other');
  await drain();
  assert.equal(t('R-1').status, 'done');
  assert.equal(t('R-1').repo, 'other');
});

test('asks before initialising OpenSpec in a repo without openspec/', async () => {
  const { orch, drain, t, store, dir, cfg, agent } = setup([{ key: 'O-1', summary: 'init' }]);
  cfg.repositories[0].path = makeRepo(dir, 'plain', false);
  await orch.sync();
  await drain();
  const q = store.openQuestions('O-1')[0];
  assert.equal(q.kind, 'openspec-init');
  orch.answer(q.id, 'Initialise OpenSpec');
  await drain();
  assert.equal(t('O-1').status, 'done');
  assert.match(agent.calls[0].prompt, /openspec init --tools claude/);
});

test('other configured repositories are passed read-only and listed in the system prompt', async () => {
  const { orch, drain, t, cfg, agent, dir } = setup([{ key: 'RO-1', summary: 'x' }]);
  const backend = makeRepo(dir, 'backend');
  cfg.repositories.push({ name: 'backend', path: backend, baseBranch: 'main', match: {} } as any, { name: 'gone', path: join(dir, 'missing'), baseBranch: 'main', match: {} } as any);
  cfg.defaultRepository = 'repo';
  await orch.sync();
  await drain();
  assert.equal(t('RO-1').status, 'done', t('RO-1').statusReason);
  for (const c of agent.calls) {
    assert.deepEqual(c.readOnlyDirs, [backend], 'only other, existing repos; never the ticket repo');
    assert.ok(!c.addDirs.includes(backend));
  }
  assert.match(agent.calls[0].systemPrompt, /Related repositories \(read-only\):\n  - backend: /);
  assert.match(agent.calls[0].systemPrompt, /never edit them/);
  assert.doesNotMatch(agent.calls[0].systemPrompt, /- gone:/);
});

test('tickets leaving the board are removed from the list (with their questions) and rediscovered if they return', async () => {
  const { orch, t, jira, store } = setup([{ key: 'B-1', summary: 'x' }]);
  await orch.sync();
  store.addQuestion({ ticketKey: 'B-1', stage: 'explore', kind: 'agent', question: 'old?', blocking: false } as any);
  jira.issues.get('B-1')!.onBoard = false;
  await orch.sync();
  assert.equal(store.ticket('B-1'), undefined);
  assert.equal(Object.values(store.state.questions).filter((q) => q.ticketKey === 'B-1').length, 0);
  jira.issues.get('B-1')!.onBoard = true;
  await orch.sync();
  assert.equal(t('B-1').status, 'pending');
});

test('skip while running is not overwritten by the finishing stage', async () => {
  const { orch, t } = setup([{ key: 'K-1', summary: 'x' }], () => ({}), {}, 300);
  await orch.sync();
  orch.tick();
  await orch.idle();
  orch.tick();
  await new Promise((r) => setTimeout(r, 50));
  orch.skip('K-1');
  await orch.idle();
  assert.equal(t('K-1').status, 'skipped');
});

test('agent errors mark the stage failed with the message; manual add works', async () => {
  const { orch, drain, t, jira } = setup([], () => ({ error: 'Failed to authenticate' }));
  jira.issues.set('M-9', { key: 'M-9', summary: 'manual', onBoard: false });
  await orch.workOn('m-9');
  await drain();
  assert.equal(t('M-9').source, 'manual');
  assert.equal(t('M-9').status, 'failed');
  assert.match(t('M-9').statusReason!, /Failed to authenticate/);
  await assert.rejects(orch.addTicket('not a key'), /not a Jira key/);
});

test('state survives a restart; running tickets become interrupted', async () => {
  const { store, orch, cfg } = setup([{ key: 'P-1', summary: 'x' }]);
  await orch.sync();
  store.update((s) => void (s.tickets['P-1'].status = 'running'));
  store.flush();
  const { Store } = await import('../src/store.ts');
  const reloaded = new Store(join(cfg.dataDir, 'state.json'));
  assert.equal(reloaded.state.tickets['P-1'].status, 'interrupted');
});

test('manual mode: nothing starts on its own; only started tickets run, blockers are not pulled in', async () => {
  const { orch, drain, t, agent } = setup(
    [{ key: 'M-1', summary: 'one', priority: 'Highest' }, { key: 'M-2', summary: 'two', blockedBy: [{ key: 'M-3' }] }, { key: 'M-3', summary: 'three' }],
    (_req, stage, key, call) => (key === 'M-1' && stage === 'implement' && call === 0 ? { status: 'failed', summary: 'boom' } : {}),
    { workflow: { mode: 'manual' } },
  );
  await orch.sync();
  await drain();
  assert.equal(agent.calls.length, 0, 'no agent run without an explicit start');
  assert.equal(t('M-1').status, 'pending');
  assert.equal(t('M-1').stage, 'context', 'not even context is collected on its own');

  // Start M-1: it runs through its stages until it fails.
  await orch.workOn('M-1');
  await drain();
  assert.equal(t('M-1').status, 'failed');
  assert.equal(t('M-3').stage, 'context', 'other tickets stay untouched');

  // Retry runs only that ticket again, to completion.
  orch.retry('M-1');
  await drain();
  assert.equal(t('M-1').status, 'done');
  assert.equal(t('M-3').stage, 'context');

  // Starting a blocked ticket does not start its blocker.
  await orch.workOn('M-2');
  await drain();
  assert.equal(t('M-2').status, 'blocked');
  assert.equal(t('M-3').stage, 'context');
  orch.ignoreDependencies('M-2');
  await drain();
  assert.equal(t('M-2').status, 'done');
  assert.equal(t('M-3').stage, 'context');
  assert.ok(agent.calls.every((c) => c.key !== 'M-3'));
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd }).toString().trim();

test('re-run from explore resets the ticket branch to its base and keeps a backup ref (worktree mode)', async () => {
  const { orch, drain, t, repo } = setup([{ key: 'RR-1', summary: 'x' }], () => ({}), { git: { useWorktrees: true } });
  await orch.sync();
  await drain();
  const tk = t('RR-1');
  assert.equal(tk.baseRef, 'main');
  const doneTip = git(tk.worktree!, 'rev-parse', 'HEAD');
  assert.notEqual(doneTip, git(repo, 'rev-parse', 'main'), 'the run committed on the ticket branch');
  writeFileSync(join(tk.worktree!, 'stray.txt'), 'untracked leftover');

  orch.pause();
  await orch.rerunFrom('RR-1', 'explore');
  assert.equal(git(tk.worktree!, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'main'), 'branch is back at main');
  assert.ok(!existsSync(join(tk.worktree!, 'stray.txt')), 'untracked files in the ticket worktree are cleaned');
  const backups = git(repo, 'for-each-ref', '--format=%(objectname)', 'refs/auto-engineer/backups/RR-1/');
  assert.equal(backups, doneTip, 'previous tip is kept as a backup ref');
});

test('re-run from implement keeps the branch as it is', async () => {
  const { orch, drain, t } = setup([{ key: 'RR-2', summary: 'x' }], () => ({}), { git: { useWorktrees: true } });
  await orch.sync();
  await drain();
  const tip = git(t('RR-2').worktree!, 'rev-parse', 'HEAD');
  orch.pause();
  await orch.rerunFrom('RR-2', 'implement');
  assert.equal(git(t('RR-2').worktree!, 'rev-parse', 'HEAD'), tip);
  assert.equal(orch.resetsBranch('implement'), false);
});

test('shared checkout: resets a branch that is not checked out, refuses when it is checked out with changes', async () => {
  const { orch, drain, t, repo } = setup([{ key: 'RR-3', summary: 'x' }]);
  await orch.sync();
  await drain();
  // The ticket's branch is checked out in the repo; leave uncommitted changes on it.
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'RR-3');
  writeFileSync(join(repo, 'wip.txt'), 'mine');
  orch.pause();
  await assert.rejects(orch.rerunFrom('RR-3', 'explore'), /uncommitted changes on RR-3/);
  assert.equal(readFileSync(join(repo, 'wip.txt'), 'utf8'), 'mine', 'uncommitted work is untouched');
  // Move away; now the branch is reset without touching the checkout.
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'wip'], { cwd: repo });
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo });
  await orch.rerunFrom('RR-3', 'explore');
  assert.equal(git(repo, 'rev-parse', 'RR-3'), git(repo, 'rev-parse', 'main'));
  assert.equal(t('RR-3').stage, 'explore');
});

test('re-running from context, explore or plan resets the branch; implement and verify keep it', () => {
  const { orch } = setup([]);
  for (const s of ['context', 'explore', 'plan'] as const) assert.equal(orch.resetsBranch(s), true, s);
  for (const s of ['implement', 'verify'] as const) assert.equal(orch.resetsBranch(s), false, s);
});

test('agent prompts carry the scope-discipline rule and a Scope section in exploration', async () => {
  const { orch, drain, agent } = setup([{ key: 'SC-1', summary: 'x' }]);
  await orch.sync();
  await drain();
  const { systemPrompt } = await import('../src/agent/prompts.ts');
  const sys = systemPrompt(orch.cfg, orch.store.state.tickets['SC-1'], '/ctx');
  assert.match(sys, /Scope discipline: make the smallest change/);
  assert.match(sys, /non-blocking question \("Should this also cover X\?"\)/);
  assert.match(agent.calls[0].prompt, /## Scope/);
  assert.match(agent.calls[1].prompt, /Respect the exploration's Scope section/);
});

const askEveryStage = (_req: any, stage: string) => ({
  questions: [
    // Same question each stage, slightly reworded; plus one stage-specific question.
    { question: stage === 'explore' ? 'Should stored PII be purged?' : 'Should stored PII be purged (follow-up)?', blocking: false },
    { question: `Anything else for ${stage}?`, blocking: false },
  ],
});

test('a question asked again by later stages is merged, and later stages are told what is already open', async () => {
  const { orch, drain, store, agent } = setup([{ key: 'Q-1', summary: 'x' }], askEveryStage);
  await orch.sync();
  await drain();
  const open = store.openQuestions('Q-1');
  assert.equal(open.filter((q) => /purged/.test(q.question)).length, 1, 'duplicate merged');
  assert.equal(open.length, 5, '1 merged + 4 stage-specific');
  assert.match(agent.calls[1].prompt, /Do NOT ask these again[\s\S]*Should stored PII be purged\?/);
});

test('acknowledged and dismissed questions are never passed to the agent as answers', async () => {
  const { orch, drain, store, agent, cfg } = setup([{ key: 'Q-2', summary: 'x' }], askEveryStage);
  await orch.sync();
  await drain();
  const [a, b, ...rest] = store.openQuestions('Q-2');
  orch.answer(a.id, 'Yes, purge it');
  orch.acknowledge(b.id);
  assert.equal(orch.dismissQuestions('Q-2'), rest.length);
  assert.equal(store.openQuestions('Q-2').length, 0);
  orch.pause();
  await orch.rerunFrom('Q-2', 'implement');
  orch.resume();
  await drain();
  const prompt = agent.calls.at(-2)!.prompt; // implement run after the re-run
  assert.match(prompt, /A: Yes, purge it/);
  assert.doesNotMatch(prompt, /acknowledged|dismissed/);
  const answersMd = readFileSync(join(cfg.dataDir, 'tickets', 'Q-2', 'context', 'answers.md'), 'utf8');
  assert.match(answersMd, /Yes, purge it/);
  assert.doesNotMatch(answersMd, /acknowledged/);
});

test('dismiss all closes only non-blocking questions', async () => {
  const { orch, store } = setup([{ key: 'Q-3', summary: 'x' }]);
  await orch.sync();
  store.addQuestion({ ticketKey: 'Q-3', stage: 'explore', kind: 'agent', question: 'blocking one?', options: [], blocking: true });
  store.addQuestion({ ticketKey: 'Q-3', stage: 'explore', kind: 'agent', question: 'fyi one?', options: [], blocking: false });
  assert.equal(orch.dismissQuestions('Q-3'), 1);
  assert.deepEqual(store.openQuestions('Q-3').map((q) => q.question), ['blocking one?']);
  assert.throws(() => orch.acknowledge(store.openQuestions('Q-3')[0].id), /needs an answer/);
});

test('re-run closes the open questions of the stages being redone, keeps earlier ones and real answers', async () => {
  const { orch, drain, store } = setup([{ key: 'Q-4', summary: 'x' }], askEveryStage);
  await orch.sync();
  await drain();
  const exploreQ = store.openQuestions('Q-4').find((q) => q.question === 'Anything else for explore?')!;
  const implementQ = store.openQuestions('Q-4').find((q) => q.question === 'Anything else for implement?')!;
  orch.answer(implementQ.id, 'keep this answer');
  orch.pause();
  await orch.rerunFrom('Q-4', 'plan');
  const open = store.openQuestions('Q-4').map((q) => q.question);
  assert.ok(open.includes(exploreQ.question), 'explore-stage question kept (explore is not redone)');
  assert.ok(open.includes('Should stored PII be purged?'), 'asked during explore, so it stays');
  assert.ok(!open.includes('Anything else for plan?') && !open.includes('Anything else for verify?'), 'plan..verify questions superseded');
  assert.equal(store.state.questions[implementQ.id].answer, 'keep this answer');
  assert.equal(store.state.questions[implementQ.id].closed, undefined);
});

test('pocock flow: notes and spec outside the repo, implement/tdd/code-review skills, only code committed', async () => {
  const { orch, drain, t, agent, cfg, dir } = setup([{ key: 'PK-1', summary: 'Pocock thing' }], () => ({}), {
    workflow: { specTool: 'pocock', pocockSkillsDir: '/skills/matt' },
  });
  // No openspec/ needed in this flow.
  cfg.repositories[0].path = makeRepo(dir, 'no-openspec', false);
  await orch.sync();
  await drain();
  const tk = t('PK-1');
  assert.equal(tk.status, 'done', tk.statusReason);
  assert.deepEqual(agent.calls.map((c) => c.stage), ['explore', 'plan', 'implement', 'verify']);

  const ctx = join(cfg.dataDir, 'tickets', 'PK-1', 'context');
  assert.equal(tk.explorationPath, join(ctx, 'exploration.md'));
  assert.equal(tk.specPath, join(ctx, 'spec.md'));
  assert.ok(existsSync(tk.specPath!), 'spec written outside the repo');
  assert.equal(tk.changeName, undefined);

  const [explore, plan, implement, verify] = agent.calls.map((c) => c.prompt);
  assert.doesNotMatch(explore + plan, /openspec/i);
  assert.match(plan, /\/skills\/matt\/to-spec\/SKILL\.md/);
  assert.match(plan, /do NOT publish anything to Jira/);
  assert.match(plan, /test seams explicitly[\s\S]*pre-agreed for the tdd skill/);
  assert.match(implement, /follow the implement skill at \/skills\/matt\/implement\/SKILL\.md/);
  assert.match(implement, /\/skills\/matt\/tdd\/SKILL\.md/);
  assert.match(implement, /\/skills\/matt\/code-review\/SKILL\.md[\s\S]*fixed point "main"/);
  assert.ok(implement.includes(tk.specPath!));
  assert.match(implement + verify, /Never commit the spec/);
  assert.ok(agent.calls.every((c) => c.addDirs.includes('/skills/matt')), 'skills folder is readable by the agent');

  // The branch only carries code (the fake agent writes PK-1.txt during implement).
  const files = execFileSync('git', ['diff', '--name-only', 'main...PK-1'], { cwd: tk.worktree! }).toString().trim().split('\n');
  assert.deepEqual(files, ['PK-1.txt']);
});

test('pocock flow: planning without a spec file fails clearly; re-plan resets the branch and clears the spec', async () => {
  const { orch, drain, t } = setup([{ key: 'PK-2', summary: 'x' }], (req, stage) => {
    if (stage === 'plan') req.prompt = req.prompt.replace('Write the spec to', 'Skip writing'); // fake agent writes nothing
    return {};
  }, { workflow: { specTool: 'pocock' } });
  assert.equal(orch.resetsBranch('plan'), true);
  await orch.sync();
  await drain();
  assert.equal(t('PK-2').status, 'failed');
  assert.match(t('PK-2').statusReason!, /no spec was written/);
});

test('context includes the parent, sibling tickets and commits mentioning them in every configured repository', async () => {
  const { orch, drain, t, cfg, dir } = setup([
    { key: 'P-1', summary: 'Export epic', onBoard: false },
    { key: 'C-1', summary: 'Export UI', parent: 'P-1' },
    { key: 'C-2', summary: 'Export API', parent: 'P-1', status: 'Done', statusCategory: 'done', description: 'GET /exports returns CSV' },
    { key: 'C-3', summary: 'Export job', parent: 'P-1', onBoard: false },
  ]);
  const backend = makeRepo(dir, 'backend');
  const commit = (msg: string) => execFileSync('git', ['commit', '-q', '--allow-empty', '-m', msg], { cwd: backend });
  commit('C-2: add GET /exports');
  commit('C-12: unrelated ticket with a similar key');
  execFileSync('git', ['branch', 'C-3-export-job'], { cwd: backend });
  cfg.repositories.push({ name: 'backend', path: backend, baseBranch: 'main', match: {} } as any);
  cfg.defaultRepository = 'repo';
  orch.pause();
  await orch.sync();
  await orch.workOn('C-1');
  await drain();
  assert.ok(t('C-1').contextCollectedAt);
  const ctx = join(cfg.dataDir, 'tickets', 'C-1', 'context');
  const ticket = readFileSync(join(ctx, 'ticket.md'), 'utf8');
  assert.match(ticket, /## Parent and siblings/);
  assert.match(ticket, /\*\*C-2\*\* Export API _\(status: Done\)_ → `context\/siblings\/C-2\.md`/);
  assert.doesNotMatch(ticket, /\*\*C-1\*\* Export UI/, 'the ticket itself is not its own sibling');
  assert.match(readFileSync(join(ctx, 'siblings', 'C-2.md'), 'utf8'), /GET \/exports returns CSV/);
  assert.ok(existsSync(join(ctx, 'linked', 'P-1.md')), 'parent fetched');
  assert.match(ticket, /## Code changes\n\n1 commit\(s\)/);
  const changes = readFileSync(join(ctx, 'changes.md'), 'utf8');
  assert.match(changes, /## backend[\s\S]*C-3-export-job[\s\S]*Commits mentioning these tickets \(1\)[\s\S]*C-2: add GET \/exports/);
  assert.match(changes, /Recent commits on main \(3\)[\s\S]*C-12: unrelated/);
  const mentioned = changes.split('## backend')[1].split('### Recent commits')[0];
  assert.doesNotMatch(mentioned, /C-12/, 'C-12 must not match C-1 or C-2');
});

test('code change collection can be turned off', async () => {
  const { orch, drain, cfg } = setup([{ key: 'NH-1', summary: 'x' }], () => ({}), { git: { changeHistoryDays: 0 } });
  orch.pause();
  await orch.sync();
  await orch.workOn('NH-1');
  await drain();
  assert.equal(existsSync(join(cfg.dataDir, 'tickets', 'NH-1', 'context', 'changes.md')), false);
});

test('re-running a ticket that waits for a repository asks again with the current repository list', async () => {
  const { orch, drain, t, cfg, dir, store } = setup([{ key: 'RQ-1', summary: 'x' }]);
  cfg.repositories.push({ name: 'other', path: makeRepo(dir, 'other'), baseBranch: 'main', match: {} } as any);
  await orch.sync();
  await drain();
  assert.equal(t('RQ-1').status, 'awaiting_input');
  const first = store.openQuestions('RQ-1').find((q) => q.kind === 'repo')!;
  assert.deepEqual(first.options, ['repo', 'other']);
  cfg.repositories.push({ name: 'docs', path: makeRepo(dir, 'docs'), baseBranch: 'main', match: {} } as any);
  await orch.rerunFrom('RQ-1', 'context');
  await drain();
  const open = store.openQuestions('RQ-1').filter((q) => q.kind === 'repo');
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first.id);
  assert.deepEqual(open[0].options, ['repo', 'other', 'docs']);
  orch.answer(open[0].id, 'docs');
  await drain();
  assert.equal(t('RQ-1').repo, 'docs');
  assert.equal(t('RQ-1').status, 'done', t('RQ-1').statusReason);
});
