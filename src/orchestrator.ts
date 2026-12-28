import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import type { AgentStage, Question, Stage, Ticket, TicketDraft, TicketStatus } from './types.ts';
import { STAGES, isUserAnswer } from './types.ts';
import { Store, now } from './store.ts';
import type { JiraApi, JiraIssue } from './jira/client.ts';
import { collectTicketContext } from './jira/collect.ts';
import { collectCodeChanges } from './history.ts';
import { computePlan, extractDependencies } from './deps.ts';
import type { AgentRunner } from './agent/runner.ts';
import { contextExplorationPath, contextSpecPath, relatedRepositories, stagePrompt, systemPrompt } from './agent/prompts.ts';
import { flavorOf, type SpecFlavor } from './agent/flavor.ts';
import { commitAll, git, hasOpenSpec, prepareWorkspace, resetTicketBranch, selectRepository } from './workspace.ts';
import { createPullRequest, detectProvider, originUrl, pushBranch, type PrProvider } from './pullRequest.ts';

const BOARD_FIELDS = ['summary', 'status', 'priority', 'issuelinks', 'labels', 'components', 'issuetype', 'created', 'updated'];
const NEXT: Record<AgentStage, Stage> = { explore: 'plan', plan: 'implement', implement: 'verify', verify: 'done' };
const RUNNABLE: TicketStatus[] = ['pending', 'interrupted'];
const ANSWER_ACK = '(acknowledged)';

export interface WorkspaceOps {
  prepare: typeof prepareWorkspace;
  resetBranch: typeof resetTicketBranch;
  hasOpenSpec: typeof hasOpenSpec;
  commitAll: typeof commitAll;
  originUrl: typeof originUrl;
  pushBranch: typeof pushBranch;
  createPullRequest: typeof createPullRequest;
}

export type TicketLink = 'blocks' | 'blocked-by' | 'relates' | 'none';

export interface PullRequestDraft {
  provider: PrProvider | null;
  source: string;
  target: string;
  title: string;
  body: string;
  draft: boolean;
}

export class Orchestrator {
  readonly cfg: Config;
  readonly store: Store;
  private readonly jira: JiraApi;
  private readonly agent: AgentRunner;
  private readonly ws: WorkspaceOps;
  readonly flavor: SpecFlavor;
  private readonly running = new Map<string, AbortController>();
  private readonly stagePromises = new Set<Promise<void>>();
  private readonly stageByKey = new Map<string, Promise<void>>();
  private tickTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  /** Raw dependency refs from the last time each issue was seen. */
  private readonly depRefs = new Map<string, ReturnType<typeof extractDependencies>>();

  constructor(cfg: Config, store: Store, jira: JiraApi, agent: AgentRunner, ws?: Partial<WorkspaceOps>) {
    this.cfg = cfg;
    this.store = store;
    this.jira = jira;
    this.agent = agent;
    this.ws = { prepare: prepareWorkspace, resetBranch: resetTicketBranch, hasOpenSpec, commitAll, originUrl, pushBranch, createPullRequest, ...ws };
    this.flavor = flavorOf(cfg.workflow.specTool);
  }

  // ---------------------------------------------------------------- lifecycle

  start(opts: { paused?: boolean; tickMs?: number } = {}): void {
    if (opts.paused) this.store.update((s) => void (s.runtime.paused = true));
    this.tickTimer = setInterval(() => this.tick(), opts.tickMs ?? 2000);
    this.syncTimer = setInterval(() => void this.sync(), this.cfg.jira.pollIntervalMinutes * 60_000);
    void this.sync().then(() => this.tick());
  }

  async shutdown(): Promise<void> {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    for (const ac of this.running.values()) ac.abort();
    await Promise.allSettled([...this.stagePromises]);
    this.store.flush();
  }

  /** Resolves when no stage is running (used by tests). */
  async idle(): Promise<void> {
    while (this.stagePromises.size) await Promise.allSettled([...this.stagePromises]);
  }

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  // ---------------------------------------------------------------- Jira sync

