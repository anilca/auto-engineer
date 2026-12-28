import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from '../config.ts';

export interface OutcomeQuestion {
  question: string;
  context?: string;
  options?: string[];
  recommendation?: string;
  blocking: boolean;
  ticketDraft?: { summary: string; description: string };
}

export interface StageOutcome {
  status: 'done' | 'needs_input' | 'failed';
  summary: string;
  changeName?: string;
  explorationPath?: string;
  questions: OutcomeQuestion[];
  decisions: { topic: string; decision: string; rationale: string }[];
}

export const OUTCOME_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'needs_input', 'failed'] },
    summary: { type: 'string', description: 'What was done in this stage, or why it failed / what is missing.' },
    changeName: { type: 'string', description: 'The OpenSpec change name (kebab-case) this ticket uses.' },
    explorationPath: { type: 'string', description: 'Path of the exploration notes file (explore stage).' },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          context: { type: 'string', description: 'Why this matters and what you found.' },
          options: { type: 'array', items: { type: 'string' } },
          recommendation: { type: 'string' },
          blocking: { type: 'boolean', description: 'true only if you cannot responsibly continue without the answer.' },
          ticketDraft: {
            type: 'object',
            description: 'Only for work outside this ticket (another repository, a follow-up): a draft the user can turn into a separate Jira ticket.',
            properties: { summary: { type: 'string' }, description: { type: 'string' } },
            required: ['summary', 'description'],
          },
        },
        required: ['question', 'blocking'],
      },
    },
    decisions: {
      type: 'array',
      description: 'Decisions you made on your own that the user may want to review.',
      items: {
        type: 'object',
        properties: { topic: { type: 'string' }, decision: { type: 'string' }, rationale: { type: 'string' } },
        required: ['topic', 'decision', 'rationale'],
      },
    },
  },
  required: ['status', 'summary', 'questions', 'decisions'],
} as const;

export interface AgentRequest {
  cwd: string;
  prompt: string;
  systemPrompt: string;
  addDirs: string[];
  /** Extra folders the agent may read but never edit (the user's other repositories). */
  readOnlyDirs?: string[];
  resumeSessionId?: string;
  logFile: string;
  timeoutMs: number;
}

export interface AgentResult {
  outcome: StageOutcome | null;
  sessionId?: string;
  costUsd: number;
  /** Set when the run itself failed (auth, crash, timeout, killed, no structured output). */
  error?: string;
  aborted?: boolean;
}

export interface AgentRunner {
  run(req: AgentRequest, onActivity: (text: string) => void, signal: AbortSignal): Promise<AgentResult>;
}

