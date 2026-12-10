import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { PRHeader } from './PRHeader.js';
import { PRDescription } from './PRDescription.js';
import { DangerApprovalBanner } from './DangerApprovalBanner.js';
import { dangerKey, useDangerApprovals } from '../hooks/useDangerApprovals.js';
import { ReviewSummaryList } from './ReviewSummaryList.js';
import { ConversationsList } from './ConversationsList.js';
import { DiffViewer, type ChangeIndex } from './DiffViewer.js';
import { ReviewFooter, LocalReviewFooter } from './ReviewFooter.js';
import { ErrorToast } from './ErrorToast.js';
import { ConflictResolutionCard } from './ConflictResolutionCard.js';
import { CiFixCard } from './CiFixCard.js';
import { WorkflowRunCard } from './WorkflowRunCard.js';
import { usePRDetails } from '../hooks/usePRDetails.js';
import { computeDiffStats } from '../lib/diffStats.js';
import { useNextPRPrefetch } from '../hooks/useNextPRPrefetch.js';
import { api } from '../lib/api.js';
import { maybeAutoLabelOnReview } from '../lib/autoLabel.js';
import { APP_CONFIG } from '../config.js';
import { PRChatPanel } from './PRChatPanel.js';
import type { PRChat } from '../hooks/usePRChat.js';
import type { ChatContext } from '../lib/chatStream.js';
import type { ChangeLookup } from '../lib/selectionContext.js';
import { setChatSelectionHighlight, setChatSelectionHighlightStrong } from '../lib/chatSelectionHighlight.js';
import { useSelectionAttachment } from '../hooks/useSelectionAttachment.js';
import { ShaderLoader } from './ShaderLoader.js';
import { useChatWidth, CHAT_MIN_W } from '../hooks/useChatWidth.js';
import type { ToastKind } from '../hooks/useToasts.js';
import type { CiStatus, GhStatus, PRStatus, PullRequestMeta, ReviewEvent, StagedInlineComment, TrackedPR } from '../types.js';
import type { ViewedPaths } from '../hooks/useViewedPaths.js';

interface Identity {
  owner: string;
  repo: string;
  number: number;
  /** Discriminator for non-GitHub entries; defaults to 'github' when omitted. */
  source?: 'github' | 'local';
  /** For local entries: branch name. */
  branch?: string;
  /** For local entries: absolute path to the git checkout. */
  localPath?: string;
  /** For local entries: config short-name (matches AppConfig.localRepos key). */
  localRepo?: string;
}

const noopAsync = async (_c: StagedInlineComment): Promise<void> => { /* local entries can't post inline comments */ };
const noopReply = async (_threadId: string, _body: string): Promise<void> => { /* local entries have no threads */ };

/** Global drawer preference: show vs. hide all review + Claude comments.
 * Persisted as a single boolean (`'1'` / `'0'`) — applies to every PR until
 * the user flips it again. */
const COMMENTS_VISIBLE_STORAGE_KEY = 'connor-review.commentsVisible.v1';

const MAX_PENDING_CONTEXT = 4;

export interface ChatRequest {
  context: ChatContext | null;
  message?: string;
  nonce: number;
}

/** ChatContext values are flat objects of primitives; a missing key equals undefined. */
function sameContext(a: ChatContext, b: ChatContext): boolean {
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  return [...new Set([...Object.keys(ra), ...Object.keys(rb)])].every((k) => ra[k] === rb[k]);
}

/** Attachments for the next chat send. The highlight snapshot has its own slot
 * (a new highlight replaces the old one); "Ask in chat" chips append, unless
 * the selection + chips are already full or the chip is already attached. */
function usePendingChatContext(prKey: string | null) {
  const [selection, setSelection] = useState<ChatContext[]>([]);
  const [selectionRange, setSelectionRange] = useState<Range | null>(null);
  const [chips, setChips] = useState<ChatContext[]>([]);
  const selectionCountRef = useRef(0);
  selectionCountRef.current = selection.length;
  const pendingContext = useMemo(
    () => [...selection, ...chips].slice(0, MAX_PENDING_CONTEXT),
    [selection, chips],
  );
  const setSelectionAttachment = useCallback((ctx: ChatContext[] | null, range?: Range) => {
    setSelection(ctx ?? []);
    setSelectionRange(ctx && ctx.length > 0 && range ? range : null);
  }, []);
  const appendChip = useCallback((ctx: ChatContext) => setChips((c) => {
    if (selectionCountRef.current + c.length >= MAX_PENDING_CONTEXT) return c;
    if (c.some((existing) => sameContext(existing, ctx))) return c;
    return [...c, ctx];
  }), []);
  const remove = useCallback((i: number) => {
    if (i < selection.length) {
      setSelection((s) => s.filter((_, j) => j !== i));
      setSelectionRange(null);
    } else setChips((c) => c.filter((_, j) => j !== i - selection.length));
  }, [selection.length]);
  const clear = useCallback(() => {
    setSelection((s) => (s.length ? [] : s));
    setSelectionRange(null);
    setChips((c) => (c.length ? [] : c));
  }, []);
  useEffect(() => { clear(); }, [prKey, clear]);
  /** Chip hover strengthens the page tint, but only for the selection slot. */
  const hover = useCallback((i: number | null) => {
    setChatSelectionHighlightStrong(i != null && i < selectionCountRef.current);
  }, []);
  return { pendingContext, setSelectionAttachment, appendChip, remove, clear, hover, selectionRange };
}

