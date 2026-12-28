import { parseArgs } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { flavorOf, POCOCK_SKILLS, type SpecTool } from './agent/flavor.ts';
import { promisify } from 'node:util';
import { loadDotEnv } from './env.ts';
import { buildConfig, ConfigError, loadConfig, type Config } from './config.ts';
import { Store } from './store.ts';
import { JiraClient } from './jira/client.ts';
import { ClaudeCliRunner } from './agent/runner.ts';
import { Orchestrator } from './orchestrator.ts';
import { createAppServer } from './server.ts';
import { DEMO_ISSUES, FakeAgent, FakeJira, demoScript } from './demo.ts';

const exec = promisify(execFile);
const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');

const HELP = `auto-engineer — works your Jira tickets through OpenSpec with Claude Code

Usage: auto-engineer <command> [options]

Daemon
  start [--config f] [--paused]   Start the worker + dashboard (http://127.0.0.1:4317)
  demo  [--port n] [--manual] [--spec-tool openspec|pocock]
                                  Run with a fake Jira board and fake agent (no credentials needed)
  init                            Create auto-engineer.config.json and .env from the examples
  doctor [--config f]             Check claude, openspec, git, Jira access and repositories

Control a running daemon
  status                          Show tickets and their stage
  pause | resume                  Stop starting new work / continue
  stop                            Kill running stages now and pause (they resume later)
  sync                            Pull tickets from Jira now
  work <KEY> [--preempt] [--ignore-deps]
                                  Work on this ticket now (adds it if it is not on the board);
                                  --preempt interrupts a running ticket, --ignore-deps starts it despite blockers
  questions                       List open questions
  answer <id> <text...>           Answer a question
  dismiss <KEY>                   Close all non-blocking questions of a ticket
  open                            Open the dashboard in the browser

Common options: --config <file> (default ./auto-engineer.config.json), --port <n>
`;

function readConfig(configPath: string): Config {
  loadDotEnv(join(dirname(resolve(configPath)), '.env'));
  return loadConfig(configPath);
}

function baseUrl(values: Record<string, any>): string {
  if (values.port) return `http://127.0.0.1:${values.port}`;
  try {
    const cfg = buildConfig(JSON.parse(readFileSync(values.config, 'utf8')), process.cwd(), { requireJira: false });
    return `http://127.0.0.1:${cfg.server.port}`;
  } catch {
    return 'http://127.0.0.1:4317';
  }
}

