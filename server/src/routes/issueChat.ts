import type { FastifyInstance } from 'fastify';
import { ghExec } from '../lib/ghExec.js';
import { chatQueue } from '../lib/chatQueue.js';
import { parsePullParams } from '../lib/parseRouteParams.js';
import { EDIT_TURN_TIMEOUT_MS, dataBlock, fence, handleChatStream, renderTranscript, trustRule, type ChatBody } from './chat.js';
import { resolveRepoCwd } from './pulls.js';

type IssueParams = { owner: string; repo: string; number: number };

// Issue text plus the direct sub-issues (flat outline); the full tree builder in
// trackers.ts is not exported.
const ISSUE_CHAT_QUERY = /* GraphQL */ `
  query IssueChat($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        number
        title
        body
        updatedAt
        author { login }
        subIssues(first: 50) { nodes { number title subIssuesSummary { total completed } } }
      }
    }
  }
`;

interface IssueForChat {
  title: string;
  authorLogin: string | null;
  body: string;
  updatedAt: string;
  subIssues: Array<{ number: number; title: string; completed: number; total: number }>;
}

async function fetchIssueForChat({ owner, repo, number }: IssueParams): Promise<IssueForChat> {
  const out = await ghExec([
    'api', 'graphql',
    '-f', `query=${ISSUE_CHAT_QUERY}`,
    '-F', `owner=${owner}`,
    '-F', `repo=${repo}`,
    '-F', `number=${number}`,
  ]);
  const parsed = JSON.parse(out) as {
    data?: { repository?: { issue?: {
      title: string;
      body?: string;
      updatedAt: string;
      author?: { login?: string } | null;
      subIssues?: { nodes?: Array<{ number: number; title: string; subIssuesSummary?: { total: number; completed: number } | null }> } | null;
    } | null } };
  };
  const issue = parsed.data?.repository?.issue;
  if (!issue) throw new Error(`Issue ${owner}/${repo}#${number} not found`);
  return {
    title: issue.title,
    authorLogin: issue.author?.login ?? null,
    body: issue.body ?? '',
    updatedAt: issue.updatedAt,
    subIssues: (issue.subIssues?.nodes ?? []).map((n) => ({
      number: n.number,
      title: n.title,
      completed: n.subIssuesSummary?.completed ?? 0,
      total: n.subIssuesSummary?.total ?? 0,
    })),
  };
}

/** Server-authored only: the issue title, author and body are third-party text,
 * so they go in the <issue> data block, not here. */
function issueSystemPrompt({ owner, repo, number }: IssueParams): string {
  const framing = `You are helping the user drive a multi-PR project tracked in GitHub issue ${owner}/${repo}#${number}. Investigate alongside them: read the code in the checkout, use \`gh\` for the issues and PRs involved, and help them decide what to do next.`;
  const limits = [
    'You run headless: nobody can answer a permission prompt, so a blocked tool call just fails.',
    'You have Read, Grep, Glob and Bash only; Edit and Write are not available, and writes outside this checkout are refused.',
    'To get a PR for a tracker row, do not create worktrees or branches yourself. Tell the user to press ▶ on that row in the tracker table: that starts a work job that makes its own worktree, opens a draft PR and writes it back into the tracker. You can still investigate and explain the proposed fix in chat.',
  ].join(' ');
  return [framing, '', limits, '', trustRule(['<issue>', '<attachment>', '<conversation_so_far>'])].join('\n');
}

function newSessionPrompt(issue: IssueForChat, turn: string, transcript: ChatBody['transcript']): string {
  const body = issue.body.trim();
  const outline = issue.subIssues.map((s) => `- #${s.number} ${s.title} (${s.completed}/${s.total})`);
  const content = [
    `Title: ${issue.title}`,
    `Author: @${issue.authorLogin ?? 'unknown'}`,
    ...(body ? [fence(body)] : []),
    ...(outline.length ? ['Sub-issues:', ...outline] : []),
  ].join('\n');
  const conversation = renderTranscript(transcript);
  return [
    dataBlock('issue', content),
    ...(conversation ? [dataBlock('conversation_so_far', conversation)] : []),
    turn,
  ].join('\n\n');
}

/** Distinct from the PR queue key `owner/repo#N`, so both chats can run concurrently. */
const issueChatKey = ({ owner, repo, number }: IssueParams) => `issue:${owner}/${repo}#${number}`;

export async function registerIssueChatRoutes(app: FastifyInstance) {
  app.post<{ Params: { owner: string; repo: string; number: string }; Body: ChatBody }>(
    '/api/issues/:owner/:repo/:number/chat',
    async (req, reply) => {
      const params = parsePullParams(req.params);
      let issue: IssueForChat | undefined;

      handleChatStream(req, reply, {
        key: issueChatKey(params),
        model: 'claude-opus-5-5',
        cwd: resolveRepoCwd(req.body?.repoPath),
        systemPrompt: issueSystemPrompt(params),
        headSha: async () => {
          issue = await fetchIssueForChat(params);
          return issue.updatedAt;
        },
        // Tracker turns often run multi-step git work (split branches, commit
        // through repo hooks), so they get the edit-turn budget, not 5 min.
        prepare: async () => ({ timeoutMs: EDIT_TURN_TIMEOUT_MS }),
        newPrompt: async (turn, transcript) => newSessionPrompt(issue!, turn, transcript),
        resumePrompt: (turn) => turn,
      });
    },
  );

  app.delete<{ Params: { owner: string; repo: string; number: string } }>(
    '/api/issues/:owner/:repo/:number/chat',
    async (req) => ({ aborted: chatQueue.abort(issueChatKey(parsePullParams(req.params))) }),
  );
}
