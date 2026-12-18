import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ClaudeCliRunner, parseOutcome } from '../src/agent/runner.ts';
import { buildConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'ae-runner-'));
const fake = join(dir, 'fake-claude.mjs');
writeFileSync(
  fake,
  `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.FAKE_ARGS, JSON.stringify(process.argv.slice(2)));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const mode = process.env.FAKE_MODE;
out({ type: 'system', subtype: 'init', session_id: 'S1', model: 'x' });
out({ type: 'assistant', session_id: 'S1', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'openspec-propose' } }] } });
if (mode === 'slow') setTimeout(() => {}, 60000);
else if (mode === 'error') out({ type: 'result', is_error: true, result: 'Failed to authenticate', total_cost_usd: 0, session_id: 'S1' });
else if (mode === 'noresult') process.exit(3);
else out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.42, session_id: 'S1',
  structured_output: { status: 'needs_input', summary: 's', changeName: 'abc-1-x', questions: [{ question: 'Q?', blocking: true, options: ['a'] }], decisions: [] } });
`,
);
chmodSync(fake, 0o755);

const cfg = buildConfig({ jira: { boardId: 1 }, repositories: [{ name: 'r', path: dir }], claude: { command: fake, model: 'opus', maxBudgetUsdPerStage: 3 } }, dir, { requireJira: false });
const req = (over = {}) => ({ cwd: dir, prompt: 'do it', systemPrompt: 'sys', addDirs: ['/ctx'], logFile: join(dir, 'logs', 'plan.log'), timeoutMs: 10_000, ...over });

function run(mode: string, over = {}, signal = new AbortController().signal) {
  const argsFile = join(dir, `args-${mode}.json`);
  process.env.FAKE_MODE = mode;
  process.env.FAKE_ARGS = argsFile;
  const activity: string[] = [];
  return new ClaudeCliRunner(cfg.claude).run(req(over), (a) => activity.push(a), signal).then((r) => ({ r, activity, args: JSON.parse(readFileSync(argsFile, 'utf8')) as string[] }));
}

test('passes the expected flags and parses structured output', async () => {
  const { r, activity, args } = await run('ok', { resumeSessionId: 'PREV' });
  assert.equal(r.outcome?.status, 'needs_input');
  assert.equal(r.outcome?.changeName, 'abc-1-x');
  assert.equal(r.outcome?.questions[0].blocking, true);
  assert.equal(r.sessionId, 'S1');
  assert.equal(r.costUsd, 0.42);
  assert.deepEqual(activity, ['Skill: openspec-propose']);
  const flag = (f: string) => args[args.indexOf(f) + 1];
  assert.equal(flag('-p'), 'do it');
  assert.equal(flag('--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'));
  assert.equal(flag('--resume'), 'PREV');
  assert.equal(flag('--model'), 'opus');
  assert.equal(flag('--max-budget-usd'), '3');
  assert.equal(flag('--add-dir'), '/ctx');
  assert.match(flag('--disallowed-tools'), /AskUserQuestion/);
  assert.match(flag('--disallowed-tools'), /git push/);
  assert.equal(JSON.parse(flag('--json-schema')).required[0], 'status');
  assert.match(readFileSync(join(dir, 'logs', 'plan.log'), 'utf8'), /openspec-propose/);
});

test('extraAllowedTools are appended to the default allowed tools', () => {
  const r = new ClaudeCliRunner({ ...cfg.claude, extraAllowedTools: ['mcp__ado__search_code', 'Read'] });
  const args = r.buildArgs(req());
  const allowed = args[args.indexOf('--allowed-tools') + 1].split(',');
  assert.ok(allowed.includes('Read') && allowed.includes('Bash(git diff*)'), 'defaults kept');
  assert.ok(allowed.includes('mcp__ado__search_code'));
  assert.equal(allowed.filter((a) => a === 'Read').length, 1);
});

test('effort is passed only when configured', () => {
  assert.equal(new ClaudeCliRunner(cfg.claude).buildArgs(req()).includes('--effort'), false);
  const args = new ClaudeCliRunner({ ...cfg.claude, effort: 'xhigh' }).buildArgs(req());
  assert.equal(args[args.indexOf('--effort') + 1], 'xhigh');
});

test('read-only folders are added and every file edit under them is denied', async () => {
  const { args } = await run('ok', { readOnlyDirs: ['/code/backend/'] });
  const addDirs = args.flatMap((a, i) => (args[i - 1] === '--add-dir' ? [a] : []));
  assert.deepEqual(addDirs, ['/ctx', '/code/backend/']);
  const denied = args[args.indexOf('--disallowed-tools') + 1].split(',');
  assert.ok(denied.includes('Edit(//code/backend/**)'), denied.join(','));
  assert.ok(denied.includes('AskUserQuestion'));
});

test('reports agent errors (e.g. expired login)', async () => {
  const { r } = await run('error');
  assert.equal(r.outcome, null);
  assert.match(r.error!, /Failed to authenticate/);
});

test('reports a crash without result', async () => {
  const { r } = await run('noresult');
  assert.match(r.error!, /exited with code 3/);
});

test('abort kills the process and marks it aborted', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const { r } = await run('slow', {}, ac.signal);
  assert.equal(r.aborted, true);
  assert.equal(r.sessionId, 'S1');
});

test('timeout kills the process', async () => {
  const { r } = await run('slow', { timeoutMs: 300 });
  assert.match(r.error!, /timed out/);
  assert.notEqual(r.aborted, true);
});

test('parseOutcome accepts JSON text and rejects garbage', () => {
  assert.equal(parseOutcome('Here you go: {"status":"done","summary":"ok","questions":[],"decisions":[]}')?.status, 'done');
  assert.equal(parseOutcome('nope'), null);
  assert.equal(parseOutcome({ status: 'weird' }), null);
});
