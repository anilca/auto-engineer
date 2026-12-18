// Atlassian Document Format → Markdown. Unknown nodes degrade to their text content.

interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, any>;
  marks?: { type: string; attrs?: Record<string, any> }[];
  content?: AdfNode[];
}

export interface AdfResult {
  markdown: string;
  urls: string[];
  /** Media node ids/filenames referenced inline (attachments). */
  media: string[];
}

export function adfToMarkdown(doc: unknown): AdfResult {
  const urls = new Set<string>();
  const media: string[] = [];
  if (typeof doc === 'string') return { markdown: doc, urls: extractUrls(doc), media };
  if (!doc || typeof doc !== 'object') return { markdown: '', urls: [], media };

  const inline = (nodes: AdfNode[] | undefined): string => (nodes ?? []).map(renderInline).join('');

  function renderInline(n: AdfNode): string {
    switch (n.type) {
      case 'text': {
        let s = n.text ?? '';
        for (const m of n.marks ?? []) {
          if (m.type === 'strong') s = `**${s}**`;
          else if (m.type === 'em') s = `_${s}_`;
          else if (m.type === 'strike') s = `~~${s}~~`;
          else if (m.type === 'code') s = '`' + s + '`';
          else if (m.type === 'link' && m.attrs?.href) {
            urls.add(m.attrs.href);
            s = `[${s}](${m.attrs.href})`;
          }
        }
        return s;
      }
      case 'hardBreak':
        return '\n';
      case 'mention':
        return n.attrs?.text ?? '@someone';
      case 'emoji':
        return n.attrs?.text ?? n.attrs?.shortName ?? '';
      case 'status':
        return `[${n.attrs?.text ?? ''}]`;
      case 'date':
        return n.attrs?.timestamp ? new Date(Number(n.attrs.timestamp)).toISOString().slice(0, 10) : '';
      case 'inlineCard':
      case 'blockCard':
      case 'embedCard':
        if (n.attrs?.url) {
          urls.add(n.attrs.url);
          return `<${n.attrs.url}>`;
        }
        return '';
      case 'media':
      case 'mediaInline': {
        const name = n.attrs?.alt ?? n.attrs?.id ?? 'attachment';
        media.push(name);
        return `[attachment: ${name}]`;
      }
      default:
        return n.text ?? inline(n.content);
    }
  }

  function block(n: AdfNode, indent = ''): string {
    switch (n.type) {
      case 'doc':
        return blocks(n.content, indent);
      case 'paragraph':
        return indent + inline(n.content).replace(/\n/g, '\n' + indent);
      case 'heading':
        return `${'#'.repeat(Math.min(6, Number(n.attrs?.level ?? 2)))} ${inline(n.content)}`;
      case 'bulletList':
      case 'orderedList':
      case 'taskList':
      case 'decisionList':
        return (n.content ?? [])
          .map((item, i) => {
            const marker =
              n.type === 'orderedList' ? `${i + 1}.` :
              n.type === 'taskList' ? (item.attrs?.state === 'DONE' ? '- [x]' : '- [ ]') :
              n.type === 'decisionList' ? '- Decision:' : '-';
            const body = item.content?.some((c) => c.type !== 'text' && !isInline(c))
              ? blocks(item.content, indent + '   ').trimStart()
              : inline(item.content);
            return `${indent}${marker} ${body}`;
          })
          .join('\n');
      case 'codeBlock':
        return `${indent}\`\`\`${n.attrs?.language ?? ''}\n${inline(n.content)}\n${indent}\`\`\``;
      case 'blockquote':
        return blocks(n.content).split('\n').map((l) => `${indent}> ${l}`).join('\n');
      case 'panel':
        return `${indent}> **${String(n.attrs?.panelType ?? 'note').toUpperCase()}:** ` + blocks(n.content).replace(/\n/g, `\n${indent}> `);
      case 'expand':
      case 'nestedExpand':
        return `${indent}**${n.attrs?.title ?? 'Details'}**\n${blocks(n.content, indent)}`;
      case 'rule':
        return `${indent}---`;
      case 'mediaSingle':
      case 'mediaGroup':
        return indent + (n.content ?? []).map(renderInline).join(' ');
      case 'table':
        return renderTable(n);
      default:
        return isInline(n) ? indent + renderInline(n) : blocks(n.content, indent);
    }
  }

  function blocks(nodes: AdfNode[] | undefined, indent = ''): string {
    return (nodes ?? []).map((c) => block(c, indent)).filter((s) => s.trim() !== '').join('\n\n');
  }

  function renderTable(n: AdfNode): string {
    const rows = (n.content ?? []).map((row) =>
      (row.content ?? []).map((cell) => blocks(cell.content).replace(/\n+/g, ' ').replace(/\|/g, '\\|')),
    );
    if (!rows.length) return '';
    const width = Math.max(...rows.map((r) => r.length));
    const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')];
    const lines = [`| ${pad(rows[0]).join(' | ')} |`, `|${' --- |'.repeat(width)}`];
    for (const r of rows.slice(1)) lines.push(`| ${pad(r).join(' | ')} |`);
    return lines.join('\n');
  }

  const markdown = block(doc as AdfNode).trim();
  for (const u of extractUrls(markdown)) urls.add(u);
  return { markdown, urls: [...urls], media };
}

function isInline(n: AdfNode): boolean {
  return ['text', 'hardBreak', 'mention', 'emoji', 'status', 'date', 'inlineCard', 'media', 'mediaInline'].includes(n.type);
}

export function extractUrls(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s<>()\[\]"'`]+/g)) out.add(m[0].replace(/[.,;:!?]+$/, ''));
  return [...out];
}

/** Very small HTML → text for Confluence storage format. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|table|ul|ol|pre|blockquote)>/gi, '\n')
    .replace(/<h([1-6])[^>]*>/gi, (_, l) => '\n' + '#'.repeat(Number(l)) + ' ')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<t[dh][^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
