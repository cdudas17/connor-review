import { useMemo, useState } from 'react';
import type { PrRef, WorkJob, WorkJobEvent } from '../lib/api.js';
import { DISMISSABLE_JOB_STATES } from '../hooks/useWorkJobs.js';
import type { ChatTurn } from '../hooks/usePRChat.js';
import { prRefFromHref, prRefKey } from '../lib/decorateIssueHtml.js';
import { AITurnBody } from './PRChatPanel.js';

interface Props {
  jobs: WorkJob[];
  eventsFor: (id: string) => WorkJobEvent[];
  /** Resolves whether the server stopped the job. */
  onAbort: (id: string) => Promise<boolean>;
  onOpenPr: (r: PrRef) => void;
  onDismiss: (ids: string[]) => Promise<void>;
}

const STOPPABLE = new Set(['queued', 'running']);
const STREAMING = new Set(['running', 'writing']);

/** A job's event log folded into one chat-style AI turn. */
function logTurn(job: WorkJob, events: WorkJobEvent[]): ChatTurn {
  let body = '';
  const tools: NonNullable<ChatTurn['tools']> = [];
  for (const e of events) {
    if (e.type === 'delta') body += e.text;
    else if (e.type === 'tool') tools.push({ name: e.name, summary: e.summary });
  }
  return { id: job.id, role: 'ai', body, ts: job.createdAt, tools, status: STREAMING.has(job.state) ? 'streaming' : undefined };
}

function JobCard({ job, events, onAbort, onOpenPr, onDismiss }: { job: WorkJob; events: WorkJobEvent[] } & Omit<Props, 'jobs' | 'eventsFor'>) {
  const turn = useMemo(() => logTurn(job, events), [job, events]);
  const pr = job.prUrl ? prRefFromHref(job.prUrl) : null;
  const [stopError, setStopError] = useState<string | null>(null);
  const dismiss = async () => {
    setStopError(null);
    try { await onDismiss([job.id]); } catch (e) { setStopError(`Couldn't clear the job: ${(e as Error).message || 'request failed'}`); }
  };
  const stop = async () => {
    setStopError(null);
    try {
      if (!(await onAbort(job.id))) setStopError("Couldn't stop the job; it may still be running.");
    } catch (e) {
      setStopError(`Couldn't stop the job: ${(e as Error).message || 'request failed'}`);
    }
  };
  return (
    <article className="work-job" aria-label={job.rowLabel}>
      <header className="work-job-header">
        <strong className="work-job-label">{job.rowLabel}</strong>
        <span className={`work-job-state work-job-state-${job.state}`}>{job.state}</span>
        <span className="work-job-repo">{job.repo.owner}/{job.repo.repo}</span>
        {STOPPABLE.has(job.state) && (
          <button type="button" className="pr-chat-stop" onClick={() => { void stop(); }}>Stop</button>
        )}
        {DISMISSABLE_JOB_STATES.has(job.state) && (
          <button type="button" className="work-job-dismiss" aria-label={`Clear job ${job.rowLabel}`} title="Clear" onClick={() => { void dismiss(); }}>×</button>
        )}
      </header>
      {job.prompt && (
        <details className="work-job-prompt">
          <summary>Prompt</summary>
          <pre>{job.prompt}</pre>
        </details>
      )}
      <div className="work-job-log">
        <AITurnBody turn={turn} />
      </div>
      {job.prUrl && (
        <a
          className="work-job-pr"
          href={job.prUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (!pr || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            onOpenPr(pr);
          }}
        >
          {pr ? prRefKey(pr) : job.prUrl}
        </a>
      )}
      {job.state === 'failed' && job.error && <p className="pr-chat-turn-error">{job.error}</p>}
      {stopError && <p className="pr-chat-turn-error" role="alert">{stopError}</p>}
    </article>
  );
}

/** Work jobs of one issue: state, live log, PR link, Stop. */
export function WorkJobsPanel({ jobs, eventsFor, onAbort, onOpenPr, onDismiss }: Props) {
  const [clearError, setClearError] = useState<string | null>(null);
  if (jobs.length === 0) {
    return <p className="pr-chat-empty">No work jobs yet. Use ▶ Start on an empty PR cell to queue one.</p>;
  }
  const stale = jobs.filter((j) => DISMISSABLE_JOB_STATES.has(j.state)).map((j) => j.id);
  const clearAll = async () => {
    setClearError(null);
    try { await onDismiss(stale); } catch (e) { setClearError(`Couldn't clear jobs: ${(e as Error).message || 'request failed'}`); }
  };
  return (
    <div className="work-jobs">
      {stale.length > 0 && (
        <div className="work-jobs-toolbar">
          <button type="button" className="issue-draft-btn" onClick={() => { void clearAll(); }}>
            Clear failed ({stale.length})
          </button>
          {clearError && <span className="pr-chat-turn-error" role="alert">{clearError}</span>}
        </div>
      )}
      {[...jobs].reverse().map((j) => (
        <JobCard key={j.id} job={j} events={eventsFor(j.id)} onAbort={onAbort} onOpenPr={onOpenPr} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