/** Material-design "refresh" icon. Defined inline using the EXACT same JSX
 * shape as CopyIcon / ChevronRightIcon in this codebase (numeric size prop,
 * 24×24 viewBox, single filled path) so it renders at the same fidelity. */
function RefreshIcon({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false">
      <path fill="currentColor" d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>
    </svg>
  );
}

/** Close "×" icon — Material/Heroicons-style stroked X. Symmetric within the
 * 24×24 viewBox so it centers cleanly inside the button (unlike the unicode
 * × character which sits visually low because of its baseline). */
function CloseIcon({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false">
      <path fill="currentColor" d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
    </svg>
  );
}

interface Props {
  current: Identity | null;
  prs: TrackedPR[];
  pendingReviewId: string | null;
  /** App-controlled counter — bump to force a fresh meta + diff fetch in the
   * drawer after a server-side mutation that may have changed the PR (e.g.
   * fix-CI push). Drawer-internal `reloadWithCatchup` is unaffected. */
  reloadNonce?: number;
  /** Latest CI / GH status from the auto-refreshing list — overrides drawer-fetched meta. */
  latestGhStatus?: GhStatus | null;
  latestCiStatus?: CiStatus;
  latestCiUrl?: string | null;
  viewedPaths: ViewedPaths;
  onViewedChange: (path: string, viewed: boolean) => void;
  onPendingReviewChange: (id: Identity, reviewId: string | null) => void;
  onMetaLoaded?: (id: Identity, meta: PullRequestMeta, fetchedAt: number) => void;
  onAdvance: (id: Identity, newStatus: PRStatus) => void;
  /** Move drawer to the previous PR in the list without changing status. */
  onNavigatePrev: () => void;
  /** Move drawer to the next PR in the list without changing status. */
  onNavigateNext: () => void;
  canNavigatePrev: boolean;
  canNavigateNext: boolean;
  /** Fire a toast notification (success/error/info). */
  onToast: (kind: ToastKind, message: string) => void;
  /** Reset a PR's local status — used to revert when a fire-and-forget API call fails. */
  onSetStatus: (id: Identity, status: PRStatus) => void;
  onClose: () => void;
  /** Current conflict-resolution entry for this PR (null when there's none). */
  conflictResolution: import('../hooks/useConflictResolutions.js').ConflictResolutionEntry | null;
  /** Fire / re-fire the resolve flow for the open PR. */
  onResolveConflicts: () => void;
  /** Clear the stored conflict-resolution entry (× on the card). */
  onDismissConflictResolution: () => void;
  /** Current "Fix failing CI" entry for this PR (null when there's none). */
  ciFix: import('../hooks/useCiFixes.js').CiFixEntry | null;
  /** Fire / re-fire the CI-fix flow for the open PR. */
  onFixCi: () => void;
  /** Clear the stored CI-fix entry. */
  onDismissCiFix: () => void;
  /** Rebase this PR onto its base branch. Runs the deterministic rebase
   *  route, letting Claude resolve any conflict rounds under strict
   *  guidance. Rendered as a footer button; parent controls whether the
   *  handler is wired at all (missing for local-branch entries). */
  onRebase?: () => void;
  /** True while the rebase is running — drives the footer button spinner. */
  rebaseRunning?: boolean;
  /** Click handler for the CI badge in the drawer header — opens the
   * per-check breakdown drawer. */
  onOpenCiChecks?: () => void;
  /** Most-recent tag-driven workflow run for this PR (any workflow id).
   *  null when no workflow has run against this PR. */
  workflowRun?: import('../lib/workflowTypes.js').WorkflowRun | null;
  /** Resolve a workflow id to its display label (so the run card can show
   *  "Check loaders" instead of "loaders-check"). */
  workflowLabelOf?: (workflowId: string) => string;
  /** Dismiss the stored workflow run entry (× on the card). */
  onDismissWorkflowRun?: (workflowId: string) => void;
  /** Conversational chat for this PR (column beside the diff). Owned at App level. */
  chat: PRChat | null;
  onChatAsk: (message: string, context?: ChatContext[]) => void;
  onChatStop: () => void;
  onChatRetry: () => void;
  onChatClear: () => void;
  /** Called whenever the chat becomes visible for a PR or a reply settles while
   * visible. Must be idempotent. */
  onChatMarkRead: () => void;
  /** A new nonce opens the chat, appends `context`, prefills `message`, and
   * focuses the composer. */
  chatRequest?: ChatRequest | null;
  /** Called once a `chatRequest` nonce has been applied, so the owner can drop
   * it and a remounted drawer doesn't replay it. */
  onChatRequestHandled?: (nonce: number) => void;
}

