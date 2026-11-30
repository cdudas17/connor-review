import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IssueClosedIcon, IssueOpenedIcon } from '@primer/octicons-react';
import { api, type CellAddress, type PrRef, type PrStatus, type TrackerNode } from '../lib/api.js';
import type { IssueDetail } from '../hooks/useIssueDetails.js';
import {
  cellKey, decoratePrLinks, findPrColumns, findTrackerCell, findTrackerTables, isEmptyCell, tableRows,
} from '../lib/decorateIssueHtml.js';
import { Avatar } from './Avatar.js';
import { EmojiTextarea } from './EmojiTextarea.js';
import { parseIssueRef } from './Issues2Tab.js';

export type StartCellHandler = (addr: CellAddress, rowLabel: string, rowText: string, header: string) => void;

/** Content rendered inside one body tracker cell, under its Start button. */
export interface CellConfirm { addr: CellAddress; content: ReactNode }

interface Props {
  issue: IssueDetail;
  onOpenPr: (r: PrRef) => void;
  /** Enables `▶ Start` on empty PR cells of the body's tracker tables. */
  onStartCell?: StartCellHandler;
  /** `cellKey`s of body cells with a running job; they show a spinner instead of Start. */
  workingCells?: Set<string>;
  cellConfirm?: CellConfirm | null;
  statuses?: Record<string, PrStatus>;
  /** Direct sub-issues, for GitHub's sub-issues panel. */
  subIssues?: TrackerNode[];
  onSelectSubIssue?: (node: TrackerNode) => void;
  /** Called after a comment posts, so the host can refetch the issue. */
  onCommented?: () => void;
  /** Rendered body to show instead of GitHub's (a local draft). */
  bodyHtmlOverride?: string;
  /** Shown at the top of the body box (local-draft controls). */
  bodyBanner?: ReactNode;
  /** Replaces the rendered body while editing. */
  bodyEditor?: ReactNode;
}

const NO_STATUSES: Record<string, PrStatus> = {};

