import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, makeRepo } from './helpers.ts';
import { parseOutcome } from '../src/agent/runner.ts';
import { detectProvider, pushBranch } from '../src/pullRequest.ts';

const draftScript = (_req: unknown, stage: string) => stage === 'explore'
  ? { questions: [{ question: 'Should the API repo also accept the new value?', context: 'The API rejects unknown values.', options: ['Yes', 'No'], recommendation: 'Yes', blocking: false,
      ticketDraft: { summary: 'API: accept the new value', description: 'Why: ...\n\nWhat: ...' } }] }
  : {};

test('creating tickets is off by default', async () => {
  const { orch, drain, store, agent } = setup([{ key: 'CT-1', summary: 'x' }], draftScript as any);
  await orch.sync();
  await drain();
  const q = store.openQuestions('CT-1')[0];
  await assert.rejects(orch.createTicketFromQuestion(q.id, { summary: 's', description: 'd', link: 'none' }), /turned off/);
  assert.doesNotMatch(agent.calls[0].systemPrompt, /ticketDraft/);
});

test('a question becomes a Jira ticket under the same parent, assigned to me and linked; the question is answered with the key', async () => {
  const { orch, drain, store, jira, agent } = setup(
    [{ key: 'EP-1', summary: 'Epic', onBoard: false }, { key: 'CT-2', summary: 'Frontend part', parent: 'EP-1' }],
    draftScript as any, { actions: { createTickets: { enabled: true } } },
  );
  await orch.sync();
  await drain();
  assert.match(agent.calls[0].systemPrompt, /add a "ticketDraft"/);
  const q = store.openQuestions('CT-2')[0];
  assert.equal(q.ticketDraft?.summary, 'API: accept the new value');
  const d = orch.ticketDraft(q.id);
  assert.equal(d.projectKey, 'CT');
  assert.match(d.description, /Raised while working on CT-2/);
  const r = await orch.createTicketFromQuestion(q.id, { summary: d.summary, description: d.description, link: 'blocks' });
  assert.equal(r.key, 'CT-901');
  assert.equal(r.url, 'https://example.atlassian.net/browse/CT-901');
  assert.deepEqual(jira.created[0], { projectKey: 'CT', issueType: 'Task', summary: 'API: accept the new value', description: d.description, parentKey: 'EP-1', assigneeAccountId: 'me-123' });
  assert.deepEqual(jira.links, [{ type: 'Blocks', inward: 'CT-901', outward: 'CT-2' }]);
  const answered = store.state.questions[q.id];
  assert.equal(answered.createdTicket, 'CT-901');
  assert.match(answered.answer!, /^Created CT-901 for this/);
  await assert.rejects(orch.createTicketFromQuestion(q.id, { summary: 's', description: 'd', link: 'none' }), /already answered/);
});

test('a question without an agent draft still gets a draft built from the question', async () => {
  const { orch, drain, store } = setup([{ key: 'CT-3', summary: 'x' }], (_r, stage) => stage === 'explore'
    ? { questions: [{ question: 'Also cover the export job?', context: 'Same bug there.', options: [], blocking: false }] } : {},
  { actions: { createTickets: { enabled: true, projectKey: 'OPS', issueType: 'Story' } } });
  await orch.sync();
  await drain();
  const d = orch.ticketDraft(store.openQuestions('CT-3')[0].id);
  assert.equal(d.summary, 'Also cover the export job?');
  assert.equal(d.projectKey, 'OPS');
  assert.equal(d.issueType, 'Story');
  assert.match(d.description, /Same bug there\./);
});

test('ticketDraft is parsed from the agent outcome', () => {
  const o = parseOutcome({ status: 'done', summary: 's', decisions: [], questions: [
    { question: 'q1', blocking: false, ticketDraft: { summary: ' S ', description: 'D' } },
    { question: 'q2', blocking: false, ticketDraft: { summary: '' } },
  ] })!;
  assert.deepEqual(o.questions[0].ticketDraft, { summary: 'S', description: 'D' });
  assert.equal(o.questions[1].ticketDraft, undefined);
});

