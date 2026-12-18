import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { JiraApi, JiraIssue } from './client.ts';
import { adfToMarkdown, htmlToText } from './adf.ts';

export interface CollectOptions {
  maxAttachmentMB: number;
  fetchLinkedIssues: boolean;
  fetchConfluencePages: boolean;
  fetchSiblings?: boolean;
  maxSiblings?: number;
}

export interface CollectResult {
  dir: string;
  ticketFile: string;
  files: string[];
  warnings: string[];
  updated: string;
  /** Keys of the parent, siblings, subtasks and linked issues (used to find related commits). */
  relatedKeys: string[];
}

const STANDARD_FIELDS_SHOWN = new Set([
  'summary', 'description', 'comment', 'attachment', 'issuelinks', 'subtasks', 'parent', 'status', 'priority',
  'labels', 'components', 'issuetype', 'reporter', 'assignee', 'fixVersions', 'created', 'updated', 'project',
]);

export function safeName(s: string): string {
  return s.replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';
}

function fieldToText(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(fieldToText).filter(Boolean);
    return parts.length ? parts.join(', ') : null;
  }
  if (typeof v === 'object') {
    const o = v as Record<string, any>;
    if (o.type === 'doc') return adfToMarkdown(o).markdown || null;
    return o.value ?? o.name ?? o.displayName ?? o.key ?? null;
  }
  return null;
}

function confluencePageId(url: string, baseUrl: string): string | null {
  try {
    const u = new URL(url);
    if (u.host !== new URL(baseUrl).host) return null;
    return u.pathname.match(/\/wiki\/spaces\/[^/]+\/pages\/(\d+)/)?.[1] ?? u.searchParams.get('pageId');
  } catch {
    return null;
  }
}

function issueHeader(issue: JiraIssue, baseUrl: string): string[] {
  const f = issue.fields;
  const line = (k: string, v: unknown) => (fieldToText(v) ? `- **${k}:** ${fieldToText(v)}` : null);
  return [
    `# ${issue.key}: ${f.summary ?? ''}`,
    '',
    `- **URL:** ${baseUrl}/browse/${issue.key}`,
    line('Type', f.issuetype?.name),
    line('Status', f.status?.name),
    line('Priority', f.priority?.name),
    line('Reporter', f.reporter?.displayName),
    line('Assignee', f.assignee?.displayName),
    line('Labels', f.labels),
    line('Components', f.components),
    line('Fix versions', f.fixVersions),
    f.parent ? `- **Parent:** ${f.parent.key} ${f.parent.fields?.summary ?? ''}` : null,
    line('Created', f.created),
    line('Updated', f.updated),
  ].filter((x): x is string => x !== null);
}

/**
 * Collects everything about a ticket into `<ticketDir>/context` as Markdown and
 * raw attachments, so the agent can read it with plain file tools.
 */
