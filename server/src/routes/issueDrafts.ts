import type { FastifyInstance, FastifyReply } from 'fastify';
import { ghExec } from '../lib/ghExec.js';
import { BadParamsError, parsePullParams } from '../lib/parseRouteParams.js';
import { deleteDraft, getDraft, saveDraft, withIssueLock } from '../lib/issueDrafts.js';
import type { PrRef } from '../lib/trackerMarkdown.js';
import { sendGhError } from './trackers.js';

type Params = { owner: string; repo: string; number: string };

function parse(params: Params, reply: FastifyReply): PrRef | null {
  try {
    return parsePullParams(params);
  } catch (e) {
    if (!(e instanceof BadParamsError)) throw e;
    reply.code(400).send({ code: 'BAD_PARAMS', message: e.message });
    return null;
  }
}

export async function fetchGithubBody(ref: PrRef): Promise<{ body: string; updatedAt: string | null }> {
  const raw = JSON.parse(await ghExec(['api', `repos/${ref.owner}/${ref.repo}/issues/${ref.number}`])) as {
    body?: string | null;
    updated_at?: string;
  };
  return { body: raw.body ?? '', updatedAt: raw.updated_at ?? null };
}

export async function registerIssueDraftsRoutes(app: FastifyInstance) {
  app.get<{ Params: Params }>('/api/issues/:owner/:repo/:number/draft', async (req, reply) => {
    const ref = parse(req.params, reply);
    if (!ref) return;
    return { draft: getDraft(ref) };
  });

  // `baseSavedAt` is the savedAt the editor loaded (null for a new draft); a mismatch means
  // something else (e.g. a work job's write-back) changed the draft, so the save is refused.
  app.put<{ Params: Params; Body: { body?: unknown; baseSavedAt?: unknown } }>(
    '/api/issues/:owner/:repo/:number/draft',
    async (req, reply) => {
      const ref = parse(req.params, reply);
      if (!ref) return;
      const body = req.body?.body;
      const baseSavedAt = req.body?.baseSavedAt ?? null;
      if (typeof body !== 'string' || (baseSavedAt !== null && typeof baseSavedAt !== 'string')) {
        reply.code(400).send({ code: 'BAD_PARAMS', message: 'body must be a string and baseSavedAt a string or null' });
        return;
      }
      return withIssueLock(ref, async () => {
        const existing = getDraft(ref);
        if ((existing?.savedAt ?? null) !== baseSavedAt) {
          reply.code(409).send({ code: 'DRAFT_CHANGED', message: 'The local draft changed since you opened it.', draft: existing });
          return;
        }
        if (existing) return { draft: saveDraft(ref, body) };
        try {
          return { draft: saveDraft(ref, body, await fetchGithubBody(ref)) };
        } catch (e) {
          if (sendGhError(e, reply)) return;
          throw e;
        }
      });
    },
  );

  app.delete<{ Params: Params }>('/api/issues/:owner/:repo/:number/draft', async (req, reply) => {
    const ref = parse(req.params, reply);
    if (!ref) return;
    await withIssueLock(ref, async () => deleteDraft(ref));
    return { ok: true };
  });

  app.post<{ Params: Params; Body: { force?: unknown } }>(
    '/api/issues/:owner/:repo/:number/draft/push',
    async (req, reply) => {
      const ref = parse(req.params, reply);
      if (!ref) return;
      return withIssueLock(ref, async () => {
        const draft = getDraft(ref);
        if (!draft) {
          reply.code(404).send({ code: 'NO_DRAFT', message: 'There is no local draft for this issue' });
          return;
        }
        try {
          const current = await fetchGithubBody(ref);
          if (req.body?.force !== true && current.body !== draft.baseBody) {
            reply.code(409).send({
              code: 'GITHUB_CHANGED',
              message: 'The issue changed on GitHub since this draft started. Pushing would overwrite those changes.',
              githubBody: current.body,
            });
            return;
          }
          await ghExec(['api', '-X', 'PATCH', `repos/${ref.owner}/${ref.repo}/issues/${ref.number}`, '-F', 'body=@-'], {
            input: draft.body,
          });
        } catch (e) {
          if (sendGhError(e, reply)) return;
          throw e;
        }
        deleteDraft(ref);
        return { ok: true };
      });
    },
  );
}
