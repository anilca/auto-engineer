// In-memory Jira + scripted agent, used by `auto-engineer demo` and the tests.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { JiraApi, JiraComment, JiraIssue, JiraRemoteLink, NewIssue } from './jira/client.ts';
import type { AgentRequest, AgentResult, AgentRunner, StageOutcome } from './agent/runner.ts';

const adf = (text: string) => ({ type: 'doc', version: 1, content: text.split('\n\n').map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })) });

export interface FakeIssueSpec {
  key: string;
  summary: string;
  priority?: string;
  status?: string;
  statusCategory?: string;
  description?: string;
  blockedBy?: { key: string; summary?: string; status?: string; statusCategory?: string }[];
  comments?: { author: string; text: string }[];
  attachments?: { filename: string; content: string }[];
  onBoard?: boolean;
  /** Parent issue key (epic or story above a subtask). */
  parent?: string;
}

export class FakeJira implements JiraApi {
  readonly baseUrl = 'https://example.atlassian.net';
  issues = new Map<string, FakeIssueSpec>();
  calls: string[] = [];

  constructor(specs: FakeIssueSpec[]) {
    for (const s of specs) this.issues.set(s.key, s);
  }

  private toIssue(s: FakeIssueSpec): JiraIssue {
    return {
      key: s.key,
      names: { customfield_100: 'Acceptance Criteria' },
      fields: {
        summary: s.summary,
        status: { name: s.status ?? 'To Do', statusCategory: { key: s.statusCategory ?? 'new' } },
        priority: { name: s.priority ?? 'Medium' },
        issuetype: { name: 'Story' },
        labels: [],
        components: [],
        created: '2026-12-01T10:00:00.000+0000',
        updated: '2026-12-10T10:00:00.000+0000',
        description: adf(s.description ?? `Implement: ${s.summary}`),
        ...(s.parent ? { parent: { key: s.parent, fields: { summary: this.issues.get(s.parent)?.summary ?? '' } } } : {}),
        customfield_100: adf('Given the feature, when used, then it works.'),
        attachment: (s.attachments ?? []).map((a, i) => ({ id: String(i + 1), filename: a.filename, mimeType: 'text/plain', size: a.content.length, content: `${this.baseUrl}/att/${s.key}/${i}` })),
        issuelinks: (s.blockedBy ?? []).map((b) => ({
          type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
          inwardIssue: { key: b.key, fields: { summary: b.summary ?? this.issues.get(b.key)?.summary ?? '', status: { name: b.status ?? 'To Do', statusCategory: { key: b.statusCategory ?? 'new' } } } },
        })),
      },
    };
  }

  async boardIssues(): Promise<JiraIssue[]> {
    this.calls.push('boardIssues');
    return [...this.issues.values()].filter((s) => s.onBoard !== false && s.statusCategory !== 'done').map((s) => this.toIssue(s));
  }
  async issue(key: string): Promise<JiraIssue> {
    this.calls.push(`issue:${key}`);
    const s = this.issues.get(key);
    if (!s) throw new Error(`Jira 404 for issue ${key}`);
    return this.toIssue(s);
  }
  async comments(key: string): Promise<JiraComment[]> {
    return (this.issues.get(key)?.comments ?? []).map((c, i) => ({ id: String(i), author: { displayName: c.author }, created: `2026-12-0${(i % 9) + 1}T09:00:00.000+0000`, body: adf(c.text) }));
  }
  async remoteLinks(): Promise<JiraRemoteLink[]> {
    return [];
  }
  async searchIssues(jql: string, _fields: string[], max: number): Promise<JiraIssue[]> {
    this.calls.push(`search:${jql}`);
    const parent = jql.match(/parent\s*=\s*"?([\w-]+)"?/i)?.[1];
    return [...this.issues.values()].filter((s) => parent && s.parent === parent).slice(0, max).map((s) => this.toIssue(s));
  }
  async download(url: string): Promise<Buffer | null> {
    const [, , key, i] = new URL(url).pathname.split('/');
    return Buffer.from(this.issues.get(key)?.attachments?.[Number(i)]?.content ?? '');
  }
  async confluencePage(): Promise<null> {
    return null;
  }
  created: NewIssue[] = [];
  links: { type: string; inward: string; outward: string }[] = [];
  async myAccountId(): Promise<string> {
    return 'me-123';
  }
  async createIssue(i: NewIssue): Promise<{ key: string }> {
    const project = i.projectKey;
    const n = 900 + this.created.length + 1;
    const key = `${project}-${n}`;
    this.created.push(i);
    this.issues.set(key, { key, summary: i.summary, description: i.description, parent: i.parentKey, onBoard: false });
    return { key };
  }
  async linkIssues(type: string, inward: string, outward: string): Promise<void> {
    this.links.push({ type, inward, outward });
  }
}

export type Script = (req: AgentRequest, stage: string, key: string, call: number) => Partial<StageOutcome> & { error?: string; status?: StageOutcome['status'] };

/** Agent that follows a script instead of calling Claude. */
export class FakeAgent implements AgentRunner {
  calls: { key: string; stage: string; resume?: string; prompt: string; systemPrompt: string; addDirs: string[]; readOnlyDirs: string[] }[] = [];
  private readonly script: Script;
  private readonly delayMs: number;

  constructor(script: Script, delayMs = 0) {
    this.script = script;
    this.delayMs = delayMs;
  }

