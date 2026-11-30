import { Fragment, useEffect, useRef, useState } from 'react';
import type { PreparingSlot, WorkerDetail, WorkerEvent, WorkerInfo, WorkersResponse } from '../lib/api.js';
import { useWorkerDetail } from '../hooks/useWorkerDetail.js';
import { AITurnBody } from './PRChatPanel.js';

interface Props {
  data: WorkersResponse | null;
  error: string | null;
  onStop: (id: string) => Promise<boolean>;
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function ago(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

const REF_RE = /^([\w.-]+)\/([\w.-]+)#(\d+)/;

function Label({ w }: { w: { label: string } }) {
  const m = REF_RE.exec(w.label);
  if (!m) return <span className="worker-label">{w.label || '—'}</span>;
  return (
    <a className="worker-label" href={`https://github.com/${m[1]}/${m[2]}/issues/${m[3]}`} target="_blank" rel="noopener noreferrer">
      {w.label}
    </a>
  );
}

function shortCwd(cwd: string | null): string {
  if (!cwd) return '';
  return cwd.replace(/^\/Users\/[^/]+/, '~');
}

function StopButton({ id, onStop }: { id: string; onStop: Props['onStop'] }) {
  const [stopError, setStopError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    setStopError(null);
    try {
      if (!(await onStop(id))) setStopError('Already finished.');
    } catch (e) {
      setStopError(`Couldn't stop: ${(e as Error).message || 'request failed'}`);
    } finally {
      setStopping(false);
    }
  };
  return (
    <>
      <button type="button" className="pr-chat-stop" disabled={stopping} onClick={() => { void stop(); }}>Stop</button>
      {stopError && <div className="worker-error" role="alert">{stopError}</div>}
    </>
  );
}

function PreparingRow({ slot, now, onStop }: { slot: PreparingSlot; now: number; onStop: Props['onStop'] }) {
  return (
    <tr className="worker-row" aria-label={`${slot.kind} ${slot.label}`}>
      <td><span className="worker-dot" aria-hidden />{slot.kind}</td>
      <td><Label w={slot} /></td>
      <td className="worker-elapsed">{duration(now - slot.startedAt)}</td>
      <td className="worker-muted">
        {slot.phase === 'setting up' ? 'Setting up (fetching the PR, worktree, installs); claude not started yet' : 'Finishing up; claude has exited'}
      </td>
      <td className="worker-muted">{slot.process}</td>
      <td><StopButton id={slot.id} onStop={onStop} /></td>
    </tr>
  );
}

interface RowProps { w: WorkerInfo; now: number; open: boolean; onToggle: () => void }

function KindCell({ w, open, onToggle }: Omit<RowProps, 'now'>) {
  return (
    <td>
      <button type="button" className="worker-toggle" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} activity for ${w.kind} ${w.label}`} onClick={(e) => { e.stopPropagation(); onToggle(); }}>
        {open ? '▾' : '▸'}
      </button>
      <span className={`worker-dot worker-dot-${w.status}`} aria-hidden />{w.kind}
    </td>
  );
}

function RunningRow({ w, now, open, onToggle, onStop }: RowProps & { onStop: Props['onStop'] }) {
  const elapsed = now - w.startedAt;
  const nearTimeout = elapsed > w.timeoutMs * 0.8;
  return (
    <tr className={`worker-row worker-row-clickable${open ? ' worker-row-open' : ''}`} aria-label={`${w.kind} ${w.label}`} onClick={onToggle}>
      <KindCell w={w} open={open} onToggle={onToggle} />
      <td onClick={(e) => e.stopPropagation()}><Label w={w} /><div className="worker-cwd" title={w.cwd ?? ''}>{shortCwd(w.cwd)}</div></td>
      <td className={nearTimeout ? 'worker-elapsed worker-elapsed-warn' : 'worker-elapsed'} title={`Times out after ${duration(w.timeoutMs)}`}>
        {duration(elapsed)} <span className="worker-muted">/ {duration(w.timeoutMs)}</span>
      </td>
      <td className="worker-activity">
        {w.lastTool ? (
          <>
            <code>{w.lastTool.name}</code> <span className="worker-summary" title={w.lastTool.summary}>{w.lastTool.summary}</span>
            <div className="worker-muted">{w.toolCount} tool call{w.toolCount === 1 ? '' : 's'} · last {duration(now - w.lastTool.at)} ago</div>
          </>
        ) : <span className="worker-muted">thinking…</span>}
      </td>
      <td className="worker-muted">{w.process}{w.pid ? ` · pid ${w.pid}` : ''}{w.model ? <div>{w.model}</div> : null}</td>
      <td onClick={(e) => e.stopPropagation()}><StopButton id={w.id} onStop={onStop} /></td>
    </tr>
  );
}

function costLabel(w: WorkersResponse['recent'][number]): string {
  if (w.costUsd == null) return '—';
  if (w.session?.mode !== 'resume') return `$${w.costUsd.toFixed(2)}`;
  return w.turnCostUsd != null ? `$${w.turnCostUsd.toFixed(2)}` : '?';
}

function costTitle(w: WorkersResponse['recent'][number]): string | undefined {
  if (w.costUsd == null || w.session?.mode !== 'resume') return undefined;
  return `This turn ${w.turnCostUsd != null ? `$${w.turnCostUsd.toFixed(2)}` : 'unknown'} · whole session $${w.costUsd.toFixed(2)}`;
}

function RecentRow({ w, now, open, onToggle }: Omit<RowProps, 'w'> & { w: WorkersResponse['recent'][number] }) {
  return (
    <tr className={`worker-row worker-row-clickable${open ? ' worker-row-open' : ''}`} aria-label={`${w.kind} ${w.label}`} onClick={onToggle}>
      <KindCell w={w} open={open} onToggle={onToggle} />
      <td onClick={(e) => e.stopPropagation()}><Label w={w} /></td>
      <td className={`worker-status worker-status-${w.status}`}>
        {w.status}
        {w.error && <div className="worker-error" title={w.error}>{w.error}</div>}
      </td>
      <td className="worker-elapsed">{duration((w.endedAt ?? now) - w.startedAt)}</td>
      <td className="worker-muted">{w.endedAt ? ago(now - w.endedAt) : ''}</td>
      <td className="worker-muted">{w.toolCount}</td>
      <td className="worker-cost" title={costTitle(w)}>{costLabel(w)}</td>
    </tr>
  );
}

type Block = { kind: 'text'; seq: number; text: string } | { kind: 'tools'; seq: number; tools: Array<{ name: string; summary: string }> };

function toBlocks(events: WorkerEvent[]): Block[] {
  const out: Block[] = [];
  for (const e of events) {
    const last = out[out.length - 1];
    if (e.type === 'text') out.push({ kind: 'text', seq: e.seq, text: e.text });
    else if (last?.kind === 'tools') last.tools.push({ name: e.name, summary: e.summary });
    else out.push({ kind: 'tools', seq: e.seq, tools: [{ name: e.name, summary: e.summary }] });
  }
  return out;
}

export function WorkerActivity({ id }: { id: string }) {
  const { detail, error } = useWorkerDetail(id);
  const logRef = useRef<HTMLDivElement>(null);
  const running = detail?.worker.status === 'running';
  const eventCount = detail?.events.length ?? 0;
  const lastLen = detail?.events.at(-1)?.type === 'text' ? (detail.events.at(-1) as { text: string }).text.length : 0;
  useEffect(() => {
    const el = logRef.current;
    if (el && running && el.scrollHeight - el.scrollTop - el.clientHeight < 80) el.scrollTop = el.scrollHeight;
  }, [eventCount, lastLen, running]);

  if (!detail) return <div className="worker-detail">{error ? <p className="worker-error" role="alert">Couldn't load activity: {error}</p> : <p className="worker-muted">Loading…</p>}</div>;
  const blocks = toBlocks(detail.events);
  return (
    <div className="worker-detail" aria-label="Worker activity">
      <PromptContext detail={detail} />
      {detail.firstSeq > 0 && <p className="worker-muted">Older activity was dropped to save memory.</p>}
      <div className="worker-log" ref={logRef}>
        {blocks.length === 0 && <p className="worker-muted">{running ? 'No output yet…' : 'No activity recorded.'}</p>}
        {blocks.map((b) => b.kind === 'text'
          ? <AITurnBody key={b.seq} turn={{ id: String(b.seq), role: 'ai', body: b.text, ts: 0, status: running ? 'streaming' : undefined }} />
          : (
            <ul key={b.seq} className="worker-tools">
              {b.tools.map((t, i) => <li key={i}><code>{t.name}</code> <span className="worker-summary" title={t.summary}>{t.summary}</span></li>)}
            </ul>
          ))}
      </div>
      {detail.worker.error && <p className="worker-error">{detail.worker.error}</p>}
      {error && <p className="worker-error">Last refresh failed: {error}</p>}
    </div>
  );
}

function PromptBlock({ title, text, open }: { title: string; text: string; open?: boolean }) {
  return (
    <details className="work-job-prompt" open={open}>
      <summary>{title}</summary>
      <pre>{text}</pre>
    </details>
  );
}

function PromptContext({ detail }: { detail: WorkerDetail }) {
  const resumed = detail.worker.session?.mode === 'resume';
  const earlier = detail.earlierTurns;
  return (
    <div className="worker-context">
      {detail.systemPrompt && <PromptBlock title="System prompt" text={detail.systemPrompt} />}
      {resumed && (earlier == null
        ? <p className="worker-muted">Resumed session: its earlier turns couldn't be found on disk.</p>
        : earlier.map((t, i) => (
          <PromptBlock key={i} title={`Earlier turn ${i + 1}${i === 0 ? ' (session start)' : ''}${t.at ? ` · ${new Date(t.at).toLocaleTimeString()}` : ''}`} text={t.text} />
        )))}
      {detail.prompt && <PromptBlock title={resumed ? 'This turn' : 'Prompt'} text={detail.prompt} open={resumed} />}
    </div>
  );
}

function DetailRow({ id, cols }: { id: string; cols: number }) {
  return <tr className="worker-detail-row"><td colSpan={cols}><WorkerActivity id={id} /></td></tr>;
}

const RUNNING_COLS = ['14%', '24%', '12%', '32%', '12%', '6%'];
const RECENT_COLS = ['14%', '30%', '16%', '10%', '10%', '8%', '12%'];

function Cols({ widths }: { widths: string[] }) {
  return <colgroup>{widths.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>;
}

export function WorkersTab({ data, error, onStop }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [openId, setOpenId] = useState<string | null>(null);
  const toggle = (id: string) => setOpenId((cur) => (cur === id ? null : id));
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (!data) {
    return <section className="workers-tab">{error ? <p className="worker-error" role="alert">Couldn't load workers: {error}</p> : <p className="worker-muted">Loading…</p>}</section>;
  }
  const preparing = data.preparing ?? [];
  return (
    <section className="workers-tab">
      <div className="worker-queues">
        {data.queues.map((q) => (
          <span key={q.name} className="worker-queue">
            <strong>{q.name === 'chat' ? 'Chat queue' : 'Work queue'}</strong> {q.running}/{q.concurrency} running
            {q.waiting > 0 && <> · {q.waiting} waiting</>}
          </span>
        ))}
        {data.runnerReachable === false && <span className="worker-error">Work runner not reachable — its workers aren't shown.</span>}
        {error && <span className="worker-error">Last refresh failed: {error}</span>}
      </div>

      <h2 className="worker-heading">Running ({data.running.length + preparing.length})</h2>
      {data.running.length + preparing.length === 0 ? <p className="worker-muted">No Claude processes running.</p> : (
        <table className="worker-table">
          <Cols widths={RUNNING_COLS} />
          <thead><tr><th>Kind</th><th>Target</th><th>Elapsed</th><th>Activity</th><th>Process</th><th /></tr></thead>
          <tbody>
            {data.running.map((w) => (
              <Fragment key={w.id}>
                <RunningRow w={w} now={now} open={openId === w.id} onToggle={() => toggle(w.id)} onStop={onStop} />
                {openId === w.id && <DetailRow id={w.id} cols={RUNNING_COLS.length} />}
              </Fragment>
            ))}
            {preparing.map((p) => <PreparingRow key={p.id} slot={p} now={now} onStop={onStop} />)}
          </tbody>
        </table>
      )}

      <h2 className="worker-heading">Recent</h2>
      {data.recent.length === 0 ? <p className="worker-muted">Nothing finished in the last 6 hours.</p> : (
        <table className="worker-table">
          <Cols widths={RECENT_COLS} />
          <thead><tr><th>Kind</th><th>Target</th><th>Result</th><th>Took</th><th>Ended</th><th>Tools</th><th>Cost</th></tr></thead>
          <tbody>
            {data.recent.map((w) => (
              <Fragment key={w.id}>
                <RecentRow w={w} now={now} open={openId === w.id} onToggle={() => toggle(w.id)} />
                {openId === w.id && <DetailRow id={w.id} cols={RECENT_COLS.length} />}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
