import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { SyncIcon, XIcon } from '@primer/octicons-react';
import { api, type CellAddress, type PrRef, type TrackerNode } from '../lib/api.js';
import { APP_CONFIG } from '../config.js';
import { useIssueDetails } from '../hooks/useIssueDetails.js';
import { getCachedTree, setCachedTree } from '../lib/trackerCache.js';
import { useIssueDraft } from '../hooks/useIssueDraft.js';
import { renderDraftHtml } from '../lib/draftHtml.js';
import { IssueDraftBanner, IssueDraftEditor } from './IssueDraftControls.js';
import { usePrStatuses } from '../hooks/usePrStatuses.js';
import { FINISHED_JOB_STATES, useWorkJobs } from '../hooks/useWorkJobs.js';
import type { usePRChat } from '../hooks/usePRChat.js';
import { useChatWidth, CHAT_MIN_W } from '../hooks/useChatWidth.js';
import { cellKey, prRefKey, prRefsInHtml, prRefsInTrackerTable } from '../lib/decorateIssueHtml.js';
import { IssueTree, nodeKey } from './IssueTree.js';
import { GitHubIssueView } from './GitHubIssueView.js';
import { PRChatPanel } from './PRChatPanel.js';
import { WorkJobsPanel } from './WorkJobsPanel.js';

export type IssueChat = ReturnType<typeof usePRChat>;

interface Props {
  root: PrRef;
  /** Node to show first (a node clicked inside an expanded tree); defaults to `root`. */
  initialSelected?: PrRef;
  onClose: () => void;
  onOpenPr: (r: PrRef) => void;
  /** App-level issue chat, so replies keep landing after the workspace closes. */
  chat: IssueChat;
  /** Off while something stacked on top (the PR drawer) owns Escape. */
  closeOnEscape?: boolean;
  /** Reports the issue whose chat is on screen; `null` on close. */
  onViewingChange?: (r: PrRef | null) => void;
}

const EMPTY_STATE = 'Ask anything about this issue. Claude can read the issue, its sub-issues and the repo, and run gh.';

function findNode(node: TrackerNode, key: string): TrackerNode | null {
  if (nodeKey(node).toLowerCase() === key) return node;
  for (const c of node.children) {
    const hit = findNode(c, key);
    if (hit) return hit;
  }
  return null;
}

type Repo = { owner: string; repo: string };
const repoKey = (r: Repo) => `${r.owner}/${r.repo}`;

interface PendingStart { addr: CellAddress; rowLabel: string; rowText: string; header: string; repos: Repo[]; repo: string; notes: string }

/** Repo choices for a job on `tableIndex`: the issue's repo, then the table's PR
 * repos by frequency. Default: the issue repo if it has a checkout, else the
 * most common table repo that does, else the issue repo. */
function repoChoices(issue: PrRef, bodyHtml: string, tableIndex: number): { repos: Repo[]; repo: string } {
  const counts = new Map<string, { repo: Repo; n: number }>();
  for (const r of prRefsInTrackerTable(bodyHtml, tableIndex)) {
    const k = repoKey(r).toLowerCase();
    const hit = counts.get(k);
    if (hit) hit.n++;
    else counts.set(k, { repo: { owner: r.owner, repo: r.repo }, n: 1 });
  }
  const own = { owner: issue.owner, repo: issue.repo };
  const repos = [own, ...[...counts.values()].sort((a, b) => b.n - a.n).map((c) => c.repo)
    .filter((r) => repoKey(r).toLowerCase() !== repoKey(own).toLowerCase())];
  const pick = repos.find((r) => APP_CONFIG.localRepos[r.repo]) ?? own;
  return { repos, repo: repoKey(pick) };
}