export function parseOutcome(value: unknown): StageOutcome | null {
  let v = value;
  if (typeof v === 'string') {
    const m = v.match(/\{[\s\S]*\}\s*$/);
    if (!m) return null;
    try {
      v = JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, any>;
  if (!['done', 'needs_input', 'failed'].includes(o.status)) return null;
  return {
    status: o.status,
    summary: String(o.summary ?? ''),
    changeName: typeof o.changeName === 'string' && o.changeName ? o.changeName : undefined,
    explorationPath: typeof o.explorationPath === 'string' && o.explorationPath ? o.explorationPath : undefined,
    questions: Array.isArray(o.questions)
      ? o.questions.filter((q: any) => q && typeof q.question === 'string').map((q: any) => ({
          question: q.question,
          context: q.context,
          options: Array.isArray(q.options) ? q.options.map(String) : [],
          recommendation: q.recommendation,
          blocking: q.blocking !== false,
          ticketDraft: q.ticketDraft && typeof q.ticketDraft.summary === 'string' && q.ticketDraft.summary.trim()
            ? { summary: q.ticketDraft.summary.trim(), description: String(q.ticketDraft.description ?? '') }
            : undefined,
        }))
      : [],
    decisions: Array.isArray(o.decisions)
      ? o.decisions.filter((d: any) => d && d.topic).map((d: any) => ({ topic: String(d.topic), decision: String(d.decision ?? ''), rationale: String(d.rationale ?? '') }))
      : [],
  };
}

function describeToolUse(name: string, input: Record<string, any> = {}): string {
  const arg = input.file_path ?? input.command ?? input.skill ?? input.pattern ?? input.description ?? input.path ?? '';
  return `${name}${arg ? ': ' + String(arg).split('\n')[0].slice(0, 140) : ''}`;
}

/** Runs `claude -p` headless with streaming JSON output. */
export class ClaudeCliRunner implements AgentRunner {
  private readonly cfg: Config['claude'];
  constructor(cfg: Config['claude']) {
    this.cfg = cfg;
  }

  buildArgs(req: AgentRequest): string[] {
    const c = this.cfg;
    const args = [
      '-p', req.prompt,
      '--output-format', 'stream-json', '--verbose',
      '--json-schema', JSON.stringify(OUTCOME_SCHEMA),
      '--append-system-prompt', req.systemPrompt,
      '--permission-mode', c.permissionMode,
    ];
    if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
    if (c.model) args.push('--model', c.model);
    if (c.effort) args.push('--effort', c.effort);
    if (c.maxBudgetUsdPerStage) args.push('--max-budget-usd', String(c.maxBudgetUsdPerStage));
    const allowed = [...new Set([...c.allowedTools, ...(c.extraAllowedTools ?? [])])];
    if (allowed.length) args.push('--allowed-tools', allowed.join(','));
    const readOnly = req.readOnlyDirs ?? [];
    // "Edit(//abs/path/**)" denies every file-editing tool (Edit, Write, NotebookEdit) under that folder.
    const disallowed = [...c.disallowedTools, ...readOnly.map((d) => `Edit(/${d.replace(/\/+$/, '')}/**)`)];
    if (disallowed.length) args.push('--disallowed-tools', disallowed.join(','));
    for (const d of [...req.addDirs, ...readOnly]) args.push('--add-dir', d);
    args.push(...c.extraArgs);
    return args;
  }

  run(req: AgentRequest, onActivity: (text: string) => void, signal: AbortSignal): Promise<AgentResult> {
    mkdirSync(dirname(req.logFile), { recursive: true });
    const log = (s: string) => appendFileSync(req.logFile, s);
    log(`\n===== ${new Date().toISOString()} ${req.resumeSessionId ? `resume ${req.resumeSessionId}` : 'new session'} (cwd ${req.cwd})\n----- prompt\n${req.prompt}\n----- stream\n`);

    return new Promise((resolve) => {
      const child = spawn(this.cfg.command, this.buildArgs(req), { cwd: req.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let sessionId: string | undefined;
      let result: Record<string, any> | undefined;
      let buf = '';
      let stderr = '';
      let killedReason: string | undefined;

      const kill = (reason: string) => {
        if (killedReason) return;
        killedReason = reason;
        child.kill('SIGTERM');
        setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 5000).unref();
      };
      const timer = setTimeout(() => kill(`timed out after ${Math.round(req.timeoutMs / 60000)} min`), req.timeoutMs);
      const onAbort = () => kill('stopped by user');
      if (signal.aborted) onAbort();
      signal.addEventListener('abort', onAbort, { once: true });

      const handleLine = (line: string) => {
        if (!line.trim()) return;
        log(line + '\n');
        let ev: Record<string, any>;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.session_id) sessionId = ev.session_id;
        if (ev.type === 'assistant') {
          for (const part of ev.message?.content ?? []) {
            if (part.type === 'tool_use') onActivity(describeToolUse(part.name, part.input));
            else if (part.type === 'text' && part.text?.trim()) onActivity(part.text.trim().split('\n')[0].slice(0, 160));
          }
        } else if (ev.type === 'result') {
          result = ev;
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          handleLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        log(`[stderr] ${chunk}`);
      });

      const finish = (res: AgentResult) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        log(`----- finished: ${res.error ?? res.outcome?.status}\n`);
        resolve(res);
      };

      child.on('error', (err) => finish({ outcome: null, sessionId, costUsd: 0, error: `could not start "${this.cfg.command}": ${err.message}` }));
      child.on('close', (code) => {
        if (buf) handleLine(buf);
        const costUsd = Number(result?.total_cost_usd ?? 0);
        if (killedReason) return finish({ outcome: null, sessionId, costUsd, error: killedReason, aborted: killedReason === 'stopped by user' });
        if (!result) return finish({ outcome: null, sessionId, costUsd, error: `claude exited with code ${code} without a result. ${stderr.trim().slice(-400)}` });
        if (result.is_error) return finish({ outcome: null, sessionId, costUsd, error: String(result.result ?? result.subtype ?? 'agent error').slice(0, 600) });
        const outcome = parseOutcome(result.structured_output ?? result.result);
        if (!outcome) return finish({ outcome: null, sessionId, costUsd, error: 'agent did not return the structured stage outcome' });
        finish({ outcome, sessionId, costUsd });
      });
    });
  }
}