export function ReviewDrawer(props: Props) {
  const {
    current, prs, pendingReviewId, latestGhStatus, latestCiStatus, latestCiUrl, viewedPaths,
    onViewedChange, onPendingReviewChange, onMetaLoaded, onAdvance, onNavigatePrev, onNavigateNext,
    canNavigatePrev, canNavigateNext, onToast, onSetStatus, onClose,
    conflictResolution, onResolveConflicts, onDismissConflictResolution,
    ciFix, onFixCi, onDismissCiFix,
    onRebase, rebaseRunning,
    reloadNonce,
    onOpenCiChecks,
    workflowRun, workflowLabelOf, onDismissWorkflowRun,
    chat, onChatAsk, onChatStop, onChatRetry, onChatClear, onChatMarkRead,
    chatRequest, onChatRequestHandled,
  } = props;
  const { meta, diff, loading, error, reload, metaFetchedAt } = usePRDetails(current);
  // GitHub-style +N -M totals for the PR header. Memoised on diff identity
  // because computeDiffStats is a linear scan over the raw diff string.
  const diffStats = useMemo(() => computeDiffStats(diff), [diff]);
  // External reload: parent bumps `reloadNonce` after a server-side mutation
  // (e.g. fix-CI push) and we refetch meta + diff. Ignore the initial 0 so
  // we don't double-fetch on first render.
  const initialReloadNonceRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (initialReloadNonceRef.current === undefined) {
      initialReloadNonceRef.current = reloadNonce;
      return;
    }
    if (reloadNonce !== initialReloadNonceRef.current) {
      initialReloadNonceRef.current = reloadNonce;
      reload();
    }
  }, [reloadNonce, reload]);
  const [summary, setSummary] = useState('');
  // Show / hide all review + Claude comments in the drawer. Global preference
  // — flipping it in any PR carries through to every other PR and survives
  // page reloads via localStorage.
  const [commentsVisible, setCommentsVisible] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(COMMENTS_VISIBLE_STORAGE_KEY);
      // Default to visible when no preference is stored.
      return raw == null ? true : raw === '1';
    } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem(COMMENTS_VISIBLE_STORAGE_KEY, commentsVisible ? '1' : '0'); }
    catch { /* quota / non-browser env — preference falls back to in-memory only */ }
  }, [commentsVisible]);
  // The scrolling column (`.drawer-main`), not the <aside>.
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);

  const prKey = current ? `${current.owner}/${current.repo}#${current.number}` : null;
  // `chatLayout` widens the drawer as soon as it opens (even while loading) so
  // it doesn't jump from 70vw once meta lands; the panel itself needs meta.
  const chatLayout = current?.source !== 'local' && meta?.source !== 'local';
  const chatShown = chatLayout && !!meta && diff != null;
  const drawerClass = `drawer${chatLayout ? ' drawer-chat-open' : ''}`;
  const attachments = usePendingChatContext(prKey);
  // The tint needs a visible chip to dismiss it, so it only paints while the chat is shown.
  const selectionRange = attachments.selectionRange;
  useEffect(() => {
    if (!chatShown || !selectionRange) return;
    setChatSelectionHighlight(selectionRange);
    return () => setChatSelectionHighlight(null);
  }, [chatShown, selectionRange]);

  const { chatWidth, startChatResize, stopChatResize } = useChatWidth(asideRef);
  useEffect(() => {
    if (!chatShown) stopChatResize();
  }, [chatShown, stopChatResize]);

  // Latest callbacks via refs: App passes fresh closures every render, and
  // these must not retrigger the effects below.
  const onChatMarkReadRef = useRef(onChatMarkRead);
  onChatMarkReadRef.current = onChatMarkRead;

  const lastAiTurn = chat ? [...chat.turns].reverse().find((t) => t.role === 'ai') : undefined;
  const settledReplyTs = lastAiTurn && !lastAiTurn.status ? lastAiTurn.ts : null;
  useEffect(() => {
    if (chatShown) onChatMarkReadRef.current();
  }, [prKey, chatShown, settledReplyTs]);

  const [focusSignal, setFocusSignal] = useState(0);
  const [draftSignal, setDraftSignal] = useState<{ text: string; nonce: number } | undefined>(undefined);
  // A chatRequest may arrive before the panel is mounted (meta still loading);
  // prefill + focus are applied once it is.
  const [pendingRequest, setPendingRequest] = useState<{ message?: string } | null>(null);
  // Dropped on PR change during render, not in an effect: the consuming effect
  // below would otherwise apply it to the new PR's composer in the same commit.
  const [pendingRequestPr, setPendingRequestPr] = useState(prKey);
  if (pendingRequestPr !== prKey) {
    setPendingRequestPr(prKey);
    setPendingRequest(null);
  }
  const askInChat = useCallback((context: ChatContext | null, message?: string) => {
    if (context) attachments.appendChip(context);
    setPendingRequest({ message });
  }, [attachments.appendChip]);
  const onChatRequestHandledRef = useRef(onChatRequestHandled);
  onChatRequestHandledRef.current = onChatRequestHandled;
  const handledRequestNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!chatRequest || chatRequest.nonce === handledRequestNonce.current) return;
    handledRequestNonce.current = chatRequest.nonce;
    askInChat(chatRequest.context, chatRequest.message);
    onChatRequestHandledRef.current?.(chatRequest.nonce);
  }, [chatRequest, askInChat]);
  useEffect(() => {
    if (!pendingRequest || !chatShown) return;
    const { message } = pendingRequest;
    if (message != null) setDraftSignal((d) => ({ text: message, nonce: (d?.nonce ?? 0) + 1 }));
    setFocusSignal((n) => n + 1);
    setPendingRequest(null);
  }, [pendingRequest, chatShown]);

  // Highlighting in the main column attaches the selection to the next send.
  const changeIndexRef = useRef(new Map<string, ChangeIndex>());
  const onChangeIndex = useCallback((path: string, index: ChangeIndex | null) => {
    if (index) changeIndexRef.current.set(path, index);
    else changeIndexRef.current.delete(path);
  }, []);
  const lookupChange = useCallback<ChangeLookup>(
    (path, key) => changeIndexRef.current.get(path)?.get(key) ?? null,
    [],
  );
  const focusChatForSelection = useCallback(() => {
    setPendingRequest({});
  }, []);
  useSelectionAttachment(drawerRef, attachments.setSelectionAttachment, focusChatForSelection, lookupChange);

  const sendChat = (message: string) => {
    onChatAsk(message, attachments.pendingContext);
    attachments.clear();
  };

  /** Fire `reload()` now, then again ~2s later. GitHub's GraphQL has
   * read-after-write eventual consistency — sometimes the just-created review
   * thread isn't in the next meta fetch even though the mutation succeeded.
   * The second pass catches that case so the user doesn't have to manually
   * click refresh. The fetch already passes `fresh: true` so the server cache
   * is bypassed. */
  const reloadWithCatchup = useCallback(() => {
    reload();
    const t = setTimeout(() => reload(), 2000);
    return () => clearTimeout(t);
  }, [reload]);

  useNextPRPrefetch({ current, prs });

  // When the drawer's PR changes (after Approve / Reviewed / nav arrows), reset
  // the scroll position so the new diff opens at the top instead of inheriting
  // the previous PR's scroll. The comments-visible toggle is intentionally NOT
  // reset here — it's a global preference (see COMMENTS_VISIBLE_STORAGE_KEY).
  useEffect(() => {
    if (drawerRef.current) drawerRef.current.scrollTop = 0;
  }, [current?.owner, current?.repo, current?.number]);

  // Reset summary draft when switching PRs.
  // (Per-PR persistence of summary across drawer close/reopen is intentional and lives in App.)

  const commitStandaloneComment = useCallback(async (c: StagedInlineComment) => {
    if (!current) return;
    // GitHub's data model attaches every inline comment to a review. To match what the
    // github.com "Comment" button does, submit a one-shot review with event=COMMENT
    // containing only this thread — published immediately, no pending review involved.
    await api.createReview(current.owner, current.repo, current.number, {
      event: 'COMMENT',
      threads: [c],
    });
    // Visible-feedback event → run auto-label rules. Best-effort, never throws.
    void maybeAutoLabelOnReview(current, meta?.authorLogin, { onToast });
    reloadWithCatchup();
  }, [current, reloadWithCatchup, meta?.authorLogin, onToast]);

  const addToReview = useCallback(async (c: StagedInlineComment) => {
    if (!current) return;
    if (pendingReviewId) {
      await api.createThread(current.owner, current.repo, current.number, { ...c, pullRequestReviewId: pendingReviewId });
    } else {
      const review = await api.createReview(current.owner, current.repo, current.number, {
        event: 'PENDING',
        threads: [c],
      });
      onPendingReviewChange(current, review.id);
    }
    reloadWithCatchup();
  }, [current, pendingReviewId, onPendingReviewChange, reloadWithCatchup]);

  const reply = useCallback(async (threadId: string, body: string) => {
    if (!current) return;
    await api.replyToThread(current.owner, current.repo, current.number, threadId, body);
    // Visible-feedback event → run auto-label rules.
    void maybeAutoLabelOnReview(current, meta?.authorLogin, { onToast });
    reloadWithCatchup();
  }, [current, reloadWithCatchup, meta?.authorLogin, onToast]);

  const markReady = useCallback(async () => {
    if (!current) return;
    const prRef = `${current.owner}/${current.repo}#${current.number}`;
    try {
      await api.markReadyForReview(current.owner, current.repo, current.number);
      // Apply the configured label transitions for this workflow event. Both
      // operations are best-effort — a label failure shouldn't undo the
      // draft→ready flip (which has no easy revert anyway).
      const addLabels = APP_CONFIG.markReadyAddLabels ?? [];
      const removeLabels = APP_CONFIG.markReadyRemoveLabels ?? [];
      const labelOps: Array<Promise<unknown>> = [];
      if (addLabels.length > 0) {
        labelOps.push(api.addLabels(current.owner, current.repo, current.number, addLabels, { mode: 'add' }));
      }
      for (const name of removeLabels) {
        labelOps.push(api.removeLabel(current.owner, current.repo, current.number, name));
      }
      if (labelOps.length > 0) {
        const results = await Promise.allSettled(labelOps);
        const failed = results.filter((r) => r.status === 'rejected');
        if (failed.length > 0) {
          onToast('info', `Marked ${prRef} ready, but ${failed.length} label change(s) failed — see console.`);
          // eslint-disable-next-line no-console
          for (const r of failed) console.warn('markReady label op failed:', r);
        } else {
          onToast('success', `Marked ${prRef} ready for review`);
        }
      } else {
        onToast('success', `Marked ${prRef} ready for review`);
      }
      reloadWithCatchup();
    } catch (e) {
      onToast('error', `Failed to mark ${prRef} ready for review: ${(e as Error).message}`);
    }
  }, [current, onToast, reloadWithCatchup]);

  /** Close the PR on GitHub. Gated by a native confirm() since this is a
   * destructive action (though reversible — GitHub keeps closed PRs around
   * and they can be reopened). reloadWithCatchup picks up the new state. */
  const closePR = useCallback(async () => {
    if (!current) return;
    const prRef = `${current.owner}/${current.repo}#${current.number}`;
    if (typeof window !== 'undefined' && !window.confirm(`Close ${prRef} without merging? It can be reopened on GitHub.`)) {
      return;
    }
    try {
      await api.closePR(current.owner, current.repo, current.number);
      onToast('success', `Closed ${prRef}`);
      reloadWithCatchup();
    } catch (e) {
      onToast('error', `Failed to close ${prRef}: ${(e as Error).message}`);
    }
  }, [current, onToast, reloadWithCatchup]);

  // Optimistic override for the merge-when-ready footer button. When the user
  // clicks the toggle we flip the visual immediately (and assume an approved PR
  // will land in the merge queue), then `reloadWithCatchup` re-fetches meta and
  // the override clears once the fresh truth is in. `null` = no override, defer
  // to whatever the latest meta says.
  const [optimisticAutoMerge, setOptimisticAutoMerge] = useState<{ autoMergeEnabled: boolean; mergeQueueQueued: boolean } | null>(null);

  const toggleAutoMerge = useCallback(async () => {
    if (!current || !meta) return;
    const prRef = `${current.owner}/${current.repo}#${current.number}`;
    const isTrunk = (APP_CONFIG.trunkMergeRepos ?? []).includes(current.repo);
    // For Trunk repos the truth source is the Trunk CI check via
    // `meta.trunkInQueue`. Fall through to the optimistic flag if it's set
    // (handles the brief window between a click and Trunk's check appearing).
    const enabled = isTrunk
      ? (optimisticAutoMerge?.autoMergeEnabled ?? !!meta.trunkInQueue)
      : !!meta.autoMergeRequest;
    const isApproved = (meta.reviewDecision ?? null) === 'APPROVED';
    // Optimistic flip: enabling an approved PR → assume the queue picks it up.
    setOptimisticAutoMerge(enabled
      ? { autoMergeEnabled: false, mergeQueueQueued: false }
      : { autoMergeEnabled: true, mergeQueueQueued: isApproved });
    try {
      if (isTrunk) {
        await api.trunkMerge(current.owner, current.repo, current.number, {
          action: enabled ? 'cancel' : 'enable',
        });
        onToast('success', enabled
          ? `Posted /trunk cancel on ${prRef}`
          : `Posted /trunk merge on ${prRef} — Trunk will manage the queue from here`);
        // Skip reloadWithCatchup: GitHub doesn't reflect Trunk state, so the
        // refetch would just clear our optimistic flag.
        return;
      }
      if (enabled) {
        await api.disableAutoMerge(current.owner, current.repo, current.number);
        onToast('success', `Cancelled merge-when-ready for ${prRef}`);
      } else {
        const res = await api.enableAutoMerge(current.owner, current.repo, current.number);
        onToast('success', res.merged ? `Merged ${prRef}` : `Merge when ready enabled for ${prRef}`);
      }
      reloadWithCatchup();
    } catch (e) {
      // Revert the optimistic visual; surface the failure.
      setOptimisticAutoMerge(null);
      onToast('error', isTrunk
        ? `Failed to post Trunk comment for ${prRef}: ${(e as Error).message}`
        : `Failed to toggle merge when ready for ${prRef}: ${(e as Error).message}`);
    }
  }, [current, meta, onToast, reloadWithCatchup, optimisticAutoMerge]);

  // Clear the optimistic override once a fresh meta arrives whose state agrees
  // with what we optimistically flipped to — or after ~3s as a hard fallback
  // for the eventual-consistency case where GitHub hasn't reflected the queue
  // entry yet but our amber state is the truth on the wire.
  //
  // For Trunk-managed repos the truth source is `meta.trunkInQueue` (a CI
  // check), not `meta.autoMergeRequest`. The optimistic state clears as soon
  // as the Trunk check appears / disappears to match what the user clicked.
  useEffect(() => {
    if (!optimisticAutoMerge || !meta || !current) return;
    const isTrunk = (APP_CONFIG.trunkMergeRepos ?? []).includes(current.repo);
    const truthEnabled = isTrunk ? !!meta.trunkInQueue : (meta.autoMergeRequest != null);
    if (truthEnabled === optimisticAutoMerge.autoMergeEnabled) {
      setOptimisticAutoMerge(null);
      return;
    }
    // For Trunk we wait longer (15s) because the queue check can take a beat
    // to register after `/trunk merge` is posted. For GitHub auto-merge the
    // existing 3s was fine.
    const t = setTimeout(() => setOptimisticAutoMerge(null), isTrunk ? 15000 : 3000);
    return () => clearTimeout(t);
  }, [meta?.autoMergeRequest, meta?.mergeQueueEntry, meta?.trunkInQueue, optimisticAutoMerge, current]);

  // eslint-disable-next-line react-hooks/rules-of-hooks
  useEffect(() => {
    if (!current) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, onClose]);

  // Push fresh meta back to the App so the PR row's ghStatus stays in sync.
  // The fetched-at timestamp lets the App gate the patch — if the list
  // auto-refresh already pulled newer data, the drawer's meta won't
  // overwrite it.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useEffect(() => {
    if (current && meta && onMetaLoaded) onMetaLoaded(current, meta, metaFetchedAt ?? Date.now());
  }, [current?.owner, current?.repo, current?.number, meta?.headSha, metaFetchedAt]);

  // Above the early returns below: hooks must run on every render.
  const dangerFailing = !!meta && meta.source !== 'local' && (meta.ciContexts ?? []).some((c) => c.isFailure && /^danger\b/i.test(c.name));
  const dangerRefs = useMemo(
    () => (dangerFailing && current ? [{ owner: current.owner, repo: current.repo, number: current.number }] : []),
    [dangerFailing, current?.owner, current?.repo, current?.number], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const dangerApprovals = useDangerApprovals(dangerRefs);
  const dangerApproval = current ? dangerApprovals[dangerKey(current)] : undefined;
  if (!current) return null;
  // First-fetch states. On reloads of an already-loaded PR (posting a comment etc.)
  // we keep the previous meta + diff rendered so the user's scroll/thought process
  // isn't interrupted.
  //
  // If a first fetch fails (e.g. branch removed locally, server can't read the path),
  // surface the error here — otherwise the drawer would sit on "Loading…" forever.
  if (!meta || diff == null) {
    if (error) {
      return (
        <>
          <div className="drawer-backdrop" onClick={onClose} aria-hidden="true" />
          <aside className={drawerClass}>
            {!chatShown && (
          <button type="button" className="drawer-close" onClick={onClose} aria-label="Close drawer">
            <CloseIcon size={18} />
          </button>
        )}
            <div className="drawer-error">
              <h3>Couldn't load this PR</h3>
              <p className="drawer-error-message">{error.message}</p>
              <div className="drawer-error-actions">
                <button type="button" onClick={reload}>Retry</button>
                <button type="button" onClick={onClose}>Close</button>
              </div>
            </div>
          </aside>
        </>
      );
    }
    return (
      <>
        <div className="drawer-backdrop" onClick={onClose} aria-hidden="true" />
        <aside className={drawerClass}>
          {!chatShown && (
          <button type="button" className="drawer-close" onClick={onClose} aria-label="Close drawer">
            <CloseIcon size={18} />
          </button>
        )}
          <div className="drawer-loading" role="status" aria-live="polite">
            <ShaderLoader label="Loading diff" />
            <span className="drawer-loading-label">Loading diff…</span>
          </div>
        </aside>
      </>
    );
  }

  const canSubmit = meta.state === 'OPEN';
  // GitHub disallows self-approval; hide the Approve button on PRs
  // the viewer authored. myPRsAuthor is the source of truth for
  // "who is the viewer" everywhere else in this app. Kept independent
  // of canSubmit so a merged/closed self-PR still hides Approve
  // rather than showing a disabled button.
  const canApprove = !APP_CONFIG.myPRsAuthor || meta.authorLogin !== APP_CONFIG.myPRsAuthor;
  // Mirrors the server, which lets chat edit and push only on the gh user's own open PRs.
  const isOwnPR = !!APP_CONFIG.myPRsAuthor && meta.authorLogin?.toLowerCase() === APP_CONFIG.myPRsAuthor.toLowerCase() && meta.state === 'OPEN';
  const canNext = true;

  const submitReview = (event: ReviewEvent) => {
    // Snapshot the data we need, then advance immediately so the user moves to
    // the next PR without waiting on the network. The API call runs in the
    // background and toasts success/failure.
    const target: Identity = { owner: current.owner, repo: current.repo, number: current.number };
    const body = summary || undefined;
    const reviewIdForSubmit = pendingReviewId;
    const newStatus: PRStatus = event === 'APPROVE' ? 'approved' : 'reviewed';

    setSummary('');
    if (reviewIdForSubmit) onPendingReviewChange(target, null);
    onAdvance(target, newStatus);

    const pastTenseVerb = event === 'APPROVE' ? 'Approved' : event === 'REQUEST_CHANGES' ? 'Requested changes on' : 'Commented on';
    // Base-form verb for the "Failed to ..." error path. Lowercasing the past-tense
    // verb produces "Failed to commented on" which is ungrammatical.
    const baseVerb = event === 'APPROVE' ? 'approve' : event === 'REQUEST_CHANGES' ? 'request changes on' : 'comment on';
    const prRef = `${target.owner}/${target.repo}#${target.number}`;

    (async () => {
      try {
        if (reviewIdForSubmit) {
          await api.submitPendingReview(target.owner, target.repo, target.number, reviewIdForSubmit, { event, body });
        } else {
          await api.createReview(target.owner, target.repo, target.number, { event, body });
        }
        onToast(event === 'APPROVE' ? 'approved' : 'success', `${pastTenseVerb} ${prRef}`);
        // Auto-label rules fire on actual feedback events only. APPROVE is not
        // "comments left" — it's the opposite — so we skip the rule there. The
        // standalone-comment + thread-reply paths above always trigger, since
        // those are always real comments.
        if (event !== 'APPROVE') {
          void maybeAutoLabelOnReview(target, meta.authorLogin, { onToast });
        }
      } catch (e) {
        // Revert the local status so the PR stays in the queue for retry.
        onSetStatus(target, 'untouched');
        // If we cleared a pending review id optimistically, restore it.
        if (reviewIdForSubmit) onPendingReviewChange(target, reviewIdForSubmit);
        onToast('error', `Failed to ${baseVerb} ${prRef}: ${(e as Error).message}`);
      }
    })();
  };

  const doNext = () => onAdvance(current, 'reviewed');

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className={`${drawerClass} review-drawer`}
        aria-label="Review drawer"
        ref={asideRef}
        style={chatShown ? ({ '--chat-w': `min(${chatWidth}px, calc((100vw - 48px) / 2))` } as CSSProperties) : undefined}
      >
      <div className="drawer-main" ref={drawerRef}>
        {!chatShown && (
          <button type="button" className="drawer-close" onClick={onClose} aria-label="Close drawer">
            <CloseIcon size={18} />
          </button>
        )}
        <button
          type="button"
          className={`drawer-refresh${chatShown ? ' drawer-refresh-corner' : ''}`}
          onClick={() => reload()}
          disabled={loading}
          aria-label="Refresh this PR's diff + threads"
          title="Refresh this PR's diff + threads"
        >
          {loading ? (
            <span className="loading-spinner drawer-refresh-spinner" aria-hidden="true" />
          ) : (
            <RefreshIcon size={18} />
          )}
        </button>
      {/* Local-branch entries have no GitHub server-of-record for reviews/comments,
          so all review-action surfaces (summary list, conversations, footer
          publish buttons, inline comment composer) are hidden. The diff itself
          + file list + nav stay because that's what the user actually wants. */}
      <PRHeader
        meta={meta}
        latestGhStatus={latestGhStatus}
        latestCiStatus={latestCiStatus}
        latestCiUrl={latestCiUrl}
        conflictState={conflictResolution?.kind === 'running' ? 'running'
          : conflictResolution?.kind === 'failed' ? 'failed'
          : 'idle'}
        onResolveConflicts={meta.source === 'local' ? undefined : onResolveConflicts}
        diffStats={diffStats}
        onOpenCiChecks={meta.source === 'local' ? undefined : onOpenCiChecks}
        dangerApproval={meta.source === 'local' ? undefined : dangerApproval}
      />
      {meta.source !== 'local' && dangerApproval && <DangerApprovalBanner approval={dangerApproval} prTitle={meta.title} prUrl={meta.url} />}
      {meta.source !== 'local' && <PRDescription bodyHtml={meta.bodyHtml} />}
      {/* The two Claude-driven fix-status cards sit immediately below the PR
          description so they're impossible to miss when something needs the
          user's attention (running / failed / pushed). Review history +
          Claude chat live below them. */}
      {meta.source !== 'local' && conflictResolution && (
        <ConflictResolutionCard
          entry={conflictResolution}
          onRetry={onResolveConflicts}
          onDismiss={onDismissConflictResolution}
        />
      )}
      {meta.source !== 'local' && ciFix && (
        <CiFixCard
          entry={ciFix}
          onRetry={onFixCi}
          onDismiss={onDismissCiFix}
        />
      )}
      {/* Tag-driven workflow run card. Renders the most-recent run for
          this PR (any workflow id). Dismiss strips the entry from the
          store; the next run replaces it. */}
      {meta.source !== 'local' && workflowRun && onDismissWorkflowRun && (
        <WorkflowRunCard
          workflowLabel={workflowLabelOf ? workflowLabelOf(workflowRun.workflowId) : workflowRun.workflowId}
          run={workflowRun}
          onDismiss={() => onDismissWorkflowRun(workflowRun.workflowId)}
        />
      )}
      {meta.source !== 'local' && <ReviewSummaryList reviews={meta.reviews ?? []} comments={meta.comments ?? []} />}
      {meta.source !== 'local' && commentsVisible && (
        <ConversationsList
          threads={meta.reviewThreads}
          onReply={reply}
          onAskInChat={askInChat}
        />
      )}
      <DiffViewer
        diff={diff}
        threads={(meta.source === 'local' || !commentsVisible) ? [] : meta.reviewThreads}
        hasPendingReview={meta.source !== 'local' && pendingReviewId != null}
        pr={{
          owner: current.owner,
          repo: current.repo,
          number: current.number,
          baseRef: meta.baseRefName,
          source: meta.source ?? 'github',
          localPath: current.localPath,
        }}
        viewedPaths={viewedPaths}
        onViewedChange={onViewedChange}
        onCommitComment={meta.source === 'local' ? noopAsync : commitStandaloneComment}
        onAddToReview={meta.source === 'local' ? noopAsync : addToReview}
        onReply={meta.source === 'local' ? noopReply : reply}
        commentsEnabled={meta.source !== 'local'}
        onAskInChat={meta.source === 'local' ? undefined : askInChat}
        onChangeIndex={onChangeIndex}
      />
      {meta.source === 'local' ? (
        <LocalReviewFooter
          onReviewed={doNext}
          onPrev={onNavigatePrev}
          onNextPR={onNavigateNext}
          canReviewed={canNext}
          canPrev={canNavigatePrev && canNext}
          canNextPR={canNavigateNext && canNext}
        />
      ) : (
        <ReviewFooter
          summary={summary}
          onSummaryChange={setSummary}
          onSubmit={submitReview}
          onReviewed={doNext}
          onPrev={onNavigatePrev}
          onNextPR={onNavigateNext}
          canSubmit={canSubmit}
          canApprove={canApprove}
          canReviewed={canNext}
          canPrev={canNavigatePrev && canNext}
          canNextPR={canNavigateNext && canNext}
          finishLabel={pendingReviewId ? 'Finish your review' : null}
          onMarkReady={meta.isDraft ? markReady : undefined}
          onClosePR={meta.state === 'OPEN' && !meta.merged ? closePR : undefined}
          // Show the auto-merge toggle when GitHub says the viewer can use it
          // OR when auto-merge is already enabled (so they can cancel it).
          // The viewer ≈ the configured myPRsAuthor for normal users; we use
          // GitHub's own viewerCanEnableAutoMerge so we don't have to track
          // permission ourselves.
          onToggleAutoMerge={(
            (meta.viewerCanEnableAutoMerge || !!meta.autoMergeRequest || !!meta.mergeQueueEntry || (APP_CONFIG.trunkMergeRepos ?? []).includes(current.repo))
            && meta.state === 'OPEN' && !meta.merged
          ) ? toggleAutoMerge : undefined}
          autoMergeEnabled={optimisticAutoMerge?.autoMergeEnabled ?? (!!meta.autoMergeRequest || !!meta.trunkInQueue)}
          mergeQueueQueued={optimisticAutoMerge?.mergeQueueQueued ?? (!!meta.mergeQueueEntry || !!meta.trunkInQueue)}
          commentsVisible={commentsVisible}
          onToggleComments={() => setCommentsVisible((v) => !v)}
          onFixCi={(() => {
            const failing = (meta.ciContexts ?? []).filter((c) => c.isFailure);
            // Only expose the button when CI is actually red — otherwise it's
            // a no-op surface that confuses people. Server still validates,
            // but this keeps the button out of sight on green PRs.
            return failing.length > 0 ? onFixCi : undefined;
          })()}
          ciFixRunning={ciFix?.kind === 'running'}
          failingCheckCount={(meta.ciContexts ?? []).filter((c) => c.isFailure).length}
          onRebase={onRebase}
          rebaseRunning={!!rebaseRunning}
        />
      )}
      {error && <ErrorToast message={error.message} onDismiss={() => { /* user can reload */ }} />}
      </div>
      {chatShown && (
        <div className="drawer-chat">
          <div
            className="drawer-chat-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize chat"
            aria-valuenow={chatWidth}
            aria-valuemin={CHAT_MIN_W}
            onMouseDown={startChatResize}
          />
          <PRChatPanel
            key={prKey}
            chat={chat}
            onSend={sendChat}
            onStop={onChatStop}
            onRetry={onChatRetry}
            onClear={onChatClear}
            onClose={onClose}
            pendingContext={attachments.pendingContext}
            onRemovePendingContext={attachments.remove}
            onHoverPendingContext={attachments.hover}
            focusSignal={focusSignal}
            draftSignal={draftSignal}
            {...(isOwnPR ? {
              emptyState: 'Ask about this PR or ask for a change. Claude works in a checkout of this PR\'s branch and can commit and push to it.',
              placeholder: 'Ask about or change this PR… (Enter to send · Shift+Enter for newline)',
            } : {})}
          />
        </div>
      )}
      </aside>
    </>
  );
}
