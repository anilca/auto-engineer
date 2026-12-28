import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, openSync, readSync, closeSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Orchestrator } from './orchestrator.ts';
import type { Stage, Ticket } from './types.ts';

const UI_FILE = new URL('./ui/index.html', import.meta.url);
const STATUS_ORDER = ['running', 'awaiting_input', 'interrupted', 'failed', 'pending', 'blocked', 'done', 'skipped'];

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json'): void {
  const data = type === 'application/json' ? JSON.stringify(body) : String(body);
  res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function tail(file: string, bytes: number): string {
  if (!existsSync(file)) return '';
  const size = statSync(file).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Turns the raw stream-json log into readable lines. */
export function readableLog(raw: string): string {
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) {
      if (line.trim()) out.push(line);
      continue;
    }
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'assistant') {
        for (const p of ev.message?.content ?? []) {
          if (p.type === 'text' && p.text?.trim()) out.push(`💬 ${p.text.trim()}`);
          if (p.type === 'tool_use') {
            const i = p.input ?? {};
            out.push(`🔧 ${p.name} ${String(i.file_path ?? i.command ?? i.skill ?? i.pattern ?? i.description ?? '').split('\n')[0].slice(0, 200)}`);
          }
        }
      } else if (ev.type === 'result') {
        out.push(`✅ result: ${ev.is_error ? 'ERROR ' + ev.result : ev.subtype} (cost $${ev.total_cost_usd ?? 0})`);
      } else if (ev.type === 'system' && ev.subtype === 'init') {
        out.push(`▶ session ${ev.session_id} (model ${ev.model ?? '?'})`);
      }
    } catch {
      out.push(line.slice(0, 300));
    }
  }
  return out.join('\n');
}

export function snapshot(orch: Orchestrator) {
  const s = orch.store.state;
  const tickets = Object.values(s.tickets)
    .map((t: Ticket) => ({ ...t, history: t.history.slice(-30), running: orch.isRunning(t.key), contextStale: !!(t.contextUpdated && t.updated && t.contextUpdated !== t.updated) }))
    .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || (a.order ?? 1e9) - (b.order ?? 1e9) || a.key.localeCompare(b.key));
  const questions = Object.values(s.questions)
    // Open questions, plus real answers from the last 7 days; acknowledged/dismissed/superseded ones are hidden.
    .filter((q) => !q.answeredAt || (!q.closed && q.answer !== '(acknowledged)' && Date.now() - Date.parse(q.answeredAt) < 7 * 86400_000))
    .sort((a, b) => Number(!!a.answeredAt) - Number(!!b.answeredAt) || Number(b.blocking) - Number(a.blocking) || a.createdAt.localeCompare(b.createdAt));
  return {
    runtime: s.runtime,
    config: {
      jiraBaseUrl: orch.cfg.jira.baseUrl,
      boardId: orch.cfg.jira.boardId,
      repositories: orch.cfg.repositories.map((r) => r.name),
      maxParallel: orch.cfg.workflow.maxParallel,
      autonomy: orch.cfg.workflow.autonomy,
      mode: orch.cfg.workflow.mode,
      resetStages: (['context', 'explore', 'plan', 'implement', 'verify'] as const).filter((s) => orch.resetsBranch(s)),
      pollIntervalMinutes: orch.cfg.jira.pollIntervalMinutes,
      actions: { createTickets: orch.cfg.actions.createTickets.enabled, pullRequests: orch.cfg.actions.pullRequests.enabled },
    },
    tickets,
    questions,
    events: s.events.slice(-150).reverse(),
    totals: { costUsd: Math.round(tickets.reduce((a, t) => a + t.costUsd, 0) * 100) / 100 },
  };
}

