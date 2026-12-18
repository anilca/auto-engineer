// Recent code changes around a ticket, read from the local git checkouts of every configured repository.
// Read-only: no fetch, no checkout. Remote-tracking branches are as fresh as your last `git fetch`.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RepositoryConfig } from './config.ts';
import { git } from './workspace.ts';

export interface HistoryOptions {
  days: number;
  maxCommits: number;
}

export interface HistoryResult {
  file: string;
  /** Commits that mention the ticket or a related ticket, over all repositories. */
  relatedCommits: number;
  warnings: string[];
}

interface Commit {
  hash: string;
  date: string;
  subject: string;
  files: string[];
}

const SEP = '\u001e';

function keyPattern(k: string): string {
  return `(^|[^A-Za-z0-9])${k.replace(/[^\w-]/g, '')}([^0-9]|$)`;
}

function parseLog(out: string): Commit[] {
  return out.split(SEP).map((chunk) => chunk.trim()).filter(Boolean).map((chunk) => {
    const [head, ...rest] = chunk.split('\n');
    const [hash, date, ...subject] = head.split(' ');
    return { hash, date, subject: subject.join(' '), files: rest.map((x) => x.trim()).filter(Boolean) };
  });
}

async function baseRef(repo: RepositoryConfig): Promise<string | null> {
  for (const ref of [`origin/${repo.baseBranch}`, repo.baseBranch]) {
    try {
      await git(repo.path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      return ref;
    } catch {}
  }
  return null;
}

/**
 * Writes `<contextDir>/changes.md`: for each repository, branches and commits that mention the
 * ticket or a related ticket (parent, siblings, subtasks, linked issues), and the recent commits on
 * its base branch. Author names are left out on purpose; the agent only needs what changed.
 */
export async function collectCodeChanges(
  repos: RepositoryConfig[],
  ticketKey: string,
  relatedKeys: string[],
  contextDir: string,
  opts: HistoryOptions,
): Promise<HistoryResult> {
  const file = join(contextDir, 'changes.md');
  const warnings: string[] = [];
  const keys = [ticketKey, ...relatedKeys];
  const keyRe = new RegExp(keys.map(keyPattern).join('|'), 'i');
  const since = `--since=${opts.days}.days.ago`;
  const md: string[] = [
    `# Code changes around ${ticketKey}`,
    '',
    `Read from the local checkouts (last ${opts.days} days; no fetch, so remote branches are as fresh as your last \`git fetch\`).`,
    `Tickets searched for: ${keys.join(', ')}`,
  ];
  let relatedCommits = 0;

  for (const repo of repos) {
    if (!existsSync(repo.path)) continue;
    md.push('', `## ${repo.name} (${repo.path})`);
    try {
      const refs = (await git(repo.path, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])).split('\n').filter((r) => r && keyRe.test(r));
      if (refs.length) md.push('', '### Branches for these tickets', '', ...refs.slice(0, opts.maxCommits).map((r) => `- ${r}`));

      const grep = keys.flatMap((k) => ['--grep', keyPattern(k)]);
      const related = parseLog(await git(repo.path, [
        'log', '--all', '-E', '-i', since, `--max-count=${opts.maxCommits}`, '--date=short', `--format=${SEP}%h %ad %s`, '--name-only', ...grep,
      ]));
      relatedCommits += related.length;
      md.push('', `### Commits mentioning these tickets (${related.length})`);
      if (!related.length) md.push('', '_none_');
      for (const c of related) {
        md.push('', `- \`${c.hash}\` ${c.date} ${c.subject}`);
        const shown = c.files.slice(0, 15);
        md.push(...shown.map((x) => `  - ${x}`));
        if (c.files.length > shown.length) md.push(`  - … ${c.files.length - shown.length} more file(s)`);
      }

      const ref = await baseRef(repo);
      if (!ref) {
        warnings.push(`changes: ${repo.name} has no branch ${repo.baseBranch}`);
        continue;
      }
      const recent = parseLog(await git(repo.path, ['log', ref, '--no-merges', since, `--max-count=${opts.maxCommits}`, '--date=short', `--format=${SEP}%h %ad %s`]));
      md.push('', `### Recent commits on ${ref} (${recent.length})`, '');
      if (!recent.length) md.push('_none_');
      md.push(...recent.map((c) => `- \`${c.hash}\` ${c.date} ${c.subject}`));
    } catch (e) {
      warnings.push(`changes: ${repo.name}: ${(e as Error).message.split('\n')[0]}`);
      md.push('', '_could not read the git history_');
    }
  }
  md.push('', 'In the working repository, inspect a commit with `git show <hash>`; in related repositories, read the listed files directly.');
  writeFileSync(file, md.join('\n') + '\n');
  return { file, relatedCommits, warnings };
}