function StartConfirm({ pending, starting, error, onRepoChange, onNotesChange, onCancel, onConfirm }: {
  pending: PendingStart; starting: boolean; error: string | null;
  onRepoChange: (repo: string) => void; onNotesChange: (notes: string) => void; onCancel: () => void; onConfirm: () => void;
}) {
  const repoName = pending.repo.split('/')[1];
  const hasCheckout = !!APP_CONFIG.localRepos[repoName];
  return (
    <div className="issue-cell-confirm" role="group" aria-label="Start work job">
      <div className="issue-cell-confirm-what">
        <strong>{pending.rowLabel}</strong>
        {pending.header && <span className="gh-muted"> · {pending.header}</span>}
      </div>
      <label className="issue-cell-confirm-repo">
        Repo
        <select value={pending.repo} onChange={(e) => onRepoChange(e.target.value)}>
          {pending.repos.map((r) => <option key={repoKey(r)} value={repoKey(r)}>{repoKey(r)}</option>)}
        </select>
      </label>
      <label className="issue-cell-confirm-notes">
        Extra instructions (optional)
        <textarea
          value={pending.notes}
          rows={3}
          maxLength={4000}
          placeholder="e.g. Keep it to the mutation; explain the fix in the PR body"
          onChange={(e) => onNotesChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && hasCheckout && !starting) { e.preventDefault(); onConfirm(); }
          }}
        />
      </label>
      {error && <p className="pr-chat-turn-error">{error}</p>}
      <div className="issue-cell-confirm-actions">
        <button type="button" className="pr-chat-clear" onClick={onCancel}>Cancel</button>
        <button type="button" className="gh-btn-primary" disabled={!hasCheckout || starting} onClick={onConfirm}>
          {hasCheckout ? 'Start job' : `No local checkout for ${repoName} in localRepos`}
        </button>
      </div>
    </div>
  );
}

function dedupe(refs: PrRef[]): PrRef[] {
  const seen = new Map<string, PrRef>();
  for (const r of refs) if (!seen.has(prRefKey(r))) seen.set(prRefKey(r), r);
  return [...seen.values()];
}

