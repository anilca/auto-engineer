import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AppEvent, AppState, Question, Stage, Ticket, TicketStatus } from './types.ts';

/** Normalises question text for duplicate detection. */
export function questionFingerprint(text: string): string {
  return text.toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}

const MAX_EVENTS = 500;
const MAX_HISTORY = 200;

export function now(): string {
  return new Date().toISOString();
}

function emptyState(): AppState {
  return { version: 1, runtime: { paused: false, syncing: false }, tickets: {}, questions: {}, events: [] };
}

/**
 * JSON-file backed state. All mutations go through `update`, which persists
 * (debounced, atomic rename) and emits "change" for the UI's live stream.
 */
export class Store extends EventEmitter {
  state: AppState;
  private readonly file: string | null;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(file: string | null) {
    super();
    this.file = file;
    this.state = emptyState();
    if (file && existsSync(file)) {
      try {
        this.state = { ...emptyState(), ...JSON.parse(readFileSync(file, 'utf8')) };
      } catch (e) {
        const backup = `${file}.corrupt-${Date.now()}`;
        renameSync(file, backup);
        this.log('error', `State file was unreadable, moved to ${backup}: ${(e as Error).message}`);
      }
    }
    // A previous process may have died mid-stage: nothing is running now.
    this.state.runtime.syncing = false;
    for (const t of Object.values(this.state.tickets)) {
      if (t.status === 'running') {
        t.status = 'interrupted';
        t.statusReason = 'auto-engineer restarted while this stage was running';
        t.activity = undefined;
      }
    }
  }

  update(fn: (s: AppState) => void): void {
    fn(this.state);
    this.scheduleSave();
    this.emit('change');
  }

  ticket(key: string): Ticket | undefined {
    return this.state.tickets[key];
  }

  setTicket(key: string, patch: Partial<Ticket>): void {
    this.update((s) => {
      const t = s.tickets[key];
      if (t) Object.assign(t, patch);
    });
  }

  /** Change stage/status and append to the ticket's history. */
  transition(key: string, stage: Stage, status: TicketStatus, message: string, extra: Partial<Ticket> = {}): void {
    this.update((s) => {
      const t = s.tickets[key];
      if (!t) return;
      Object.assign(t, extra, { stage, status, statusReason: message });
      if (status !== 'running') t.activity = undefined;
      t.history.push({ at: now(), stage, status, message });
      if (t.history.length > MAX_HISTORY) t.history.splice(0, t.history.length - MAX_HISTORY);
    });
    this.log(status === 'failed' ? 'error' : 'info', `${stage} → ${status}: ${message}`, key);
  }

  addQuestion(q: Omit<Question, 'id' | 'createdAt'>): Question {
    // The same question asked again (e.g. by a later stage) is merged into the open one.
    const fp = questionFingerprint(q.question);
    const dup = this.openQuestions(q.ticketKey).find((x) => questionFingerprint(x.question) === fp);
    if (dup) {
      if (q.blocking && !dup.blocking) this.update((s) => void (s.questions[dup.id].blocking = true));
      return dup;
    }
    const question: Question = { ...q, id: randomUUID().slice(0, 8), createdAt: now() };
    this.update((s) => {
      s.questions[question.id] = question;
    });
    return question;
  }

  /** Closes questions without a user answer. Returns how many were closed. */
  closeQuestions(ids: string[], reason: NonNullable<Question['closed']>): number {
    let n = 0;
    this.update((s) => {
      for (const id of ids) {
        const q = s.questions[id];
        if (!q || q.answeredAt) continue;
        q.answeredAt = now();
        q.closed = reason;
        n++;
      }
    });
    return n;
  }

  openQuestions(ticketKey?: string): Question[] {
    return Object.values(this.state.questions)
      .filter((q) => !q.answeredAt && (!ticketKey || q.ticketKey === ticketKey))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  log(level: AppEvent['level'], message: string, ticketKey?: string): void {
    const ev: AppEvent = { at: now(), level, message, ticketKey };
    this.state.events.push(ev);
    if (this.state.events.length > MAX_EVENTS) this.state.events.splice(0, this.state.events.length - MAX_EVENTS);
    const prefix = ticketKey ? `[${ticketKey}] ` : '';
    const line = `${ev.at} ${level.toUpperCase()} ${prefix}${message}`;
    if (process.env.AUTO_ENGINEER_QUIET !== '1') (level === 'error' ? console.error : console.log)(line);
    this.scheduleSave();
    this.emit('change');
  }

  private scheduleSave(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 200);
  }

  flush(): void {
    if (!this.file) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
  }
}