  async sync(): Promise<void> {
    if (this.store.state.runtime.syncing) return;
    this.store.update((s) => void (s.runtime.syncing = true));
    try {
      const issues = await this.jira.boardIssues(this.cfg.jira.boardId, this.cfg.jira.jql, BOARD_FIELDS);
      const seen = new Set<string>();
      issues.forEach((issue, rank) => {
        seen.add(issue.key);
        this.upsert(issue, rank, 'board');
      });
      // Manual tickets are not on the board: refresh their dependency info too.
      for (const t of Object.values(this.store.state.tickets)) {
        if (t.source === 'manual' && !seen.has(t.key) && !['done', 'skipped'].includes(t.status)) {
          try {
            this.upsert(await this.jira.issue(t.key), t.rank, 'manual');
          } catch (e) {
            this.store.log('warn', `could not refresh: ${(e as Error).message}`, t.key);
          }
        }
      }
      const removed: string[] = [];
      this.store.update((s) => {
        for (const t of Object.values(s.tickets)) {
          if (t.source !== 'board' || seen.has(t.key)) continue;
          t.onBoard = false;
          // Done, reassigned or moved off the board: drop it from the list (a running stage finishes first).
          // Context files, branches and worktrees stay on disk.
          if (this.running.has(t.key)) continue;
          delete s.tickets[t.key];
          for (const q of Object.values(s.questions)) if (q.ticketKey === t.key) delete s.questions[q.id];
          removed.push(t.key);
        }
        s.runtime.lastSyncAt = now();
        s.runtime.lastSyncError = undefined;
      });
      for (const key of removed) this.store.log('info', 'left the board (done or reassigned); removed from the list', key);
      this.store.log('info', `synced ${issues.length} ticket(s) from board ${this.cfg.jira.boardId}`);
    } catch (e) {
      this.store.update((s) => void (s.runtime.lastSyncError = (e as Error).message));
      this.store.log('error', `Jira sync failed: ${(e as Error).message}`);
    } finally {
      this.store.update((s) => void (s.runtime.syncing = false));
      this.recompute();
    }
  }

  private upsert(issue: JiraIssue, rank: number, source: Ticket['source']): void {
    const f = issue.fields;
    this.depRefs.set(issue.key, extractDependencies(f.issuelinks, this.cfg.jira.dependencyLinkTypes));
    this.store.update((s) => {
      const existing = s.tickets[issue.key];
      const base = {
        summary: f.summary ?? '',
        url: `${this.jira.baseUrl}/browse/${issue.key}`,
        issueType: f.issuetype?.name,
        jiraStatus: f.status?.name ?? '',
        jiraStatusCategory: f.status?.statusCategory?.key ?? '',
        priority: f.priority?.name ?? 'Medium',
        rank,
        created: f.created ?? '',
        updated: f.updated ?? '',
        labels: f.labels ?? [],
        components: (f.components ?? []).map((c: any) => c.name),
        onBoard: source === 'board',
      };
      if (!existing) {
        s.tickets[issue.key] = {
          key: issue.key, ...base, source,
          stage: 'context', status: 'pending', dependsOn: [], externalBlockers: [], ignoreDependencies: false,
          sessions: {}, attempts: {}, decisions: [], notes: [], history: [{ at: now(), stage: 'context', status: 'pending', message: `discovered (${source})` }],
          costUsd: 0,
        };
        return;
      }
      const changed = existing.updated && base.updated && existing.updated !== base.updated;
      Object.assign(existing, base, { source: existing.source === 'manual' && source === 'board' ? 'board' : existing.source });
      // Ticket edited in Jira before real work started: collect context again.
      if (changed && existing.stage === 'explore' && existing.status !== 'running' && !existing.sessions.explore) {
        existing.stage = 'context';
        if (existing.status !== 'skipped') existing.status = 'pending';
        existing.statusReason = 'ticket changed in Jira; refreshing context';
      }
    });
  }

  /** Recomputes dependencies, blocked state and execution order. */
  recompute(): void {
    this.store.update((s) => {
      const tickets = Object.values(s.tickets);
      const keys = new Set(tickets.map((t) => t.key));
      for (const t of tickets) {
        const refs = this.depRefs.get(t.key);
        if (!refs) continue; // keep previous info until we see the issue again
        t.dependsOn = refs.filter((r) => keys.has(r.key) && s.tickets[r.key].jiraStatusCategory !== 'done').map((r) => r.key);
        t.externalBlockers = refs
          .filter((r) => !keys.has(r.key) && r.statusCategory !== 'done')
          .map((r) => ({ key: r.key, summary: r.summary, status: r.status }));
      }
      const plan = computePlan(
        tickets.map((t) => ({
          key: t.key, priority: t.priority, rank: t.rank, created: t.created, pinnedAt: t.pinnedAt,
          dependsOn: t.dependsOn, ignoreDependencies: t.ignoreDependencies,
          done: ['done', 'skipped'].includes(t.status) || t.jiraStatusCategory === 'done',
        })),
        this.cfg.jira.priorityOrder,
      );
      for (const t of tickets) t.order = undefined;
      plan.order.forEach((k, i) => (s.tickets[k].order = i));
      for (const t of tickets) {
        if (!['pending', 'blocked'].includes(t.status)) continue;
        const waiting = plan.waitingOn[t.key] ?? [];
        const external = t.ignoreDependencies ? [] : t.externalBlockers;
        let reason: string | undefined;
        if (plan.cycles.includes(t.key) && waiting.length) reason = `dependency cycle with ${waiting.join(', ')} — ignore one dependency to continue`;
        else if (waiting.length) reason = `waiting for ${waiting.join(', ')}`;
        else if (external.length) reason = `blocked by ${external.map((b) => `${b.key} (${b.status ?? '?'})`).join(', ')} outside your board`;
        if (reason) {
          t.status = 'blocked';
          t.statusReason = reason;
        } else if (t.status === 'blocked') {
          t.status = 'pending';
          t.statusReason = 'dependencies resolved';
        }
      }
    });
  }

