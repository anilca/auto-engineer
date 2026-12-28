import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildConfig } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { Orchestrator, type WorkspaceOps } from '../src/orchestrator.ts';
import { FakeAgent, FakeJira, type FakeIssueSpec, type Script } from '../src/demo.ts';

process.env.AUTO_ENGINEER_QUIET = '1';
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'test';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'test@local';

export function makeRepo(dir: string, name = 'repo', openspec = true): string {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  if (openspec) {
    mkdirSync(join(repo, 'openspec'));
    writeFileSync(join(repo, 'openspec', 'project.md'), '# p\n');
  } else writeFileSync(join(repo, 'README.md'), '# r\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'init']]) execFileSync('git', args, { cwd: repo });
  return repo;
}

export function setup(specs: FakeIssueSpec[], script: Script = () => ({}), over: Record<string, any> = {}, delayMs = 0, ws: Partial<WorkspaceOps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ae-test-'));
  const repo = makeRepo(dir);
  const cfg = buildConfig(
    { dataDir: join(dir, 'data'), jira: { boardId: 1 }, repositories: [{ name: 'repo', path: repo, baseBranch: 'main' }], ...over },
    dir,
    { requireJira: false },
  );
  const jira = new FakeJira(structuredClone(specs));
  const agent = new FakeAgent(script, delayMs);
  const store = new Store(join(dir, 'data', 'state.json'));
  const orch = new Orchestrator(cfg, store, jira, agent, ws);
  const drain = async () => {
    for (let i = 0; i < 100; i++) {
      orch.tick();
      await orch.idle();
      await new Promise((r) => setImmediate(r));
      if (!Object.values(store.state.tickets).some((t) => orch.isRunning(t.key))) {
        orch.tick();
        if (!Object.values(store.state.tickets).some((t) => orch.isRunning(t.key))) return;
      }
    }
    throw new Error('drain did not settle');
  };
  return { dir, repo, cfg, jira, agent, store, orch, drain, t: (k: string) => store.state.tickets[k] };
}