function formatDate(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

const cellText = (cell: HTMLTableCellElement | undefined) => (cell?.textContent ?? '').trim();

/** Adds `▶ Start` (or a working spinner) to the empty PR cells of `root`'s tracker tables. */
function addStartButtons(root: HTMLElement, working: Set<string>, onStart: StartCellHandler): () => void {
  const added: HTMLElement[] = [];
  for (const { table, tableIndex } of findTrackerTables(root)) {
    const cols = findPrColumns(table);
    if (cols.length === 0) continue;
    const { header, body } = tableRows(table);
    body.forEach((row, rowIndex) => {
      // Read the row before inserting anything into it.
      const cells = [...row.cells];
      const rowLabel = cellText(cells[0]);
      const rowText = cells.map(cellText).join(' | ');
      for (const columnIndex of cols) {
        const cell = cells[columnIndex];
        if (!cell || !isEmptyCell(cell)) continue;
        const addr: CellAddress = { tableIndex, rowIndex, columnIndex };
        const headerText = cellText(header?.cells[columnIndex]);
        let el: HTMLElement;
        if (working.has(cellKey(addr))) {
          el = document.createElement('span');
          el.className = 'loading-spinner issue-cell-working';
          el.setAttribute('role', 'status');
          el.setAttribute('aria-label', 'Working');
        } else {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'issue-cell-start';
          btn.textContent = '▶ Start';
          btn.title = `Start ${rowLabel} · ${headerText}`;
          btn.addEventListener('click', () => onStart(addr, rowLabel, rowText, headerText));
          el = btn;
        }
        cell.appendChild(el);
        added.push(el);
      }
    });
  }
  return () => { for (const el of added) el.remove(); };
}

interface HtmlProps {
  html: string;
  className: string;
  statuses: Record<string, PrStatus>;
  onOpenPr: (r: PrRef) => void;
  start?: { onStartCell: StartCellHandler; workingCells: Set<string>; confirm?: CellConfirm | null };
}

/** GitHub-rendered HTML, written once per `html` and decorated in place so the
 * original text is never re-rendered. */
function RenderedHtml({ html, className, statuses, onOpenPr, start }: HtmlProps) {
  const ref = useRef<HTMLDivElement>(null);
  const onOpenRef = useRef(onOpenPr);
  onOpenRef.current = onOpenPr;
  const onStartRef = useRef(start?.onStartCell);
  onStartRef.current = start?.onStartCell;
  const startEnabled = !!start;
  const workingKey = start ? [...start.workingCells].sort().join(',') : '';

  useLayoutEffect(() => {
    if (ref.current) ref.current.innerHTML = html;
  }, [html]);

  useLayoutEffect(() => {
    if (!ref.current) return;
    return decoratePrLinks(ref.current, statuses, (r) => onOpenRef.current(r));
  }, [html, statuses]);

  useLayoutEffect(() => {
    if (!ref.current || !startEnabled) return;
    const working = new Set(workingKey ? workingKey.split(',') : []);
    return addStartButtons(ref.current, working, (...args) => onStartRef.current?.(...args));
  }, [html, startEnabled, workingKey]);

  // Runs after the Start buttons (and re-runs with them) so the anchor sits
  // under the button and never makes the cell look non-empty to addStartButtons.
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const confirmAddr = start?.confirm?.addr;
  const confirmKey = confirmAddr ? cellKey(confirmAddr) : '';
  useLayoutEffect(() => {
    const cell = ref.current && confirmAddr ? findTrackerCell(ref.current, confirmAddr) : null;
    if (!cell) { setAnchor(null); return; }
    const el = document.createElement('div');
    el.className = 'issue-cell-confirm-anchor';
    cell.appendChild(el);
    setAnchor(el);
    return () => el.remove();
  }, [html, startEnabled, workingKey, confirmKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div ref={ref} className={className} />
      {anchor && start?.confirm && createPortal(start.confirm.content, anchor)}
    </>
  );
}

function CommentBox({ login, avatarUrl, createdAt, children, className }: {
  login: string | null; avatarUrl: string | null; createdAt: string; children: React.ReactNode; className: string;
}) {
  return (
    <div className={`gh-timeline-item ${className}`}>
      <span className="gh-timeline-avatar"><Avatar url={avatarUrl} login={login} size={40} /></span>
      <div className="gh-comment">
        <div className="gh-comment-header">
          <strong>{login ?? 'ghost'}</strong>
          <span className="gh-muted"> commented on {formatDate(createdAt)}</span>
        </div>
        {children}
      </div>
    </div>
  );
}

function StateIcon({ state, size = 16 }: { state: 'open' | 'closed'; size?: number }) {
  return state === 'open' ? <IssueOpenedIcon size={size} /> : <IssueClosedIcon size={size} />;
}

function SubIssuesPanel({ issueRef, nodes, onSelect }: {
  issueRef: PrRef | null; nodes: TrackerNode[]; onSelect?: (n: TrackerNode) => void;
}) {
  const closed = nodes.filter((n) => n.state === 'closed').length;
  return (
    <section className="gh-subissues" aria-label="Sub-issues">
      <header className="gh-subissues-header">
        <strong>Sub-issues</strong>
        <span className="gh-counter">{closed} of {nodes.length}</span>
        <span className="gh-subissues-bar" aria-hidden="true">
          <span style={{ width: `${nodes.length ? Math.round((closed / nodes.length) * 100) : 0}%` }} />
        </span>
      </header>
      <ul className="gh-subissues-list">
        {nodes.map((n) => {
          const sameRepo = issueRef && issueRef.owner === n.owner && issueRef.repo === n.repo;
          return (
            <li key={`${n.owner}/${n.repo}#${n.number}`}>
              <button type="button" className="gh-subissue" onClick={() => onSelect?.(n)}>
                <span className={`gh-subissue-state gh-subissue-${n.state}`}><StateIcon state={n.state} /></span>
                <span className="gh-subissue-title">{n.title}</span>
                <span className="gh-muted">{sameRepo ? '' : `${n.owner}/${n.repo}`}#{n.number}</span>
                {n.total > 0 && <span className="gh-counter">{n.completed} / {n.total}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Composer({ issueRef, onCommented }: { issueRef: PrRef | null; onCommented?: () => void }) {
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!issueRef || !draft.trim() || posting) return;
    setPosting(true);
    setError(null);
    try {
      await api.postIssueComment(issueRef.owner, issueRef.repo, issueRef.number, draft);
      setDraft('');
      onCommented?.();
    } catch (e) {
      setError((e as Error).message || 'Failed to post comment');
    } finally {
      setPosting(false);
    }
  };
  return (
    <div className="gh-timeline-item gh-composer">
      <span className="gh-timeline-avatar"><Avatar url={null} login={null} size={40} /></span>
      <div className="gh-comment">
        <div className="gh-comment-header"><strong>Add a comment</strong></div>
        <EmojiTextarea
          className="gh-composer-input"
          aria-label="Add a comment"
          placeholder="Use Markdown to format your comment"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className="gh-composer-actions">
          {error && <span className="gh-composer-error">{error}</span>}
          <button
            type="button"
            className="gh-btn-primary"
            disabled={!issueRef || !draft.trim() || posting}
            onClick={() => { void submit(); }}
          >
            Comment
          </button>
        </div>
      </div>
    </div>
  );
}

/** An issue laid out like GitHub's issue page, minus the right-hand sidebar. */
export function GitHubIssueView({
  issue, onOpenPr, onStartCell, workingCells, cellConfirm, statuses = NO_STATUSES, subIssues, onSelectSubIssue, onCommented,
  bodyHtmlOverride, bodyBanner, bodyEditor,
}: Props) {
  const bodyHtml = bodyHtmlOverride ?? issue.bodyHtml;
  const issueRef = parseIssueRef(issue.url);
  const count = issue.comments.length;
  const meta = `opened this issue on ${formatDate(issue.createdAt)} · ${count} comment${count === 1 ? '' : 's'}`;
  return (
    <article className="gh-issue">
      <header className="gh-issue-header">
        <h1 className="gh-issue-title">
          <bdi>{issue.title}</bdi>{' '}
          <a className="gh-issue-number" href={issue.url} target="_blank" rel="noopener noreferrer">#{issue.number}</a>
        </h1>
        <div className="gh-issue-subhead">
          <span className={`gh-state gh-state-${issue.state}`}>
            <StateIcon state={issue.state} />
            {issue.state === 'open' ? 'Open' : 'Closed'}
          </span>
          <p className="gh-issue-meta"><strong>{issue.authorLogin ?? 'ghost'}</strong> {meta}</p>
        </div>
      </header>
      <div className="gh-timeline">
        <CommentBox login={issue.authorLogin} avatarUrl={issue.authorAvatarUrl} createdAt={issue.createdAt} className="gh-issue-body">
          {bodyBanner}
          {bodyEditor ?? (bodyHtml.trim()
            ? (
              <RenderedHtml
                html={bodyHtml}
                className="markdown-body gh-comment-body"
                statuses={statuses}
                onOpenPr={onOpenPr}
                start={onStartCell ? { onStartCell, workingCells: workingCells ?? new Set(), confirm: cellConfirm } : undefined}
              />
            )
            : <p className="gh-comment-body gh-muted"><em>No description provided.</em></p>)}
        </CommentBox>
        {subIssues && subIssues.length > 0 && (
          <SubIssuesPanel issueRef={issueRef} nodes={subIssues} onSelect={onSelectSubIssue} />
        )}
        {issue.comments.map((c) => (
          <CommentBox key={c.id} login={c.authorLogin} avatarUrl={c.authorAvatarUrl} createdAt={c.createdAt} className="gh-timeline-comment">
            <RenderedHtml html={c.bodyHtml} className="markdown-body gh-comment-body" statuses={statuses} onOpenPr={onOpenPr} />
          </CommentBox>
        ))}
        <Composer key={`${issue.url}`} issueRef={issueRef} onCommented={onCommented} />
      </div>
    </article>
  );
}