test('pull requests: off by default; when on, push and open with the edited preview, once', async () => {
  const pushes: string[] = [];
  const prs: any[] = [];
  const ws = {
    originUrl: async () => 'git@github.com:someone/app.git',
    pushBranch: async (_p: string, b: string) => void pushes.push(b),
    createPullRequest: async (provider: any, _p: string, r: any) => { prs.push({ provider, ...r }); return 'https://github.com/someone/app/pull/7'; },
  };
  const off = setup([{ key: 'PR-0', summary: 'x' }], () => ({}), {}, 0, ws);
  await off.orch.sync();
  await off.drain();
  await assert.rejects(off.orch.openPullRequest('PR-0', { title: '', body: '', target: '', draft: true }), /turned off/);

  const { orch, drain, t } = setup([{ key: 'PR-1', summary: 'Add export' }], () => ({}), { actions: { pullRequests: { enabled: true } } }, 0, ws);
  await orch.sync();
  await drain();
  assert.equal(t('PR-1').status, 'done', t('PR-1').statusReason);
  const d = await orch.pullRequestDraft('PR-1');
  assert.deepEqual({ provider: d.provider, source: d.source, target: d.target, title: d.title, draft: d.draft }, { provider: 'github', source: 'PR-1', target: 'main', title: 'PR-1: Add export', draft: true });
  assert.match(d.body, /^Jira: https:\/\/example\.atlassian\.net\/browse\/PR-1/);
  const url = await orch.openPullRequest('PR-1', { title: 'PR-1: Add CSV export', body: 'Body', target: '', draft: false });
  assert.equal(url, 'https://github.com/someone/app/pull/7');
  assert.deepEqual(pushes, ['PR-1']);
  assert.deepEqual(prs, [{ provider: 'github', source: 'PR-1', target: 'main', title: 'PR-1: Add CSV export', body: 'Body', draft: false }]);
  assert.equal(t('PR-1').pullRequestUrl, url);
  await assert.rejects(orch.openPullRequest('PR-1', { title: '', body: '', target: '', draft: true }), /already has a pull request/);
});

test('pull requests: uncommitted changes block only when the ticket branch is checked out', async () => {
  const ws = { originUrl: async () => 'https://github.com/a/b.git', pushBranch: async () => {}, createPullRequest: async () => 'https://github.com/a/b/pull/1' };
  const { orch, drain, t, repo } = setup([{ key: 'PR-3', summary: 'x' }], () => ({}), { actions: { pullRequests: { enabled: true } } }, 0, ws);
  orch.pause();
  await orch.sync();
  await orch.workOn('PR-3');
  await drain();
  writeFileSync(join(repo, 'dirty.txt'), 'x');
  await assert.rejects(orch.openPullRequest('PR-3', { title: '', body: '', target: '', draft: true }), /uncommitted changes/);
  execFileSync('git', ['stash', '-u', '-q'], { cwd: repo });
  execFileSync('git', ['checkout', '-q', '-b', 'someone-else'], { cwd: repo });
  execFileSync('git', ['stash', 'pop', '-q'], { cwd: repo });
  assert.equal(await orch.openPullRequest('PR-3', { title: '', body: '', target: '', draft: true }), 'https://github.com/a/b/pull/1');
  assert.equal(t('PR-3').pullRequestUrl, 'https://github.com/a/b/pull/1');
});

test('pull requests refuse a branch with nothing to merge', async () => {
  const ws = { originUrl: async () => 'https://dev.azure.com/org/proj/_git/app', pushBranch: async () => {}, createPullRequest: async () => 'x' };
  const { orch, drain, t, repo } = setup([{ key: 'PR-2', summary: 'x' }], () => ({}), { actions: { pullRequests: { enabled: true } } }, 0, ws);
  orch.pause();
  await orch.sync();
  await orch.workOn('PR-2');
  await drain();
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo });
  execFileSync('git', ['branch', '-f', 'PR-2', 'main'], { cwd: repo });
  assert.equal((await orch.pullRequestDraft('PR-2')).provider, 'azure-devops');
  await assert.rejects(orch.openPullRequest('PR-2', { title: '', body: '', target: '', draft: true }), /no commits that are not on main/);
  assert.equal(t('PR-2').pullRequestUrl, undefined);
});

test('provider detection and a real push to origin', async () => {
  assert.equal(detectProvider('https://github.com/a/b.git'), 'github');
  assert.equal(detectProvider('git@github.com:a/b.git'), 'github');
  assert.equal(detectProvider('https://dev.azure.com/org/p/_git/r'), 'azure-devops');
  assert.equal(detectProvider('git@ssh.dev.azure.com:v3/org/p/r'), 'azure-devops');
  assert.equal(detectProvider('https://gitlab.com/a/b.git'), null);

  const { dir } = setup([]);
  const seed = makeRepo(dir, 'seed', false);
  const origin = join(dir, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, origin]);
  execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: seed });
  execFileSync('git', ['checkout', '-q', '-b', 'feature/x'], { cwd: seed });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: seed });
  await pushBranch(seed, 'feature/x');
  const head = execFileSync('git', ['rev-parse', 'feature/x'], { cwd: seed }).toString().trim();
  assert.equal(execFileSync('git', ['rev-parse', 'feature/x'], { cwd: origin }).toString().trim(), head);
});
