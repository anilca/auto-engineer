// Shared domain types.

/** Pipeline steps a ticket moves through, in order. */
export const STAGES = ['context', 'explore', 'plan', 'implement', 'verify', 'done'] as const;
export type Stage = (typeof STAGES)[number];

/** Agent-driven stages (each one is a Claude Code run). */
export type AgentStage = 'explore' | 'plan' | 'implement' | 'verify';

export type TicketStatus =
  | 'pending' // ready to run its current stage (subject to ordering)
  | 'running' // current stage is executing
  | 'awaiting_input' // waiting for the user to answer blocking questions
  | 'blocked' // waiting on dependencies
  | 'interrupted' // a hard stop killed the running stage; resumes on resume
  | 'failed' // stage failed; needs retry
  | 'skipped' // user skipped it, or it left the board before starting
  | 'done';

export interface Decision {
  topic: string;
  decision: string;
  rationale: string;
  stage: Stage;
  at: string;
}

export interface HistoryEntry {
  at: string;
  stage: Stage;
  status: TicketStatus;
  message: string;
}

export interface ExternalBlocker {
  key: string;
  summary?: string;
  status?: string;
}

export interface Ticket {
  key: string;
  summary: string;
  url: string;
  issueType?: string;
  jiraStatus: string;
  jiraStatusCategory: string;
  priority: string;
  /** Position in the board's rank order (lower = higher on the board). */
  rank: number;
  created: string;
  updated: string;
  source: 'board' | 'manual';
  onBoard: boolean;
  labels: string[];
  components: string[];

  stage: Stage;
  status: TicketStatus;
  statusReason?: string;

  /** Keys of tickets in our own set this one waits for. */
  dependsOn: string[];
  /** Blockers outside our set that are not done yet. */
  externalBlockers: ExternalBlocker[];
  ignoreDependencies: boolean;
  /** Set when the user says "work on this now"; higher = sooner. */
  pinnedAt?: number;
  /** Computed execution order (0 = next). */
  order?: number;

  repo?: string;
  branch?: string;
  worktree?: string;
  changeName?: string;
  /** Ref the ticket branch was created from (base branch or a dependency's branch). */
  baseRef?: string;
  /** Spec file written by the plan stage in the pocock flow (outside the repository). */
  specPath?: string;
  /** Pull request opened from the dashboard (actions.pullRequests). */
  pullRequestUrl?: string;
  /** Exploration notes written by the explore stage (in the ticket context folder). */
  explorationPath?: string;

  /** Claude session ids per stage, used to resume after questions/interrupts. */
  sessions: Partial<Record<AgentStage, string>>;
  attempts: Partial<Record<Stage, number>>;
  decisions: Decision[];
  notes: { text: string; at: string }[];
  history: HistoryEntry[];
  activity?: string;
  costUsd: number;
  lastSummary?: string;
  contextCollectedAt?: string;
  contextUpdated?: string;
  /** Next agent run should resume the stage's Claude session. */
  resume?: boolean;
  /** User said "work on this now": runs even while paused (with its blockers). */
  forceRun?: boolean;
  /** User agreed to initialise OpenSpec in the repository. */
  initOpenSpec?: boolean;
}

export interface Question {
  id: string;
  ticketKey: string;
  stage: Stage;
  question: string;
  context?: string;
  options: string[];
  recommendation?: string;
  blocking: boolean;
  createdAt: string;
  answer?: string;
  answeredAt?: string;
  /** Internal questions are answered by the orchestrator itself (e.g. repo choice). */
  kind?: 'agent' | 'repo' | 'openspec-init';
  /** The agent's proposal for a separate ticket, when the question is about work outside this ticket. */
  ticketDraft?: TicketDraft;
  /** Key of the Jira ticket created from this question (actions.createTickets). */
  createdTicket?: string;
  /**
   * Set when the question was closed without a real answer: the user acknowledged or dismissed it,
   * or a re-run superseded it. Such questions are never passed to the agent as user input.
   */
  closed?: 'acknowledged' | 'dismissed' | 'superseded';
}

export interface TicketDraft {
  summary: string;
  description: string;
}

/** True when the user actually answered (not acknowledged, dismissed or superseded). */
export function isUserAnswer(q: Question): boolean {
  return !!q.answeredAt && !q.closed && q.answer !== '(acknowledged)';
}

export interface AppEvent {
  at: string;
  level: 'info' | 'warn' | 'error';
  ticketKey?: string;
  message: string;
}

export interface Runtime {
  paused: boolean;
  lastSyncAt?: string;
  lastSyncError?: string;
  syncing: boolean;
}

export interface AppState {
  version: 1;
  runtime: Runtime;
  tickets: Record<string, Ticket>;
  questions: Record<string, Question>;
  events: AppEvent[];
}