  // ---------------------------------------------------------------- scheduling

  tick(): void {
    const s = this.store.state;
    const free = this.maxParallel() - this.running.size;
    if (free <= 0) return;
    const tickets = Object.values(s.tickets);
    let allowed: Set<string> | null = null;
    if (this.cfg.workflow.mode === 'manual') {
      // Manual mode: only tickets the user started run; their blockers do not start on their own.
      allowed = new Set(tickets.filter((t) => t.forceRun).map((t) => t.key));
    } else if (s.runtime.paused) {
      // While paused only "work on this now" tickets (and what they wait for) run.
      allowed = new Set();
      const stack = tickets.filter((t) => t.forceRun).map((t) => t.key);
      while (stack.length) {
        const k = stack.pop()!;
        if (allowed.has(k)) continue;
        allowed.add(k);
        stack.push(...(s.tickets[k]?.dependsOn ?? []));
      }
    }
    const candidates = tickets
      .filter((t) => RUNNABLE.includes(t.status) && !this.running.has(t.key) && (!allowed || allowed.has(t.key)))
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9));
    for (const t of candidates.slice(0, free)) this.launch(t.key);
  }

  isManual(): boolean {
    return this.cfg.workflow.mode === 'manual';
  }

  /** Without worktrees all tickets share one checkout, so only one may run at a time. */
  maxParallel(): number {
    return this.cfg.git.useWorktrees ? this.cfg.workflow.maxParallel : 1;
  }

  private launch(key: string): void {
    const ac = new AbortController();
    this.running.set(key, ac);
    const p = this.runStage(key, ac.signal)
      .catch((e) => {
        const t = this.store.ticket(key);
        if (t) this.store.transition(key, t.stage, 'failed', `internal error: ${(e as Error).message}`);
      })
      .finally(() => {
        this.running.delete(key);
        this.stagePromises.delete(p);
        this.stageByKey.delete(key);
        this.recompute();
        setImmediate(() => this.tick());
      });
    this.stagePromises.add(p);
    this.stageByKey.set(key, p);
  }

  private ticketDir(key: string): string {
    return join(this.cfg.dataDir, 'tickets', key);
  }

  private async runStage(key: string, signal: AbortSignal): Promise<void> {
    const t = this.store.ticket(key)!;
    const stage = t.stage;
    this.store.update((s) => {
      const x = s.tickets[key];
      x.attempts[stage] = (x.attempts[stage] ?? 0) + 1;
    });
    this.store.transition(key, stage, 'running', `${stage} started`);

    if (stage === 'context') return this.runContext(key);
    if (stage === 'done') return this.store.transition(key, 'done', 'done', 'already done');
    return this.runAgentStage(key, stage, signal);
  }

  private async runContext(key: string): Promise<void> {
    const res = await collectTicketContext(this.jira, key, this.ticketDir(key), this.cfg.jira);
    if (this.cfg.git.changeHistoryDays > 0) {
      const h = await collectCodeChanges(this.cfg.repositories, key, res.relatedKeys, res.dir, { days: this.cfg.git.changeHistoryDays, maxCommits: this.cfg.git.maxHistoryCommits });
      appendFileSync(res.ticketFile, `\n## Code changes\n\n${h.relatedCommits} commit(s) in the configured repositories mention this ticket or a related one; recent base-branch commits too → \`context/changes.md\`\n`);
      res.files.push('changes.md');
      res.warnings.push(...h.warnings);
    }
    this.writeAnswers(key);
    for (const w of res.warnings) this.store.log('warn', w, key);
    this.store.transition(key, 'explore', 'pending', `context collected (${res.files.length} file(s), ${res.warnings.length} warning(s))`, {
      contextCollectedAt: now(),
      contextUpdated: res.updated,
    });
  }

  /** Repository + worktree + OpenSpec checks. Returns false if the ticket now waits on the user. */
  private async ensureWorkspace(key: string, stage: Stage): Promise<boolean> {
    const t = this.store.ticket(key)!;
    if (this.cfg.git.useWorktrees && t.worktree && t.branch && t.repo) return true;
    const repo = selectRepository(this.cfg, t);
    if (!repo) {
      this.ask(key, stage, {
        kind: 'repo',
        question: `Which repository should ${key} be implemented in?`,
        context: `No repository rule matched (project ${key.split('-')[0]}, components: ${t.components.join(', ') || '-'}, labels: ${t.labels.join(', ') || '-'}). Add a "match" rule in the config to avoid this question next time.`,
        options: this.cfg.repositories.map((r) => r.name),
      });
      return false;
    }
    let baseRef: string | undefined;
    if (this.cfg.git.stackOnDependencies && t.dependsOn.length === 1) {
      const dep = this.store.ticket(t.dependsOn[0]);
      if (dep?.status === 'done' && dep.repo === repo.name && dep.branch) baseRef = dep.branch;
    }
    const managed = Object.values(this.store.state.tickets).map((x) => x.branch).filter((b): b is string => !!b);
    const firstTime = !t.branch;
    const ws = await this.ws.prepare(this.cfg, repo, t, baseRef, managed);
    const startedFrom = ws.baseRef ?? baseRef ?? repo.baseBranch;
    this.store.setTicket(key, { repo: repo.name, worktree: ws.worktree, branch: ws.branch, ...(firstTime || ws.baseRef ? { baseRef: startedFrom } : {}) });
    if (ws.warning) this.store.log('warn', ws.warning, key);
    if (firstTime) this.store.log('info', `branch ${ws.branch} in ${ws.worktree} (based on ${startedFrom})`, key);
    return true;
  }

  private async runAgentStage(key: string, stage: AgentStage, signal: AbortSignal): Promise<void> {
    if (!(await this.ensureWorkspace(key, stage))) return;
    let t = this.store.ticket(key)!;

    let openspecNote = '';
    if (this.flavor.needsOpenSpec && (stage === 'explore' || stage === 'plan') && !this.ws.hasOpenSpec(t.worktree!)) {
      const mode = this.cfg.workflow.initOpenSpecIfMissing;
      if (mode === 'never') return this.store.transition(key, stage, 'failed', `repository ${t.repo} has no openspec/ directory (initOpenSpecIfMissing = never)`);
      if (mode === 'ask' && !t.initOpenSpec) {
        this.ask(key, stage, {
          kind: 'openspec-init',
          question: `Repository "${t.repo}" is not initialised for OpenSpec. Initialise it?`,
          context: `The ${this.flavor.name} flow needs an openspec/ directory. The agent would run \`${this.flavor.initCommand}\` on the ticket branch.`,
          options: ['Initialise OpenSpec', 'Skip this ticket'],
          recommendation: 'Initialise OpenSpec',
        });
        return;
      }
      openspecNote = `\n\nThis repository has no openspec/ directory yet: first initialise it non-interactively with \`${this.flavor.initCommand}\` (configure it for Claude Code), commit that, then continue.`;
    }

    this.writeAnswers(key);
    const contextDir = join(this.ticketDir(key), 'context');
    const questions = Object.values(this.store.state.questions).filter((q) => q.ticketKey === key && q.kind !== 'repo' && q.kind !== 'openspec-init');
    const resumeId = t.resume ? t.sessions[stage] : undefined;
    const baseRef = t.baseRef ?? this.cfg.repositories.find((r) => r.name === t.repo)?.baseBranch ?? 'main';
    let prompt = stagePrompt(stage, t, this.cfg, questions, !!resumeId, contextDir, baseRef) + openspecNote;
    if (stage === 'verify' && this.flavor.kind === 'openspec' && this.cfg.workflow.archiveAfterVerify && !resumeId) {
      prompt += `\n\nIf verification passes, archive the change with the ${this.flavor.skills.archive} skill (change "${t.changeName}", sync specs, no questions).`;
    }
    this.store.setTicket(key, { resume: false });

    const result = await this.agent.run(
      {
        cwd: t.worktree!,
        prompt,
        systemPrompt: systemPrompt(this.cfg, t, contextDir),
        addDirs: this.flavor.kind === 'pocock' ? [this.ticketDir(key), this.cfg.workflow.pocockSkillsDir] : [this.ticketDir(key)],
        readOnlyDirs: relatedRepositories(this.cfg, t).map((r) => r.path),
        resumeSessionId: resumeId,
        logFile: join(this.ticketDir(key), 'logs', `${stage}.log`),
        timeoutMs: this.cfg.claude.stageTimeoutMinutes * 60_000,
      },
      (activity) => this.store.setTicket(key, { activity }),
      signal,
    );

    // The user may have skipped / re-run this ticket while the agent was working.
    const superseded = (() => {
      const cur = this.store.ticket(key)!;
      return cur.status !== 'running' || cur.stage !== stage;
    })();
    this.store.update((s) => {
      const x = s.tickets[key];
      x.costUsd = Math.round((x.costUsd + result.costUsd) * 10000) / 10000;
      if (result.sessionId && !superseded) x.sessions[stage] = result.sessionId;
      if (superseded) x.activity = undefined;
    });
    if (superseded) return;

    if (result.aborted) return this.store.transition(key, stage, 'interrupted', 'stopped by user; will resume the session', { resume: !!result.sessionId });
    if (!result.outcome) return this.store.transition(key, stage, 'failed', result.error ?? 'agent failed');

    const o = result.outcome;
    this.store.update((s) => {
      const x = s.tickets[key];
      x.lastSummary = o.summary;
      if (o.changeName && this.flavor.kind === 'openspec') x.changeName = o.changeName;
      if (o.explorationPath) x.explorationPath = o.explorationPath;
      for (const d of o.decisions) x.decisions.push({ ...d, stage, at: now() });
    });
    for (const q of o.questions) {
      this.store.addQuestion({ ticketKey: key, stage, kind: 'agent', question: q.question, context: q.context, options: q.options ?? [], recommendation: q.recommendation, blocking: q.blocking, ...(q.ticketDraft ? { ticketDraft: q.ticketDraft } : {}) });
    }
    if (o.status === 'needs_input' && !o.questions.some((q) => q.blocking)) {
      this.store.addQuestion({ ticketKey: key, stage, kind: 'agent', question: `The agent needs input to continue: ${o.summary}`, options: [], blocking: true });
    }

    t = this.store.ticket(key)!;
    if (this.store.openQuestions(key).some((q) => q.blocking)) {
      return this.store.transition(key, stage, 'awaiting_input', `waiting for your answers (${o.summary.slice(0, 120)})`);
    }
    if (o.status === 'failed') return this.store.transition(key, stage, 'failed', o.summary);
    if (stage === 'explore' && !t.explorationPath && existsSync(contextExplorationPath(contextDir))) {
      this.store.setTicket(key, { explorationPath: contextExplorationPath(contextDir) });
      t = this.store.ticket(key)!;
    }
    if (stage === 'explore' && !t.explorationPath) this.store.log('warn', 'exploration finished without a document path; planning continues without it', key);
    if (stage === 'plan' && this.flavor.kind === 'pocock') {
      const spec = contextSpecPath(contextDir);
      if (!existsSync(spec)) return this.store.transition(key, stage, 'failed', `planning finished but no spec was written to ${spec}`);
      this.store.setTicket(key, { specPath: spec });
      t = this.store.ticket(key)!;
    } else if (stage === 'plan' && !t.changeName) return this.store.transition(key, stage, 'failed', 'planning finished but no OpenSpec change name was returned');

    if (stage === 'verify' && this.cfg.git.commitAfterVerify && t.worktree) {
      try {
        if (await this.ws.commitAll(t.worktree, `${key}: ${t.summary}\n\nImplemented via auto-engineer (OpenSpec change ${t.changeName}).`)) {
          this.store.log('info', 'committed remaining changes', key);
        }
      } catch (e) {
        this.store.log('warn', `commit failed: ${(e as Error).message}`, key);
      }
    }
    const next = NEXT[stage];
    this.store.transition(key, next, next === 'done' ? 'done' : 'pending', o.summary, next === 'done' ? { forceRun: false, pinnedAt: undefined } : {});
  }

  private ask(key: string, stage: Stage, q: Pick<Question, 'question' | 'options' | 'kind'> & Partial<Question>): void {
    const existing = this.store.openQuestions(key).find((x) => x.kind === q.kind && x.question === q.question);
    if (!existing) this.store.addQuestion({ ticketKey: key, stage, blocking: true, ...q });
    this.store.transition(key, stage, 'awaiting_input', q.question);
  }

  private writeAnswers(key: string): void {
    const t = this.store.ticket(key);
    if (!t) return;
    const qs = Object.values(this.store.state.questions).filter((q) => q.ticketKey === key && isUserAnswer(q));
    const lines = [`# User input for ${key}`, '', 'These answers and notes come from the user and are authoritative.', ''];
    for (const q of qs) lines.push(`## Q (${q.stage}): ${q.question}`, '', `**Answer:** ${q.answer}`, '');
    if (t.notes.length) lines.push('## Notes', '', ...t.notes.map((n) => `- (${n.at}) ${n.text}`), '');
    const dir = join(this.ticketDir(key), 'context');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'answers.md'), lines.join('\n'));
  }

  // ---------------------------------------------------------------- controls

  pause(): void {
    this.store.update((s) => void (s.runtime.paused = true));
    this.store.log('info', 'paused: running stages finish, nothing new starts');
  }

  resume(): void {
    this.store.update((s) => void (s.runtime.paused = false));
    this.store.log('info', 'resumed');
    this.tick();
  }

  /** Hard stop: pause and kill running stages (they resume their session later). */
  stop(): void {
    this.store.update((s) => {
      s.runtime.paused = true;
      for (const t of Object.values(s.tickets)) t.forceRun = false;
    });
    for (const ac of this.running.values()) ac.abort();
    this.store.log('warn', `stopped: interrupted ${this.running.size} running stage(s)`);
  }

  async addTicket(key: string): Promise<Ticket> {
    key = key.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new Error(`not a Jira key: ${key}`);
    if (!this.store.ticket(key)) {
      const issue = await this.jira.issue(key);
      this.upsert(issue, 10_000, 'manual');
      this.store.log('info', 'added manually', key);
      this.recompute();
    }
    return this.store.ticket(key)!;
  }

  /** "Work on this ticket now": pin it first, run it even while paused; optionally interrupt others. */
  async workOn(key: string, opts: { preempt?: boolean; ignoreDependencies?: boolean } = {}): Promise<Ticket> {
    const t = await this.addTicket(key);
    key = t.key;
    this.store.update((s) => {
      const x = s.tickets[key];
      x.pinnedAt = Date.now();
      x.forceRun = true;
      if (opts.ignoreDependencies) x.ignoreDependencies = true;
      if (['failed', 'skipped'].includes(x.status)) {
        x.status = 'pending';
        x.statusReason = 'requested by you';
      }
    });
    this.store.log('info', 'work on this now (pinned)', key);
    this.recompute();
    if (opts.preempt && !this.running.has(key) && this.running.size >= this.cfg.workflow.maxParallel) {
      const victim = [...this.running.keys()].sort((a, b) => (this.store.ticket(b)?.order ?? 0) - (this.store.ticket(a)?.order ?? 0))[0];
      if (victim) {
        this.store.log('info', `interrupting ${victim} to make room for ${key}`);
        this.running.get(victim)!.abort();
      }
    }
    this.tick();
    return this.store.ticket(key)!;
  }

  retry(key: string): void {
    const t = this.mustGet(key);
    if (this.running.has(key)) throw new Error(`${key} is running`);
    this.store.transition(key, t.stage, 'pending', 'retry requested', {
      resume: t.status === 'interrupted' ? t.resume : false,
      ...(this.isManual() ? { forceRun: true } : {}),
    });
    this.recompute();
    this.tick();
  }

  skip(key: string): void {
    this.mustGet(key);
    this.running.get(key)?.abort();
    const t = this.mustGet(key);
    this.store.transition(key, t.stage, 'skipped', 'skipped by you', { forceRun: false, pinnedAt: undefined });
    this.recompute();
  }

  ignoreDependencies(key: string, ignore = true): void {
    this.mustGet(key);
    this.store.setTicket(key, { ignoreDependencies: ignore });
    this.store.log('info', ignore ? 'dependencies ignored' : 'dependencies respected again', key);
    this.recompute();
    this.tick();
  }

  addNote(key: string, text: string): void {
    this.mustGet(key);
    this.store.update((s) => void s.tickets[key].notes.push({ text, at: now() }));
    this.writeAnswers(key);
  }

  /**
   * Whether re-running from `stage` resets the ticket branch to its base. Early stages
   * produce a new plan, so earlier commits would only get in the way.
   */
  resetsBranch(stage: Stage): boolean {
    return stage === 'context' || stage === 'explore' || stage === 'plan';
  }

  /** Restart from a given stage (e.g. re-plan after a correction). Clears later sessions. */
  async rerunFrom(key: string, stage: Stage): Promise<void> {
    let t = this.mustGet(key);
    if (!STAGES.includes(stage) || stage === 'done') throw new Error(`invalid stage ${stage}`);
    if (this.running.has(key)) {
      this.running.get(key)!.abort();
      await this.stageByKey.get(key)?.catch(() => {});
      t = this.mustGet(key);
    }
    if (this.resetsBranch(stage) && t.branch && t.repo) {
      const repo = this.cfg.repositories.find((r) => r.name === t.repo);
      if (repo) {
        const base = t.baseRef ?? repo.baseBranch;
        const backup = await this.ws.resetBranch(this.cfg, repo, t, base);
        if (backup) this.store.log('info', `branch ${t.branch} reset to ${base}; previous state kept as ${backup}`, key);
      }
    }
    const idx = STAGES.indexOf(stage);
    // Agent questions from this stage on are outdated; an open repository question is asked again with the current repository list.
    const stale = this.store.openQuestions(key)
      .filter((q) => (q.kind === 'agent' && STAGES.indexOf(q.stage) >= idx) || q.kind === 'repo').map((q) => q.id);
    const closed = this.store.closeQuestions(stale, 'superseded');
    if (closed) this.store.log('info', `closed ${closed} open question(s) from the previous attempt`, key);
    const sessions = { ...t.sessions };
    for (const s of STAGES.slice(idx)) delete sessions[s as AgentStage];
    const reset: Partial<Ticket> = { sessions, resume: false };
    if (idx <= STAGES.indexOf('explore')) reset.explorationPath = undefined;
    if (idx <= STAGES.indexOf('plan')) {
      reset.changeName = undefined;
      reset.specPath = undefined;
    }
    if (this.isManual()) reset.forceRun = true;
    this.store.transition(key, stage, 'pending', `re-run from ${stage} requested`, reset);
    this.recompute();
    this.tick();
  }

  /** Closes a non-blocking question without answering it. */
  acknowledge(id: string): void {
    const q = this.store.state.questions[id];
    if (!q) throw new Error(`unknown question ${id}`);
    if (q.answeredAt) throw new Error('question already answered');
    if (q.blocking) throw new Error('a blocking question needs an answer');
    this.store.closeQuestions([id], 'acknowledged');
  }

  /** Closes all open non-blocking questions of a ticket. Blocking ones still need an answer. */
  dismissQuestions(key: string): number {
    this.mustGet(key);
    const ids = this.store.openQuestions(key).filter((q) => !q.blocking).map((q) => q.id);
    const n = this.store.closeQuestions(ids, 'dismissed');
    if (n) this.store.log('info', `dismissed ${n} non-blocking question(s)`, key);
    return n;
  }

  // ---------------------------------------------------------------- outward actions (opt-in)

  /** Draft for a Jira ticket from a question: the agent's ticketDraft, or one built from the question. */
  ticketDraft(questionId: string): TicketDraft & { projectKey: string; issueType: string } {
    const q = this.store.state.questions[questionId];
    if (!q) throw new Error(`unknown question ${questionId}`);
    const t = this.mustGet(q.ticketKey);
    const raised = `Raised while working on ${t.key} (${t.summary}).`;
    const draft: TicketDraft = q.ticketDraft
      ? { summary: q.ticketDraft.summary, description: q.ticketDraft.description.includes(t.key) ? q.ticketDraft.description : `${q.ticketDraft.description}\n\n${raised}` }
      : {
          summary: q.question.length > 120 ? q.question.slice(0, 117) + '…' : q.question,
          description: [raised, q.question, q.context, q.recommendation ? `Recommendation: ${q.recommendation}` : ''].filter(Boolean).join('\n\n'),
        };
    const a = this.cfg.actions.createTickets;
    return { ...draft, projectKey: a.projectKey || t.key.split('-')[0], issueType: a.issueType };
  }

  /**
   * Creates a Jira ticket for a question (only with actions.createTickets.enabled; the dashboard shows the
   * draft first). The question is then answered with the new key, so the decision is in answers.md.
   */
  async createTicketFromQuestion(questionId: string, input: { summary: string; description: string; link: TicketLink }): Promise<{ key: string; url: string }> {
    const a = this.cfg.actions.createTickets;
    if (!a.enabled) throw new Error('creating tickets is turned off (actions.createTickets.enabled)');
    const q = this.store.state.questions[questionId];
    if (!q) throw new Error(`unknown question ${questionId}`);
    if (q.answeredAt) throw new Error('question already answered');
    const summary = input.summary.trim();
    if (!summary) throw new Error('summary is empty');
    const t = this.mustGet(q.ticketKey);
    const draft = this.ticketDraft(questionId);
    let parentKey: string | undefined;
    if (a.sameParent) parentKey = (await this.jira.issue(t.key)).fields.parent?.key;
    const assigneeAccountId = a.assignToMe ? await this.jira.myAccountId() : undefined;
    const { key } = await this.jira.createIssue({ projectKey: draft.projectKey, issueType: a.issueType, summary, description: input.description.trim(), parentKey, assigneeAccountId });
    const url = `${this.jira.baseUrl}/browse/${key}`;
    this.store.log('info', `created ${key} in Jira: ${summary}${parentKey ? ` (under ${parentKey})` : ''}`, t.key);
    try {
      if (input.link === 'blocks') await this.jira.linkIssues('Blocks', key, t.key);
      else if (input.link === 'blocked-by') await this.jira.linkIssues('Blocks', t.key, key);
      else if (input.link === 'relates') await this.jira.linkIssues('Relates', key, t.key);
    } catch (e) {
      this.store.log('warn', `${key} created, but linking it to ${t.key} failed: ${(e as Error).message}`, t.key);
    }
    this.store.update((s) => void (s.questions[questionId].createdTicket = key));
    this.answer(questionId, `Created ${key} for this: ${summary}`);
    return { key, url };
  }

  /** Default title, body and branches for a ticket's pull request (shown in the dashboard before anything runs). */
  async pullRequestDraft(key: string): Promise<PullRequestDraft> {
    const t = this.mustGet(key);
    const repo = this.cfg.repositories.find((r) => r.name === t.repo);
    if (!repo || !t.branch) throw new Error(`${key} has no branch yet`);
    const p = this.cfg.actions.pullRequests;
    const provider = p.provider === 'auto' ? detectProvider(await this.ws.originUrl(repo.path).catch(() => '')) : p.provider;
    const target = (t.baseRef ?? repo.baseBranch).replace(/^origin\//, '');
    const decisions = t.decisions.filter((d) => d.stage !== 'context').slice(-10).map((d) => `- **${d.topic}:** ${d.decision}`);
    const body = [`Jira: ${t.url}`, t.lastSummary ?? '', decisions.length ? `**Decisions made along the way**\n\n${decisions.join('\n')}` : ''].filter(Boolean).join('\n\n');
    return { provider, source: t.branch, target, title: `${t.key}: ${t.summary}`, body, draft: p.draft };
  }

  /** Pushes the ticket branch and opens a pull request (only with actions.pullRequests.enabled, after you confirm). */
  async openPullRequest(key: string, input: { title: string; body: string; target: string; draft: boolean }): Promise<string> {
    if (!this.cfg.actions.pullRequests.enabled) throw new Error('opening pull requests is turned off (actions.pullRequests.enabled)');
    const t = this.mustGet(key);
    if (this.running.has(key)) throw new Error(`${key} is running; wait until the stage finishes`);
    if (t.pullRequestUrl) throw new Error(`${key} already has a pull request: ${t.pullRequestUrl}`);
    const d = await this.pullRequestDraft(key);
    if (!d.provider) throw new Error('cannot tell whether origin is GitHub or Azure DevOps; set actions.pullRequests.provider');
    const repo = this.cfg.repositories.find((r) => r.name === t.repo)!;
    // Uncommitted work only matters where this ticket's branch is checked out (its worktree, or the shared checkout
    // while it is on this branch); in a shared checkout another ticket's changes are not this ticket's business.
    const dir = this.cfg.git.useWorktrees && t.worktree ? t.worktree : repo.path;
    const checkedOut = dir !== repo.path || (await git(repo.path, ['rev-parse', '--abbrev-ref', 'HEAD'])) === t.branch;
    if (checkedOut && (await git(dir, ['status', '--porcelain']))) throw new Error(`${key} has uncommitted changes in ${dir}; commit or discard them first`);
    const target = input.target.trim() || d.target;
    const ahead = Number(await git(repo.path, ['rev-list', '--count', `${target}..${d.source}`]).catch(() => '1'));
    if (ahead === 0) throw new Error(`${d.source} has no commits that are not on ${target}`);
    await this.ws.pushBranch(repo.path, d.source);
    this.store.log('info', `pushed ${d.source} to origin`, key);
    const url = await this.ws.createPullRequest(d.provider, repo.path, { source: d.source, target, title: input.title.trim() || d.title, body: input.body, draft: input.draft });
    this.store.setTicket(key, { pullRequestUrl: url });
    this.store.log('info', `opened ${input.draft ? 'draft ' : ''}pull request ${url}`, key);
    return url;
  }

  answer(id: string, answer: string): Question {
    const q = this.store.state.questions[id];
    if (!q) throw new Error(`unknown question ${id}`);
    if (q.answeredAt) throw new Error('question already answered');
    answer = answer.trim();
    if (!answer) throw new Error('answer is empty');
    this.store.update((s) => {
      const x = s.questions[id];
      x.answer = answer;
      x.answeredAt = now();
    });
    const t = this.mustGet(q.ticketKey);
    if (q.kind === 'repo') {
      const repo = this.cfg.repositories.find((r) => r.name.toLowerCase() === answer.toLowerCase());
      if (!repo) {
        this.store.update((s) => {
          delete s.questions[id].answeredAt;
          delete s.questions[id].answer;
        });
        throw new Error(`unknown repository "${answer}" (choose one of ${this.cfg.repositories.map((r) => r.name).join(', ')})`);
      }
      this.store.setTicket(t.key, { repo: repo.name });
    } else if (q.kind === 'openspec-init') {
      if (/skip/i.test(answer)) {
        this.store.transition(t.key, t.stage, 'skipped', 'skipped: repository not initialised for OpenSpec');
        return q;
      }
      this.store.setTicket(t.key, { initOpenSpec: true });
    }
    this.writeAnswers(t.key);
    this.store.log('info', `answered: ${q.question.slice(0, 80)}`, t.key);
    if (t.status === 'awaiting_input' && !this.store.openQuestions(t.key).some((x) => x.blocking)) {
      this.store.transition(t.key, t.stage, 'pending', 'all questions answered', { resume: q.kind === 'agent' && !!t.sessions[t.stage as AgentStage] });
      this.recompute();
      this.tick();
    }
    return q;
  }

  private mustGet(key: string): Ticket {
    const t = this.store.ticket(key);
    if (!t) throw new Error(`unknown ticket ${key}`);
    return t;
  }
}

export { ANSWER_ACK };
