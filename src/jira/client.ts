import type { JiraIssueLink } from '../deps.ts';

export interface JiraIssue {
  id?: string;
  key: string;
  fields: Record<string, any> & {
    summary?: string;
    status?: { name?: string; statusCategory?: { key?: string; name?: string } };
    priority?: { name?: string };
    issuelinks?: JiraIssueLink[];
    created?: string;
    updated?: string;
  };
  names?: Record<string, string>;
}

export interface JiraComment {
  id: string;
  author?: { displayName?: string };
  created: string;
  updated?: string;
  body: unknown;
}

export interface JiraRemoteLink {
  object?: { url?: string; title?: string; summary?: string };
  relationship?: string;
  application?: { name?: string; type?: string };
}

export interface NewIssue {
  projectKey: string;
  issueType: string;
  summary: string;
  description: string;
  parentKey?: string;
  assigneeAccountId?: string;
}

/**
 * The subset of Jira operations auto-engineer needs. Everything is read-only except createIssue and
 * linkIssues, which only run when actions.createTickets is enabled and you confirm in the dashboard.
 * Injectable for tests/demo.
 */
export interface JiraApi {
  readonly baseUrl: string;
  boardIssues(boardId: number, jql: string, fields: string[]): Promise<JiraIssue[]>;
  issue(key: string): Promise<JiraIssue>;
  comments(key: string): Promise<JiraComment[]>;
  remoteLinks(key: string): Promise<JiraRemoteLink[]>;
  /** JQL search, at most `max` issues. */
  searchIssues(jql: string, fields: string[], max: number): Promise<JiraIssue[]>;
  download(url: string, maxBytes: number): Promise<Buffer | null>;
  confluencePage(id: string): Promise<{ title: string; body: string } | null>;
  myAccountId(): Promise<string>;
  createIssue(issue: NewIssue): Promise<{ key: string }>;
  /** "inwardKey <outward phrase> outwardKey", e.g. type Blocks: inwardKey blocks outwardKey. */
  linkIssues(type: string, inwardKey: string, outwardKey: string): Promise<void>;
}

export class JiraError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class JiraClient implements JiraApi {
  readonly baseUrl: string;
  private readonly auth: string;

  constructor(baseUrl: string, email: string, apiToken: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.auth = 'Basic ' + Buffer.from(`${email}:${apiToken}`).toString('base64');
  }

  private async request(path: string, init: { accept?: string } = {}, attempt = 0): Promise<Response> {
    const url = path.startsWith('http') ? path : this.baseUrl + path;
    const res = await fetch(url, {
      headers: { Authorization: this.auth, Accept: init.accept ?? 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 429 && attempt < 4) {
      const wait = Number(res.headers.get('retry-after')) || 2 ** attempt * 2;
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.request(path, init, attempt + 1);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text.slice(0, 500);
      try {
        const j = JSON.parse(text);
        msg = [...(j.errorMessages ?? []), ...Object.values(j.errors ?? {})].join('; ') || msg;
      } catch {}
      const hint = res.status === 401 ? ' (check JIRA_EMAIL / JIRA_API_TOKEN)' : '';
      throw new JiraError(res.status, `Jira ${res.status} for ${path.split('?')[0]}: ${msg}${hint}`);
    }
    return res;
  }

  private async json<T>(path: string): Promise<T> {
    return (await this.request(path)).json() as Promise<T>;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      method: 'POST',
      headers: { Authorization: this.auth, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 500);
      try {
        const j = JSON.parse(text);
        msg = [...(j.errorMessages ?? []), ...Object.entries(j.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join('; ') || msg;
      } catch {}
      throw new JiraError(res.status, `Jira ${res.status} for POST ${path}: ${msg}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async myAccountId(): Promise<string> {
    return (await this.json<{ accountId: string }>('/rest/api/3/myself')).accountId;
  }

  async createIssue(i: NewIssue): Promise<{ key: string }> {
    // API v2 takes the description as plain text (v3 would need Atlassian Document Format).
    const fields: Record<string, unknown> = {
      project: { key: i.projectKey },
      issuetype: { name: i.issueType },
      summary: i.summary,
      description: i.description,
    };
    if (i.parentKey) fields.parent = { key: i.parentKey };
    if (i.assigneeAccountId) fields.assignee = { accountId: i.assigneeAccountId };
    const r = await this.post<{ key: string }>('/rest/api/2/issue', { fields });
    return { key: r.key };
  }

  async linkIssues(type: string, inwardKey: string, outwardKey: string): Promise<void> {
    await this.post('/rest/api/2/issueLink', { type: { name: type }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } });
  }

  async boardIssues(boardId: number, jql: string, fields: string[]): Promise<JiraIssue[]> {
    const q = /order\s+by/i.test(jql) ? jql : `${jql} ORDER BY Rank ASC`;
    const out: JiraIssue[] = [];
    for (let startAt = 0; ; ) {
      const params = new URLSearchParams({ jql: q, startAt: String(startAt), maxResults: '100', fields: fields.join(',') });
      const page = await this.json<{ issues: JiraIssue[]; total: number; maxResults: number }>(
        `/rest/agile/1.0/board/${boardId}/issue?${params}`,
      );
      out.push(...page.issues);
      startAt += page.issues.length;
      if (!page.issues.length || startAt >= page.total) break;
    }
    return out;
  }

  issue(key: string): Promise<JiraIssue> {
    return this.json(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=*all&expand=names`);
  }

  async comments(key: string): Promise<JiraComment[]> {
    const out: JiraComment[] = [];
    for (let startAt = 0; ; ) {
      const page = await this.json<{ comments: JiraComment[]; total: number }>(
        `/rest/api/3/issue/${encodeURIComponent(key)}/comment?startAt=${startAt}&maxResults=100&orderBy=created`,
      );
      out.push(...page.comments);
      startAt += page.comments.length;
      if (!page.comments.length || startAt >= page.total) break;
    }
    return out;
  }

  remoteLinks(key: string): Promise<JiraRemoteLink[]> {
    return this.json(`/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`);
  }

  async searchIssues(jql: string, fields: string[], max: number): Promise<JiraIssue[]> {
    const out: JiraIssue[] = [];
    let token: string | undefined;
    while (out.length < max) {
      const params = new URLSearchParams({ jql, fields: fields.join(','), maxResults: String(Math.min(100, max - out.length)) });
      if (token) params.set('nextPageToken', token);
      const page = await this.json<{ issues: JiraIssue[]; nextPageToken?: string }>(`/rest/api/3/search/jql?${params}`);
      out.push(...page.issues);
      token = page.nextPageToken;
      if (!token || !page.issues.length) break;
    }
    return out.slice(0, max);
  }

  async download(url: string, maxBytes: number): Promise<Buffer | null> {
    const res = await this.request(url, { accept: '*/*' });
    const len = Number(res.headers.get('content-length'));
    if (len && len > maxBytes) {
      await res.body?.cancel();
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > maxBytes ? null : buf;
  }

  async confluencePage(id: string): Promise<{ title: string; body: string } | null> {
    try {
      const page = await this.json<{ title: string; body?: { storage?: { value?: string } } }>(
        `/wiki/api/v2/pages/${encodeURIComponent(id)}?body-format=storage`,
      );
      return { title: page.title, body: page.body?.storage?.value ?? '' };
    } catch (e) {
      if (e instanceof JiraError && (e.status === 404 || e.status === 403)) return null;
      throw e;
    }
  }
}
