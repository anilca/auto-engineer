// Pushing a ticket branch and opening a pull request (actions.pullRequests). Runs only when you
// click "Open pull request" in the dashboard and confirm the preview.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const quiet = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };

export type PrProvider = 'github' | 'azure-devops';

export interface PullRequestRequest {
  source: string;
  target: string;
  title: string;
  body: string;
  draft: boolean;
}

/** GitHub or Azure DevOps, from the origin URL; null when it cannot tell. */
export function detectProvider(remoteUrl: string): PrProvider | null {
  if (/github\.com[:/]/i.test(remoteUrl)) return 'github';
  if (/dev\.azure\.com|\.visualstudio\.com|ssh\.dev\.azure\.com/i.test(remoteUrl)) return 'azure-devops';
  return null;
}

export async function originUrl(repoPath: string): Promise<string> {
  const { stdout } = await exec('git', ['remote', 'get-url', 'origin'], { cwd: repoPath });
  return stdout.trim();
}

/** `git push -u origin <branch>`; never forced. */
export async function pushBranch(repoPath: string, branch: string): Promise<void> {
  await exec('git', ['push', '--set-upstream', 'origin', `${branch}:${branch}`], { cwd: repoPath, env: quiet, timeout: 180_000 });
}

/** Opens the pull request with the provider's CLI (gh or az) and returns its URL. */
export async function createPullRequest(provider: PrProvider, repoPath: string, r: PullRequestRequest): Promise<string> {
  if (provider === 'github') {
    const args = ['pr', 'create', '--head', r.source, '--base', r.target, '--title', r.title, '--body', r.body];
    if (r.draft) args.push('--draft');
    const { stdout } = await run('gh', args, repoPath, 'GitHub CLI (gh): install it and run `gh auth login`');
    const url = stdout.trim().split('\n').reverse().find((l) => /^https?:\/\//.test(l.trim()));
    if (!url) throw new Error(`gh did not return a pull request URL: ${stdout.trim().slice(0, 200)}`);
    return url.trim();
  }
  const { stdout } = await run('az', [
    'repos', 'pr', 'create', '--detect', 'true',
    '--source-branch', r.source, '--target-branch', r.target,
    '--title', r.title, '--description', r.body, '--draft', String(r.draft), '--output', 'json',
  ], repoPath, 'Azure CLI (az) with the azure-devops extension: `az extension add --name azure-devops`, then `az login`');
  const pr = JSON.parse(stdout);
  const web = pr.repository?.webUrl;
  if (!web || !pr.pullRequestId) throw new Error('az did not return a pull request id');
  return `${web}/pullrequest/${pr.pullRequestId}`;
}

async function run(cmd: string, args: string[], cwd: string, hint: string): Promise<{ stdout: string }> {
  try {
    return await exec(cmd, args, { cwd, env: quiet, timeout: 180_000, maxBuffer: 10 * 1024 * 1024 });
  } catch (e: any) {
    if (e?.code === 'ENOENT') throw new Error(`${cmd} not found. Needs the ${hint}.`);
    const msg = String(e?.stderr || e?.message || e).trim().split('\n').slice(-3).join(' ');
    throw new Error(`${cmd} failed: ${msg.slice(0, 400)}`);
  }
}
