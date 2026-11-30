import { describe, it, expect } from 'vitest';
import { buildServer } from '../src/index.js';

describe('health route', () => {
  it('returns ok', async () => {
    const app = await buildServer();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, role: 'all' });
    await app.close();
  });

  it('splits routes between the hub and the work runner', async () => {
    const hub = await buildServer('hub');
    const runner = await buildServer('runner');
    const jobsUrl = '/api/work-jobs';
    const draftUrl = '/api/issues/o/r/1/draft';
    expect((await hub.inject({ method: 'GET', url: jobsUrl })).statusCode).toBe(404);
    expect((await hub.inject({ method: 'GET', url: draftUrl })).statusCode).toBe(404);
    expect((await runner.inject({ method: 'GET', url: jobsUrl })).statusCode).toBe(200);
    expect((await runner.inject({ method: 'GET', url: draftUrl })).statusCode).toBe(200);
    expect((await runner.inject({ method: 'GET', url: '/api/trackers' })).statusCode).toBe(404);
    await hub.close();
    await runner.close();
  });
});