/** Full-screen tracker workspace: project tree | GitHub-style issue | chat. */
export function IssueWorkspace({
  root, initialSelected, onClose, onOpenPr, chat, closeOnEscape = true, onViewingChange,
}: Props) {
  const [selected, setSelected] = useState<PrRef>(initialSelected ?? root);
  const selectedKey = nodeKey(selected);
  const [treeState, setTreeState] = useState<{ tree?: TrackerNode; error?: string }>({});
  const containerRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const { chatWidth, startChatResize } = useChatWidth(containerRef);
  const [refreshSignal, setRefreshSignal] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setTreeState((s) => ({ tree: s.tree ?? getCachedTree(root) }));
    api.getTrackerTree(root.owner, root.repo, root.number)
      .then((tree) => {
        setCachedTree(root, tree);
        if (!cancelled) setTreeState({ tree });
      })
      .catch((e) => { if (!cancelled) setTreeState((s) => ({ tree: s.tree, error: (e as Error).message || 'Failed to load tree' })); });
    return () => { cancelled = true; };
  }, [root.owner, root.repo, root.number, refreshSignal]);

  const { issue, loading, error, reload } = useIssueDetails(selected);
  const draftState = useIssueDraft(selected);
  const [editingBody, setEditingBody] = useState(false);
  // PRs move (draft → open → merged) after a job writes its cell, so the stored markers go stale.
  useEffect(() => {
    let cancelled = false;
    api.syncTracker(selected.owner, selected.repo, selected.number)
      .then((r) => {
        if (cancelled || !r.changed) return;
        if (r.target === 'draft') draftState.refresh(); else reload();
      })
      .catch((e) => console.warn('[issues2] tracker sync failed:', (e as Error).message));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, refreshSignal]);
  useEffect(() => { setEditingBody(false); }, [selectedKey]);
  // A finished job may have written its PR into the body (or the local draft); reload so its cell stops offering Start.
  const work = useWorkJobs(selected, (job) => {
    if (job.state === 'done' || (job.state === 'failed' && job.prUrl)) { reload(); draftState.refresh(); }
  });
  const draftBodyHtml = useMemo(
    () => (draftState.draft ? renderDraftHtml(draftState.draft.body, selected) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draftState.draft?.body, selectedKey],
  );
  const bodyHtml = draftBodyHtml ?? issue?.bodyHtml;
  const [pane, setPane] = useState<'chat' | 'jobs'>('chat');
  const [pending, setPending] = useState<PendingStart | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  useEffect(() => { setPending(null); setStartError(null); }, [selectedKey]);
  const activeJobs = work.jobs.filter((j) => !FINISHED_JOB_STATES.has(j.state));
  const workingCells = useMemo(() => new Set(activeJobs.map((j) => cellKey(j.cell))), [activeJobs.map((j) => cellKey(j.cell)).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const bodyRefs = useMemo(() => (bodyHtml ? prRefsInHtml(bodyHtml) : []), [bodyHtml]);
  const allRefs = useMemo(
    () => dedupe([...bodyRefs, ...(issue?.comments ?? []).flatMap((c) => prRefsInHtml(c.bodyHtml))]),
    [bodyRefs, issue?.comments],
  );
  const statuses = usePrStatuses(allRefs, refreshSignal);
  // Only the selected node's refs are known without extra fetches.
  const prRefsFor = useCallback(
    (n: TrackerNode) => (nodeKey(n).toLowerCase() === selectedKey.toLowerCase() ? bodyRefs : []),
    [selectedKey, bodyRefs],
  );
  const selectedNode = treeState.tree ? findNode(treeState.tree, selectedKey.toLowerCase()) : null;
  const selectedTreeKey = selectedNode ? nodeKey(selectedNode) : selectedKey;
  const workingKeys = useMemo(
    () => new Set(activeJobs.length > 0 ? [selectedTreeKey] : []),
    [activeJobs.length > 0, selectedTreeKey], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const onStartCell = useCallback((addr: CellAddress, rowLabel: string, rowText: string, header: string) => {
    if (!issue) return;
    setStartError(null);
    setPending({ addr, rowLabel, rowText, header, notes: '', ...repoChoices(selected, issue.bodyHtml, addr.tableIndex) });
  }, [issue, selected]);

  const confirmStart = async (p: PendingStart) => {
    const [owner, repo] = p.repo.split('/');
    const repoPath = APP_CONFIG.localRepos[repo];
    if (!repoPath) return;
    setStarting(true);
    setStartError(null);
    try {
      const notes = p.notes.trim();
      const job = await work.start({ cell: p.addr, rowLabel: p.rowLabel, rowText: p.rowText, repo: { owner, repo }, repoPath, ...(notes ? { notes } : {}) });
      if (!job) return;
      setPending(null);
      setPane('jobs');
    } catch (e) {
      setStartError((e as Error).message || 'Failed to start job');
    } finally {
      setStarting(false);
    }
  };

  const cellConfirm = pending && {
    addr: pending.addr,
    content: (
      <StartConfirm
        pending={pending}
        starting={starting}
        error={startError}
        onRepoChange={(repo) => setPending((cur) => cur && { ...cur, repo })}
        onNotesChange={(notes) => setPending((cur) => cur && { ...cur, notes })}
        onCancel={() => setPending(null)}
        onConfirm={() => { void confirmStart(pending); }}
      />
    ),
  };

  const select = useCallback((n: { owner: string; repo: string; number: number }) => {
    setSelected({ owner: n.owner, repo: n.repo, number: n.number });
  }, []);

  useEffect(() => { mainRef.current?.scrollTo?.({ top: 0 }); }, [selectedKey]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!closeOnEscape) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCloseRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeOnEscape]);

  const onViewingRef = useRef(onViewingChange);
  onViewingRef.current = onViewingChange;
  useEffect(() => { onViewingRef.current?.(selected); }, [selectedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onViewingRef.current?.(null), []);

  const currentChat = chat.chatFor(selected);
  const markReadRef = useRef(chat.markRead);
  markReadRef.current = chat.markRead;
  useEffect(() => { markReadRef.current(selected); }, [currentChat, selectedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const draftControls = issue && draftState.loaded ? {
    draft: draftState.draft,
    githubBody: issue.bodyMarkdown,
    editing: editingBody,
    onEditingChange: setEditingBody,
    save: draftState.save,
    discard: draftState.discard,
    push: draftState.push,
    onPushed: reload,
  } : null;

  return (
    <div
      className="issue-workspace"
      role="dialog"
      aria-modal="true"
      aria-label="Issue workspace"
      ref={containerRef}
      style={{ '--chat-w': `min(${chatWidth}px, 50vw)` } as CSSProperties}
    >
      <header className="issue-workspace-header">
        <span className="issue-workspace-crumb">
          {treeState.tree?.title ?? nodeKey(root)}
          <span className="gh-muted"> · {nodeKey(root)}</span>
        </span>
        <button
          type="button"
          className={`issue-workspace-close issue-workspace-refresh${loading ? ' is-loading' : ''}`}
          onClick={() => { setRefreshSignal((n) => n + 1); reload(); draftState.refresh(); }}
          aria-label="Refresh issue"
          title="Refresh the issue, tree and PR statuses from GitHub"
        >
          <SyncIcon size={16} />
        </button>
        <button
          type="button"
          className="issue-workspace-close"
          onClick={onClose}
          aria-label="Close issue workspace"
          title="Close (Esc)"
        >
          <XIcon size={18} />
        </button>
      </header>
      <div className="issue-workspace-grid">
        <nav className="issue-workspace-tree" aria-label="Project tree">
          {treeState.tree ? (
            <IssueTree root={treeState.tree} selected={selectedTreeKey} onSelect={select} prRefsFor={prRefsFor} statuses={statuses} workingKeys={workingKeys} />
          ) : treeState.error ? (
            <p className="issues2-error">{treeState.error}</p>
          ) : (
            <span className="loading-spinner" aria-label="Loading tree" />
          )}
        </nav>
        <div className="issue-workspace-main" ref={mainRef}>
          {issue ? (
            <GitHubIssueView
              issue={issue}
              onOpenPr={onOpenPr}
              statuses={statuses}
              onStartCell={onStartCell}
              workingCells={workingCells}
              cellConfirm={cellConfirm}
              subIssues={selectedNode?.children}
              onSelectSubIssue={select}
              onCommented={reload}
              bodyHtmlOverride={draftBodyHtml}
              bodyBanner={draftControls ? <IssueDraftBanner {...draftControls} /> : undefined}
              bodyEditor={draftControls && editingBody ? <IssueDraftEditor {...draftControls} /> : undefined}
            />
          ) : error ? (
            <div className="drawer-error">
              <h3>Couldn't load {selectedKey}</h3>
              <p className="drawer-error-message">{error.message}</p>
            </div>
          ) : loading ? (
            <p className="empty"><span className="loading-spinner" aria-hidden="true" /> Loading {selectedKey}…</p>
          ) : null}
        </div>
        <div className="drawer-chat issue-workspace-chat">
          <div
            className="drawer-chat-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize chat"
            aria-valuenow={chatWidth}
            aria-valuemin={CHAT_MIN_W}
            onMouseDown={startChatResize}
          />
          <div className="issue-workspace-pane-switch" role="tablist" aria-label="Chat pane">
            <button type="button" role="tab" aria-selected={pane === 'chat'} onClick={() => setPane('chat')}>Chat</button>
            <button type="button" role="tab" aria-selected={pane === 'jobs'} onClick={() => setPane('jobs')}>
              Jobs ({work.jobs.length})
            </button>
          </div>
          {pane === 'jobs' ? (
            <section className="issue-workspace-jobs" aria-label="Work jobs">
              <WorkJobsPanel
                jobs={work.jobs}
                eventsFor={work.eventsFor}
                onAbort={work.abort}
                onDismiss={work.dismiss}
                onOpenPr={onOpenPr}
              />
            </section>
          ) : (
          <PRChatPanel
            key={selectedKey}
            chat={currentChat}
            onSend={(m) => chat.ask(selected, m)}
            onStop={() => chat.stop(selected)}
            onRetry={() => chat.retry(selected)}
            onClear={() => chat.clear(selected)}
            onClose={onClose}
            showClose={false}
            emptyState={EMPTY_STATE}
            label="Issue chat"
            placeholder="Ask about this issue… (Enter to send · Shift+Enter for newline)"
            pendingContext={[]}
            onRemovePendingContext={() => {}}
            focusSignal={0}
          />
          )}
        </div>
      </div>
    </div>
  );
}