async function call(values: Record<string, any>, path: string, body?: unknown): Promise<any> {
  const url = baseUrl(values) + path;
  let res: Response;
  try {
    res = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auto-Engineer': '1' }, body: JSON.stringify(body) });
  } catch {
    throw new Error(`auto-engineer is not running at ${baseUrl(values)} (start it with "auto-engineer start")`);
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function serve(orch: Orchestrator, opts: { paused?: boolean; tickMs?: number } = {}): void {
  const server = createAppServer(orch);
  server.on('error', (e: NodeJS.ErrnoException) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${orch.cfg.server.port} is in use — is auto-engineer already running?` : e.message);
    process.exit(1);
  });
  server.on('listening', () => {
    console.log(`\nauto-engineer dashboard: http://127.0.0.1:${orch.cfg.server.port}\n`);
    orch.start(opts);
  });
  let closing = false;
  const shutdown = async () => {
    if (closing) process.exit(1);
    closing = true;
    console.log('\nshutting down (running stages are interrupted and resume next start)…');
    server.close();
    await orch.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function doctor(configPath: string): Promise<void> {
  const ok = (m: string) => console.log(`  ✔ ${m}`);
  const bad = (m: string) => console.log(`  ✘ ${m}`);
  let cfg: Config;
  try {
    cfg = readConfig(configPath);
    ok(`config ${resolve(configPath)}`);
  } catch (e) {
    bad((e as Error).message);
    return;
  }
  const flavor = flavorOf(cfg.workflow.specTool);
  ok(`spec tool: ${flavor.name}`);
  const tools: [string, string[]][] = [[cfg.claude.command, ['--version']], ...(flavor.cli ? [[flavor.cli, ['--version']] as [string, string[]]] : []), ['git', ['--version']]];
  for (const [cmd, args] of tools) {
    try {
      const { stdout } = await exec(cmd, [...args]);
      ok(`${cmd} ${stdout.trim().split('\n')[0]}`);
    } catch {
      bad(`${cmd} not found on PATH`);
    }
  }
  // Claude Code loads skills from ~/.claude/skills and <repo>/.claude/skills. OpenSpec 2.x installs
  // global skills into ~/.agents/skills, which Claude Code does not read unless they are linked.
  const claudeDirs = (repo: string) => [join(homedir(), '.claude', 'skills'), join(repo, '.claude', 'skills')];
  const agentsDir = join(homedir(), '.agents', 'skills');
  if (flavor.kind === 'pocock') {
    for (const skill of POCOCK_SKILLS) {
      const file = join(cfg.workflow.pocockSkillsDir, skill, 'SKILL.md');
      if (existsSync(file)) ok(`skill ${skill} (${file})`);
      else bad(`skill ${skill} not found at ${file} — set workflow.pocockSkillsDir to the folder holding Matt Pocock's skills`);
    }
  }
  for (const [stage, skill] of Object.entries(flavor.skills)) {
    if (flavor.kind === 'pocock') break;
    if (stage === 'archive' && !cfg.workflow.archiveAfterVerify) continue;
    const missingIn = cfg.repositories.filter((r) => !claudeDirs(r.path).some((d) => existsSync(join(d, skill))));
    if (!missingIn.length) ok(`skill ${skill}`);
    else if (existsSync(join(agentsDir, skill))) bad(`skill ${skill} is in ~/.agents/skills but not visible to Claude Code — link it: ln -s ${join(agentsDir, skill)} ${join(homedir(), '.claude', 'skills', skill)}`);
    else if (stage === 'verify' && flavor.verifyMayBeMissing) bad(`skill ${skill} not installed — verification falls back to a manual check. To install: openspec config profile (add verify), then openspec update`);
    else bad(`skill ${skill} not found for ${missingIn.map((r) => r.name).join(', ')} — install with: ${flavor.installHint}`);
  }
  try {
    const { stdout } = await exec(cfg.claude.command, ['auth', 'status']);
    ok(`claude auth: ${stdout.trim().split('\n').slice(0, 2).join(' ')}`);
  } catch (e: any) {
    bad(`claude auth status failed — run "claude auth login" (or set CLAUDE_CODE_OAUTH_TOKEN via "claude setup-token"). ${String(e.stdout ?? e.message).trim().slice(0, 200)}`);
  }
  try {
    const jira = new JiraClient(cfg.jira.baseUrl, cfg.jira.email, cfg.jira.apiToken);
    const issues = await jira.boardIssues(cfg.jira.boardId, cfg.jira.jql, ['summary']);
    ok(`Jira board ${cfg.jira.boardId}: ${issues.length} ticket(s) match "${cfg.jira.jql}"`);
  } catch (e) {
    bad(`Jira: ${(e as Error).message}`);
  }
  for (const r of cfg.repositories) {
    if (!existsSync(join(r.path, '.git'))) bad(`repository ${r.name}: ${r.path} is not a git repository`);
    else ok(`repository ${r.name}: ${r.path}${existsSync(join(r.path, 'openspec')) ? ' (OpenSpec initialised)' : ' (no openspec/ yet)'}`);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'auto-engineer.config.json' },
      port: { type: 'string' },
      paused: { type: 'boolean', default: false },
      preempt: { type: 'boolean', default: false },
      manual: { type: 'boolean', default: false },
      'spec-tool': { type: 'string' },
      'ignore-deps': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help) return void console.log(HELP);

  switch (cmd) {
    case 'start': {
      const cfg = readConfig(values.config!);
      if (values.port) cfg.server.port = Number(values.port);
      const store = new Store(join(cfg.dataDir, 'state.json'));
      const orch = new Orchestrator(cfg, store, new JiraClient(cfg.jira.baseUrl, cfg.jira.email, cfg.jira.apiToken), new ClaudeCliRunner(cfg.claude));
      return serve(orch, { paused: values.paused });
    }
    case 'demo': {
      const dir = mkdtempSync(join(tmpdir(), 'auto-engineer-demo-'));
      const repo = join(dir, 'repo');
      mkdirSync(join(repo, 'openspec'), { recursive: true });
      writeFileSync(join(repo, 'openspec', 'project.md'), '# demo\n');
      for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.email=demo@local', '-c', 'user.name=demo', 'commit', '-qm', 'init']]) await exec('git', args, { cwd: repo });
      const cfg = buildConfig(
        {
          dataDir: join(dir, 'data'),
          server: { port: Number(values.port ?? 4318) },
          jira: { boardId: 1, pollIntervalMinutes: 60 },
          repositories: [{ name: 'demo-repo', path: repo, baseBranch: 'main' }],
          git: { commitAfterVerify: true },
          workflow: { mode: values.manual ? 'manual' : 'auto', specTool: (values['spec-tool'] as SpecTool | undefined) ?? 'openspec' },
          // Safe to show here: the fake Jira only records new tickets, and pull requests are simulated below.
          actions: { createTickets: { enabled: true }, pullRequests: { enabled: true } },
        },
        dir,
        { requireJira: false },
      );
      process.env.GIT_AUTHOR_NAME ??= 'auto-engineer demo';
      process.env.GIT_AUTHOR_EMAIL ??= 'demo@local';
      process.env.GIT_COMMITTER_NAME ??= 'auto-engineer demo';
      process.env.GIT_COMMITTER_EMAIL ??= 'demo@local';
      console.log(`demo data in ${dir}`);
      const orch = new Orchestrator(cfg, new Store(join(cfg.dataDir, 'state.json')), new FakeJira(structuredClone(DEMO_ISSUES)), new FakeAgent(demoScript, 4000), {
        originUrl: async () => 'https://github.com/example/demo-repo.git',
        pushBranch: async () => {},
        createPullRequest: async (_p, _r, pr) => `https://github.com/example/demo-repo/pull/${pr.source}`,
      });
      return serve(orch);
    }
    case 'init': {
      for (const [src, dst] of [['auto-engineer.config.example.json', 'auto-engineer.config.json'], ['.env.example', '.env']]) {
        if (existsSync(dst)) console.log(`exists: ${dst}`);
        else {
          copyFileSync(join(ROOT, src), dst);
          console.log(`created ${dst}`);
        }
      }
      return console.log('Edit both files, then run: auto-engineer doctor');
    }
    case 'doctor':
      return doctor(values.config!);
    case 'status': {
      const s = await call(values, '/api/state');
      console.log(`${s.config.mode === 'manual' ? 'MANUAL (only tickets you start run)' : s.runtime.paused ? 'PAUSED' : 'RUNNING'} · last sync ${s.runtime.lastSyncAt ?? 'never'}${s.runtime.lastSyncError ? ' · SYNC ERROR: ' + s.runtime.lastSyncError : ''} · cost $${s.totals.costUsd}`);
      for (const t of s.tickets) {
        console.log(`${String(t.order ?? '').padStart(3)} ${t.key.padEnd(12)} ${t.stage.padEnd(10)} ${t.status.padEnd(15)} ${t.summary.slice(0, 50)}${t.statusReason ? `  — ${t.statusReason.slice(0, 80)}` : ''}`);
      }
      const open = s.questions.filter((q: any) => !q.answeredAt);
      if (open.length) console.log(`\n${open.length} open question(s) — run "auto-engineer questions"`);
      return;
    }
    case 'pause':
    case 'resume':
    case 'stop':
    case 'sync':
      await call(values, '/api/control', { action: cmd });
      return console.log(`ok: ${cmd}`);
    case 'work':
      if (!rest[0]) throw new Error('usage: auto-engineer work <KEY> [--preempt] [--ignore-deps]');
      const { ticket } = await call(values, '/api/tickets', { key: rest[0], workOn: true, preempt: values.preempt, ignoreDependencies: values['ignore-deps'] });
      if (ticket.status === 'blocked') return console.log(`pinned ${ticket.key}, but it is blocked: ${ticket.statusReason}\n(its in-board blockers run first; add --ignore-deps to start it anyway)`);
      if (ticket.status === 'awaiting_input') return console.log(`pinned ${ticket.key}, but it waits for your answers — run "auto-engineer questions"`);
      return console.log(`ok: working on ${ticket.key} (${ticket.stage}/${ticket.status})`);
    case 'questions': {
      const s = await call(values, '/api/state');
      const open = s.questions.filter((q: any) => !q.answeredAt);
      if (!open.length) return console.log('no open questions');
      for (const q of open) {
        console.log(`\n[${q.id}] ${q.ticketKey} (${q.stage}${q.blocking ? ', blocking' : ''})\n  ${q.question}`);
        if (q.context) console.log(`  context: ${q.context}`);
        if (q.options.length) console.log(`  options: ${q.options.map((o: string, i: number) => `${i + 1}) ${o}`).join('  ')}`);
        if (q.recommendation) console.log(`  recommendation: ${q.recommendation}`);
      }
      return;
    }
    case 'answer': {
      const [id, ...words] = rest;
      if (!id || !words.length) throw new Error('usage: auto-engineer answer <id> <text...>  (a number picks that option)');
      const s = await call(values, '/api/state');
      const q = s.questions.find((x: any) => x.id === id);
      let answer = words.join(' ');
      if (q && /^\d+$/.test(answer) && q.options[Number(answer) - 1]) answer = q.options[Number(answer) - 1];
      await call(values, `/api/questions/${id}/answer`, { answer });
      return console.log(`ok: answered ${id}: ${answer}`);
    }
    case 'dismiss': {
      if (!rest[0]) throw new Error('usage: auto-engineer dismiss <KEY>');
      const r = await call(values, `/api/tickets/${encodeURIComponent(rest[0].toUpperCase())}/dismiss-questions`, {});
      return console.log(`ok: dismissed ${r.dismissed} question(s)`);
    }
    case 'open': {
      const url = baseUrl(values);
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
      return console.log(url);
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e instanceof ConfigError ? e.message : `error: ${(e as Error).message}`);
  process.exit(1);
});
