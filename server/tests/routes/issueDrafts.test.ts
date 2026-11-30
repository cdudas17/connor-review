import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/lib/ghExec.js', () => {
  const ghExec = vi.fn();
  class GhCliError extends Error {
    override readonly name = 'GhCliError';
    constructor(public code: string, message: string, public stderr: string, public stdout?: string) {
      super(message);
    }
  }
  return { ghExec, GhCliError };
});

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/index.js';
import { ghExec } from '../../src/lib/ghExec.js';
import { draftsDir, getDraft, saveDraft } from '../../src/lib/issueDrafts.js';

const mockedGh = ghExec as unknown as ReturnType<typeof vi.fn>;
const REF = { owner: 'Acme', repo: 'Widgets', number: 7 };
const URL = '/api/issues/Acme/Widgets/7/draft';

function githubIssue(body: string | null, updated = '2026-11-01T00:00:00Z') {
  return JSON.stringify({ body, updated_at: updated });
}

describe('issue draft routes', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    rmSync(draftsDir(), { recursive: true, force: true });
    mockedGh.mockReset();
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  it('stores drafts under the test drafts dir, never the home directory', () => {
    expect(draftsDir()).toContain('connor-review-drafts-test-');
  });

  it('GET returns null when there is no draft', async () => {
    const res = await app.inject({ method: 'GET', url: URL });
    expect(res.json()).toEqual({ draft: null });
  });

  it('first PUT records the GitHub body as the base; later PUTs keep it', async () => {
    mockedGh.mockResolvedValueOnce(githubIssue('original'));
    const first = await app.inject({ method: 'PUT', url: URL, payload: { body: 'edit 1', baseSavedAt: null } });
    expect(first.statusCode).toBe(200);
    const d1 = first.json().draft;
    expect(d1).toMatchObject({ body: 'edit 1', baseBody: 'original', baseUpdatedAt: '2026-11-01T00:00:00Z' });
    expect(existsSync(join(draftsDir(), 'acme', 'widgets', '7.md'))).toBe(true);

    const second = await app.inject({ method: 'PUT', url: URL, payload: { body: 'edit 2', baseSavedAt: d1.savedAt } });
    expect(second.json().draft).toMatchObject({ body: 'edit 2', baseBody: 'original' });
    expect(mockedGh).toHaveBeenCalledTimes(1);
  });

  it('PUT with a stale baseSavedAt is refused so a job write-back is not overwritten', async () => {
    saveDraft(REF, 'with job cell', { body: 'original', updatedAt: null });
    const res = await app.inject({ method: 'PUT', url: URL, payload: { body: 'my old copy', baseSavedAt: null } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'DRAFT_CHANGED', draft: { body: 'with job cell' } });
    expect(getDraft(REF)?.body).toBe('with job cell');
  });

  it('push PATCHes the draft body and deletes the draft when GitHub is unchanged', async () => {
    saveDraft(REF, 'new body', { body: 'original', updatedAt: null });
    mockedGh.mockResolvedValueOnce(githubIssue('original')).mockResolvedValueOnce('{}');
    const res = await app.inject({ method: 'POST', url: `${URL}/push`, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(mockedGh.mock.calls[1][0]).toEqual(['api', '-X', 'PATCH', 'repos/Acme/Widgets/issues/7', '-F', 'body=@-']);
    expect(mockedGh.mock.calls[1][1]).toEqual({ input: 'new body' });
    expect(getDraft(REF)).toBeNull();
  });

  it('push refuses when GitHub changed since the draft started, unless forced', async () => {
    saveDraft(REF, 'new body', { body: 'original', updatedAt: null });
    mockedGh.mockResolvedValueOnce(githubIssue('someone edited'));
    const refused = await app.inject({ method: 'POST', url: `${URL}/push`, payload: {} });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'GITHUB_CHANGED', githubBody: 'someone edited' });
    expect(getDraft(REF)?.body).toBe('new body');
    expect(mockedGh).toHaveBeenCalledTimes(1);

    mockedGh.mockResolvedValueOnce(githubIssue('someone edited')).mockResolvedValueOnce('{}');
    const forced = await app.inject({ method: 'POST', url: `${URL}/push`, payload: { force: true } });
    expect(forced.statusCode).toBe(200);
    expect(getDraft(REF)).toBeNull();
  });

  it('push keeps the draft when the PATCH fails', async () => {
    saveDraft(REF, 'new body', { body: 'original', updatedAt: null });
    mockedGh.mockResolvedValueOnce(githubIssue('original')).mockRejectedValueOnce(new Error('network down'));
    const res = await app.inject({ method: 'POST', url: `${URL}/push`, payload: {} });
    expect(res.statusCode).toBe(500);
    expect(getDraft(REF)?.body).toBe('new body');
  });

  it('DELETE discards the draft; push with no draft is 404', async () => {
    saveDraft(REF, 'x', { body: 'original', updatedAt: null });
    await app.inject({ method: 'DELETE', url: URL });
    expect(getDraft(REF)).toBeNull();
    const res = await app.inject({ method: 'POST', url: `${URL}/push`, payload: {} });
    expect(res.statusCode).toBe(404);
  });

  it('rejects path-like owners', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/issues/..%2F..%2Fetc/x/1/draft' });
    expect(res.statusCode).toBe(400);
  });
});