  async run(req: AgentRequest, onActivity: (t: string) => void, signal: AbortSignal): Promise<AgentResult> {
    const stage = req.logFile.split('/').pop()!.replace('.log', '');
    const key = req.systemPrompt.match(/^Ticket (\S+):/m)?.[1] ?? '?';
    const call = this.calls.filter((c) => c.key === key && c.stage === stage).length;
    this.calls.push({ key, stage, resume: req.resumeSessionId, prompt: req.prompt, systemPrompt: req.systemPrompt, addDirs: req.addDirs, readOnlyDirs: req.readOnlyDirs ?? [] });
    mkdirSync(dirname(req.logFile), { recursive: true });
    const skill = req.prompt.match(/(?:Use|follow) the (\S+) skill/)?.[1] ?? 'investigation';
    const steps = ['Skill: ' + skill, 'Read: context/ticket.md', 'Edit: src/feature.ts', 'Bash: npm test'];
    for (const s of steps) {
      if (signal.aborted) return { outcome: null, costUsd: 0.01, sessionId: `sess-${key}-${stage}`, error: 'stopped by user', aborted: true };
      onActivity(s);
      appendFileSync(req.logFile, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: s.split(':')[0], input: { description: s } }] } }) + '\n');
      await new Promise((r) => setTimeout(r, this.delayMs / steps.length));
    }
    if (signal.aborted) return { outcome: null, costUsd: 0.01, sessionId: `sess-${key}-${stage}`, error: 'stopped by user', aborted: true };
    const r = this.script(req, stage, key, call);
    if (r.error) return { outcome: null, costUsd: 0.01, sessionId: `sess-${key}-${stage}`, error: r.error };
    if (stage === 'implement') writeFileSync(join(req.cwd, `${key}.txt`), `implemented ${key}\n`);
    // Explore is conversational, so auto-engineer asks for notes in the context dir.
    const notesFile = stage === 'explore' ? req.prompt.match(/write your exploration to (\S+) with/)?.[1] : undefined;
    if (notesFile) writeFileSync(notesFile, `# Exploration: ${key}\n\n## Insights & Decisions\n\n- demo\n`);
    // Pocock flow: the plan stage writes spec.md outside the repo.
    const specFile = stage === 'plan' ? req.prompt.match(/Write the spec to (\S+) using/)?.[1] : undefined;
    if (specFile) writeFileSync(specFile, `## Problem Statement\n\nDemo spec for ${key}.\n\n## Testing Decisions\n\n- Seam: the public API.\n`);
    const outcome: StageOutcome = {
      status: r.status ?? 'done',
      summary: r.summary ?? `${stage} finished for ${key}`,
      changeName: r.changeName ?? (stage === 'plan' ? `${key.toLowerCase()}-demo-change` : undefined),
      explorationPath: stage === 'explore' ? notesFile : undefined,
      questions: r.questions ?? [],
      decisions: r.decisions ?? [],
    };
    appendFileSync(req.logFile, JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.05 }) + '\n');
    return { outcome, costUsd: 0.05, sessionId: `sess-${key}-${stage}` };
  }
}

export const DEMO_ISSUES: FakeIssueSpec[] = [
  { key: 'DEMO-1', summary: 'Add customer export endpoint', priority: 'High', comments: [{ author: 'PO', text: 'CSV is enough for now.' }], attachments: [{ filename: 'sample.csv', content: 'id,name\n1,Ada\n' }] },
  { key: 'DEMO-2', summary: 'Fix rounding in invoice totals', priority: 'Highest' },
  { key: 'DEMO-3', summary: 'Schedule nightly export job', priority: 'Highest', blockedBy: [{ key: 'DEMO-1' }] },
  { key: 'DEMO-4', summary: 'Show export status in admin UI', priority: 'Medium', blockedBy: [{ key: 'OTHER-9', summary: 'Admin UI framework upgrade', status: 'In Progress', statusCategory: 'indeterminate' }] },
  { key: 'DEMO-5', summary: 'Rename legacy config keys', priority: 'Low' },
];

export const demoScript: Script = (req, stage, key, call) => {
  if (key === 'DEMO-1' && stage === 'explore' && call === 0) {
    return {
      status: 'needs_input',
      summary: 'Exploration written; the export format for large datasets is unclear.',
      questions: [
        { question: 'Should the export stream rows (no size limit) or be capped at 10k rows with pagination?', context: 'The ticket says "CSV is enough" but does not mention volume; production has ~2M customers.', options: ['Stream all rows', 'Cap at 10k + pagination'], recommendation: 'Stream all rows', blocking: true },
        { question: 'Use ";" as delimiter for German Excel compatibility?', options: [], recommendation: 'Keep ","', blocking: false },
        { question: 'The admin UI needs an "Export" button for this endpoint. Handle it in a separate frontend ticket?', context: 'The button lives in the frontend repository, which is read-only for this ticket.', options: ['Yes, separate ticket', 'Not needed'], recommendation: 'Yes, separate ticket', blocking: false,
          ticketDraft: { summary: 'Admin UI: add an Export button for the customer export', description: 'Why\nDEMO-1 adds GET /api/customers/export. Admins need a way to trigger it.\n\nWhat\n- Add an "Export" button to the customer list.\n- Download the CSV from the new endpoint.\n\nAcceptance criteria\n- Clicking Export downloads the CSV.\n\nOut of scope\n- Export filters.' } },
      ],
      decisions: [{ topic: 'Endpoint path', decision: 'GET /api/customers/export', rationale: 'Matches existing REST naming in the customers module.' }],
    };
  }
  if (key === 'DEMO-5' && stage === 'implement' && call === 0) return { status: 'failed', summary: 'Tests fail: 2 snapshot tests reference old key names; needs a decision on migrating stored configs.' };
  return { decisions: stage === 'explore' ? [{ topic: 'Scope', decision: 'Single change covering the whole ticket', rationale: 'Small, cohesive scope.' }] : [] };
};