export function createAppServer(orch: Orchestrator): Server {
  const { host, port } = orch.cfg.server;
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const ticketDir = (key: string) => join(orch.cfg.dataDir, 'tickets', key.replace(/[^\w-]/g, ''));

  return createServer(async (req, res) => {
    try {
      // DNS-rebinding guard: only answer requests addressed to localhost.
      if (!allowedHosts.has(req.headers.host ?? '')) throw new HttpError(403, 'forbidden host');
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

      if (req.method === 'GET') {
        if (url.pathname === '/') return send(res, 200, readFileSync(UI_FILE, 'utf8'), 'text/html');
        if (url.pathname === '/api/state') return send(res, 200, snapshot(orch));
        if (url.pathname === '/api/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          res.write('retry: 2000\n\n');
          let timer: NodeJS.Timeout | null = null;
          const onChange = () => {
            if (timer) return;
            timer = setTimeout(() => {
              timer = null;
              res.write(`event: change\ndata: ${Date.now()}\n\n`);
            }, 300);
          };
          const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
          orch.store.on('change', onChange);
          req.on('close', () => {
            orch.store.off('change', onChange);
            clearInterval(ping);
            if (timer) clearTimeout(timer);
          });
          return;
        }
        if (parts[0] === 'api' && parts[1] === 'tickets' && parts[2] && parts[3] === 'log') {
          const stage = String(url.searchParams.get('stage') ?? orch.store.ticket(parts[2])?.stage ?? 'plan').replace(/\W/g, '');
          return send(res, 200, readableLog(tail(join(ticketDir(parts[2]), 'logs', `${stage}.log`), 256_000)) || '(no log yet)', 'text/plain');
        }
        if (parts[0] === 'api' && parts[1] === 'questions' && parts[2] && parts[3] === 'ticket-draft') return send(res, 200, orch.ticketDraft(parts[2]));
        if (parts[0] === 'api' && parts[1] === 'tickets' && parts[2] && parts[3] === 'pull-request-draft') return send(res, 200, await orch.pullRequestDraft(parts[2]));
        if (parts[0] === 'api' && parts[1] === 'tickets' && parts[2] && parts[3] === 'context') {
          const f = join(ticketDir(parts[2]), 'context', 'ticket.md');
          return send(res, 200, existsSync(f) ? readFileSync(f, 'utf8') : '(context not collected yet)', 'text/plain');
        }
        throw new HttpError(404, 'not found');
      }

      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      // CSRF guard: browsers cannot send this header cross-origin without a CORS preflight, which we never approve.
      if (req.headers['x-auto-engineer'] !== '1') throw new HttpError(403, 'missing X-Auto-Engineer header');
      const body = await readJson(req);

      if (url.pathname === '/api/control') {
        const action = body.action;
        if (action === 'pause') orch.pause();
        else if (action === 'resume') orch.resume();
        else if (action === 'stop') orch.stop();
        else if (action === 'sync') void orch.sync();
        else throw new HttpError(400, `unknown action ${action}`);
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/api/tickets') {
        if (!body.key) throw new HttpError(400, 'key is required');
        const t = body.workOn
          ? await orch.workOn(String(body.key), { preempt: !!body.preempt, ignoreDependencies: !!body.ignoreDependencies })
          : await orch.addTicket(String(body.key));
        return send(res, 200, { ok: true, ticket: { key: t.key, stage: t.stage, status: t.status, statusReason: t.statusReason } });
      }
      if (parts[0] === 'api' && parts[1] === 'tickets' && parts[2] && parts[3]) {
        const key = parts[2];
        switch (parts[3]) {
          case 'work': {
            const t = await orch.workOn(key, { preempt: !!body.preempt, ignoreDependencies: !!body.ignoreDependencies });
            return send(res, 200, { ok: true, ticket: { key: t.key, stage: t.stage, status: t.status, statusReason: t.statusReason } });
          }
          case 'retry': orch.retry(key); break;
          case 'skip': orch.skip(key); break;
          case 'ignore-deps': orch.ignoreDependencies(key, body.ignore !== false); break;
          case 'note':
            if (!String(body.text ?? '').trim()) throw new HttpError(400, 'text is required');
            orch.addNote(key, String(body.text).trim());
            break;
          case 'dismiss-questions': {
            const dismissed = orch.dismissQuestions(key);
            return send(res, 200, { ok: true, dismissed });
          }
          case 'rerun': await orch.rerunFrom(key, String(body.stage) as Stage); break;
          case 'pull-request': {
            const url = await orch.openPullRequest(key, { title: String(body.title ?? ''), body: String(body.body ?? ''), target: String(body.target ?? ''), draft: body.draft !== false });
            return send(res, 200, { ok: true, url });
          }
          default: throw new HttpError(404, 'unknown ticket action');
        }
        return send(res, 200, { ok: true });
      }
      if (parts[0] === 'api' && parts[1] === 'questions' && parts[2] && parts[3] === 'ticket') {
        const link = ['blocks', 'blocked-by', 'relates', 'none'].includes(body.link) ? body.link : 'relates';
        const r = await orch.createTicketFromQuestion(parts[2], { summary: String(body.summary ?? ''), description: String(body.description ?? ''), link });
        return send(res, 200, { ok: true, ...r });
      }
      if (parts[0] === 'api' && parts[1] === 'questions' && parts[2] && parts[3] === 'answer') {
        if (body.acknowledge) orch.acknowledge(parts[2]);
        else orch.answer(parts[2], String(body.answer ?? ''));
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      if (!res.headersSent) send(res, status, { error: (e as Error).message });
    }
  }).listen(port, host);
}