export async function collectTicketContext(jira: JiraApi, key: string, ticketDir: string, opts: CollectOptions): Promise<CollectResult> {
  const dir = join(ticketDir, 'context');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'attachments'), { recursive: true });
  const warnings: string[] = [];
  const files: string[] = [];
  const urls = new Set<string>();

  const issue = await jira.issue(key);
  const f = issue.fields;
  const md: string[] = issueHeader(issue, jira.baseUrl);

  const desc = adfToMarkdown(f.description);
  desc.urls.forEach((u) => urls.add(u));
  md.push('', '## Description', '', desc.markdown || '_(empty)_');

  // Non-empty custom fields (acceptance criteria, story points, team, ...).
  const custom: string[] = [];
  for (const [id, value] of Object.entries(f)) {
    if (STANDARD_FIELDS_SHOWN.has(id) || !id.startsWith('customfield_')) continue;
    const text = fieldToText(value);
    if (!text || text.length > 20_000) continue;
    const name = issue.names?.[id] ?? id;
    if (/rank|development|\[chart\]|sprint/i.test(name) && text.length < 200 && !/accept/i.test(name)) continue;
    custom.push(text.includes('\n') ? `### ${name}\n\n${text}` : `- **${name}:** ${text}`);
  }
  if (custom.length) md.push('', '## Other fields', '', ...custom);

  // Comments (all pages).
  let comments: Awaited<ReturnType<JiraApi['comments']>> = [];
  try {
    comments = await jira.comments(key);
  } catch (e) {
    warnings.push(`comments: ${(e as Error).message}`);
  }
  md.push('', `## Comments (${comments.length})`);
  for (const c of comments) {
    const body = adfToMarkdown(c.body);
    body.urls.forEach((u) => urls.add(u));
    md.push('', `### ${c.author?.displayName ?? 'Unknown'} — ${c.created}`, '', body.markdown);
  }

  // Attachments.
  const attachments: any[] = f.attachment ?? [];
  if (attachments.length) md.push('', '## Attachments');
  const maxBytes = opts.maxAttachmentMB * 1024 * 1024;
  for (const a of attachments) {
    const local = join('attachments', `${a.id}-${safeName(a.filename)}`);
    try {
      const buf = a.size > maxBytes ? null : await jira.download(a.content, maxBytes);
      if (buf) {
        writeFileSync(join(dir, local), buf);
        files.push(local);
        md.push(`- ${a.filename} (${a.mimeType}, ${a.size} bytes) → \`context/${local}\``);
      } else {
        md.push(`- ${a.filename} (${a.mimeType}, ${a.size} bytes) — not downloaded, larger than ${opts.maxAttachmentMB} MB`);
      }
    } catch (e) {
      warnings.push(`attachment ${a.filename}: ${(e as Error).message}`);
      md.push(`- ${a.filename} — download failed`);
    }
  }

  // Issue links, parent, subtasks.
  const related = new Map<string, string>();
  const links: any[] = f.issuelinks ?? [];
  if (links.length) md.push('', '## Linked issues');
  for (const l of links) {
    const other = l.inwardIssue ?? l.outwardIssue;
    const phrase = l.inwardIssue ? l.type?.inward : l.type?.outward;
    if (!other) continue;
    related.set(other.key, phrase);
    md.push(`- ${phrase ?? l.type?.name}: **${other.key}** ${other.fields?.summary ?? ''} _(status: ${other.fields?.status?.name ?? '?'})_ → \`context/linked/${other.key}.md\``);
  }
  if (f.parent) related.set(f.parent.key, 'parent');
  const subtasks: any[] = f.subtasks ?? [];
  if (subtasks.length) {
    md.push('', '## Subtasks');
    for (const s of subtasks) md.push(`- ${s.key} ${s.fields?.summary ?? ''} _(status: ${s.fields?.status?.name ?? '?'})_`);
  }

  // Siblings: the parent's other children (same epic or same story).
  const siblingKeys: string[] = [];
  if (f.parent && opts.fetchSiblings !== false) {
    try {
      const max = opts.maxSiblings ?? 30;
      const siblings = (await jira.searchIssues(`parent = "${f.parent.key}" ORDER BY Rank ASC`, ['summary', 'status', 'issuetype', 'assignee', 'description', 'updated'], max + 1))
        .filter((s) => s.key !== key).slice(0, max);
      md.push('', `## Parent and siblings`, '', `- Parent: **${f.parent.key}** ${f.parent.fields?.summary ?? ''}${opts.fetchLinkedIssues ? ` → \`context/linked/${safeName(f.parent.key)}.md\`` : ''}`);
      if (siblings.length) {
        mkdirSync(join(dir, 'siblings'), { recursive: true });
        md.push(`- Other tickets under ${f.parent.key} (${siblings.length}):`);
      }
      for (const sib of siblings) {
        siblingKeys.push(sib.key);
        const sf = sib.fields;
        const file = join('siblings', `${safeName(sib.key)}.md`);
        const sd = adfToMarkdown(sf.description);
        writeFileSync(join(dir, file), [...issueHeader(sib, jira.baseUrl), `- **Relation to ${key}:** sibling (both under ${f.parent.key})`, '', '## Description', '', sd.markdown || '_(empty)_'].join('\n') + '\n');
        files.push(file);
        md.push(`  - **${sib.key}** ${sf.summary ?? ''} _(status: ${sf.status?.name ?? '?'})_ → \`context/${file}\``);
      }
    } catch (e) {
      warnings.push(`sibling tickets: ${(e as Error).message}`);
    }
  }

  // Remote links (Confluence, GitHub, Figma, ...).
  try {
    const remote = await jira.remoteLinks(key);
    if (remote.length) md.push('', '## Remote links');
    for (const r of remote) {
      if (r.object?.url) urls.add(r.object.url);
      md.push(`- ${r.relationship ? r.relationship + ': ' : ''}[${r.object?.title ?? r.object?.url}](${r.object?.url})`);
    }
  } catch (e) {
    warnings.push(`remote links: ${(e as Error).message}`);
  }

  if (opts.fetchLinkedIssues && related.size) {
    mkdirSync(join(dir, 'linked'), { recursive: true });
    for (const [relKey, phrase] of related) {
      try {
        const li = await jira.issue(relKey);
        const lc = await jira.comments(relKey).catch(() => []);
        const ld = adfToMarkdown(li.fields.description);
        const lines = [
          ...issueHeader(li, jira.baseUrl),
          `- **Relation to ${key}:** ${key} ${phrase} ${relKey}`,
          '', '## Description', '', ld.markdown || '_(empty)_',
        ];
        if (lc.length) {
          lines.push('', `## Latest comments (${Math.min(10, lc.length)} of ${lc.length})`);
          for (const c of lc.slice(-10)) lines.push('', `### ${c.author?.displayName ?? 'Unknown'} — ${c.created}`, '', adfToMarkdown(c.body).markdown);
        }
        const file = join('linked', `${safeName(relKey)}.md`);
        writeFileSync(join(dir, file), lines.join('\n') + '\n');
        files.push(file);
      } catch (e) {
        warnings.push(`linked issue ${relKey}: ${(e as Error).message}`);
      }
    }
  }

  // Confluence pages on the same Atlassian site.
  if (opts.fetchConfluencePages) {
    const ids = new Set([...urls].map((u) => confluencePageId(u, jira.baseUrl)).filter((x): x is string => !!x));
    if (ids.size) mkdirSync(join(dir, 'confluence'), { recursive: true });
    for (const id of ids) {
      try {
        const page = await jira.confluencePage(id);
        if (!page) {
          warnings.push(`confluence page ${id}: not accessible`);
          continue;
        }
        const file = join('confluence', `${id}.md`);
        writeFileSync(join(dir, file), `# ${page.title}\n\n${htmlToText(page.body)}\n`);
        files.push(file);
      } catch (e) {
        warnings.push(`confluence page ${id}: ${(e as Error).message}`);
      }
    }
  }

  const external = [...urls].filter((u) => !confluencePageId(u, jira.baseUrl));
  if (external.length) {
    md.push('', '## Other referenced URLs (not fetched)', '', ...external.map((u) => `- ${u}`));
  }
  if (files.length) md.push('', '## Local context files', '', ...files.map((x) => `- context/${x}`));
  if (warnings.length) md.push('', '## Collection warnings', '', ...warnings.map((w) => `- ${w}`));

  const ticketFile = join(dir, 'ticket.md');
  writeFileSync(ticketFile, md.join('\n') + '\n');
  const relatedKeys = [...new Set([...related.keys(), ...siblingKeys, ...subtasks.map((x) => x.key as string)])].filter((k) => k !== key);
  return { dir, ticketFile, files, warnings, updated: f.updated ?? '', relatedKeys };
}
