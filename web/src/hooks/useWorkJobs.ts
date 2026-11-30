import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type PrRef, type StartWorkJobInput, type WorkJob, type WorkJobEvent } from '../lib/api.js';
import { streamIssueWorkJobs } from '../lib/chatStream.js';

export const FINISHED_JOB_STATES = new Set(['done', 'failed', 'aborted']);
export const DISMISSABLE_JOB_STATES = new Set(['failed', 'aborted']);
const NO_EVENTS: WorkJobEvent[] = [];
const LOST_JOB_ERROR = 'Lost — the work runner restarted';
const RECONNECT_MS = 2000;

function applyEvent(job: WorkJob, e: WorkJobEvent): WorkJob {
  switch (e.type) {
    case 'state': return { ...job, state: e.state };
    case 'pr': return { ...job, prUrl: e.url };
    case 'error': return { ...job, error: e.message };
    default: return job;
  }
}

/** Background work jobs for one issue. On mount it lists the issue's jobs and opens one live
 * stream for all of them (one per job would use up the browser's ~6 connections per origin),
 * so a reload picks up where it left off. `onFinished` fires once per job seen unfinished
 * that then reaches a terminal state. */
export function useWorkJobs(issue: PrRef | null, onFinished?: (job: WorkJob) => void) {
  const [jobs, setJobs] = useState<WorkJob[]>([]);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const seenUnfinished = useRef(new Set<string>());
  const [events, setEvents] = useState<Record<string, WorkJobEvent[]>>({});
  const issueKey = issue ? `${issue.owner}/${issue.repo}#${issue.number}` : null;
  const issueKeyRef = useRef(issueKey);
  issueKeyRef.current = issueKey;

  useEffect(() => {
    for (const j of jobs) {
      if (!FINISHED_JOB_STATES.has(j.state)) seenUnfinished.current.add(j.id);
      else if (seenUnfinished.current.delete(j.id)) onFinishedRef.current?.(j);
    }
  }, [jobs]);

  useEffect(() => {
    setJobs([]);
    setEvents({});
    seenUnfinished.current.clear();
    if (!issueKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // List, then stream. The stream replays unfinished jobs' history, so their logs restart empty.
    const connect = async () => {
      let listed: WorkJob[];
      try {
        ({ jobs: listed } = await api.listWorkJobs(issueKey));
      } catch {
        if (!signal.aborted) timer = setTimeout(() => { void connect(); }, RECONNECT_MS);
        return;
      }
      if (signal.aborted) return;
      const listedIds = new Set(listed.map((l) => l.id));
      setJobs((cur) => [
        // Jobs held locally but no longer on the server died with a runner restart.
        ...cur.filter((j) => !listedIds.has(j.id)).map((j) => (FINISHED_JOB_STATES.has(j.state) ? j : { ...j, state: 'failed' as const, error: LOST_JOB_ERROR })),
        ...listed,
      ].sort((a, b) => a.createdAt - b.createdAt));
      setEvents((cur) => {
        const next = { ...cur };
        for (const j of listed) if (!FINISHED_JOB_STATES.has(j.state)) next[j.id] = [];
        return next;
      });
      try {
        await streamIssueWorkJobs(issueKey, (jobId, e) => {
          setEvents((cur) => ({ ...cur, [jobId]: [...(cur[jobId] ?? []), e] }));
          setJobs((cur) => {
            if (!cur.some((j) => j.id === jobId)) {
              // A job started elsewhere (another tab); the next list brings its details.
              void api.listWorkJobs(issueKey).then(({ jobs: fresh }) => {
                if (signal.aborted) return;
                const job = fresh.find((f) => f.id === jobId);
                if (job) setJobs((c) => (c.some((j) => j.id === jobId) ? c : [...c, job]));
              }).catch(() => undefined);
              return cur;
            }
            return cur.map((j) => (j.id === jobId ? applyEvent(j, e) : j));
          });
        }, signal);
      } catch { /* reconnect below */ }
      if (!signal.aborted) timer = setTimeout(() => { void connect(); }, RECONNECT_MS);
    };
    void connect();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [issueKey]);

  /** Resolves `null` when the issue changed while the POST was in flight. */
  const start = useCallback(async (input: StartWorkJobInput): Promise<WorkJob | null> => {
    if (!issue || !issueKey) throw new Error('No issue selected');
    const { job } = await api.startWorkJob(issue.owner, issue.repo, issue.number, input);
    // The user moved to another issue mid-POST; this job isn't part of its list.
    if (issueKeyRef.current !== issueKey) return null;
    setJobs((cur) => (cur.some((j) => j.id === job.id) ? cur : [...cur, job]));
    return job;
  }, [issue?.owner, issue?.repo, issue?.number, issueKey]);

  const abort = useCallback(async (id: string): Promise<boolean> => (await api.abortWorkJob(id)).aborted, []);

  /** Removes failed/aborted jobs locally even if the server already lost them (e.g. after a restart). */
  const dismiss = useCallback(async (ids: string[]): Promise<void> => {
    const dismissable = new Set(ids);
    await api.dismissWorkJobs(ids);
    setJobs((cur) => cur.filter((j) => !(dismissable.has(j.id) && DISMISSABLE_JOB_STATES.has(j.state))));
    setEvents((cur) => Object.fromEntries(Object.entries(cur).filter(([id]) => !dismissable.has(id))));
  }, []);

  const eventsFor = useCallback((id: string): WorkJobEvent[] => events[id] ?? NO_EVENTS, [events]);

  return { jobs, start, abort, dismiss, eventsFor };
}
