import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AddPRBar } from './components/AddPRBar.js';
import { PRList } from './components/PRList.js';
import { type FilterMode } from './components/FilterToggle.js';
import { ReviewDrawer, type ChatRequest } from './components/ReviewDrawer.js';
import { AuthRequiredBanner } from './components/AuthRequiredBanner.js';
import { ErrorToast } from './components/ErrorToast.js';
import { Tabs, type TabId } from './components/Tabs.js';
import { WorkersTab } from './components/WorkersTab.js';
import { useWorkers } from './hooks/useWorkers.js';
import { BulkActionsBar } from './components/BulkActionsBar.js';
import { MemberFilter } from './components/MemberFilter.js';
import { TagFilter } from './components/TagFilter.js';
import { NONE_TAG, effectiveTags } from './lib/extractTags.js';
import { ShaderConstellation } from './components/ShaderConstellation.js';
import { CalendarAgenda } from './components/CalendarAgenda.js';
import { EventDrawer } from './components/EventDrawer.js';
import { NextMeetingFab } from './components/NextMeetingFab.js';
import { useCalendarEvents } from './hooks/useCalendarEvents.js';
import { useHiddenAgendaEvents } from './hooks/useHiddenAgendaEvents.js';
import { filterVisible, hideKeyOf } from './lib/agendaHide.js';
import type { CalendarEvent } from './types.js';
import { OncallStateFilter, type OncallState } from './components/OncallStateFilter.js';
import { NotesFab } from './components/NotesFab.js';
import { Issues2Tab } from './components/Issues2Tab.js';
import { IssueWorkspace } from './components/IssueWorkspace.js';
import { CiChecksDrawer } from './components/CiChecksDrawer.js';
import { ToastStack } from './components/ToastStack.js';
import { useToasts } from './hooks/useToasts.js';
import { useTrackedPRs } from './hooks/useTrackedPRs.js';
import { usePRChat, ISSUE_CHAT_STORAGE_KEY } from './hooks/usePRChat.js';
import { useConflictResolutions } from './hooks/useConflictResolutions.js';
import { useCiFixes } from './hooks/useCiFixes.js';
import { useWorkflowRuns } from './hooks/useWorkflowRuns.js';
import { useUserWorkflows } from './hooks/useUserWorkflows.js';
import { runWorkflow, prToWorkflowPr } from './lib/runWorkflow.js';
import { userWorkflowToPr } from './lib/userWorkflowToPr.js';
import { WorkflowsManager } from './components/WorkflowsManager.js';
import type { PrWorkflow } from './lib/workflowTypes.js';
import { MentionsProvider } from './contexts/MentionsContext.js';
import { useTeamPRs } from './hooks/useTeamPRs.js';
import { useLabeledPRs } from './hooks/useLabeledPRs.js';
import { useAuthoredPRs } from './hooks/useAuthoredPRs.js';
import { useViewedPaths } from './hooks/useViewedPaths.js';
import { nextUntouchedAfter } from './hooks/useNextPRPrefetch.js';
import { api, ApiCallError, type PrRef } from './lib/api.js';
import { computeGhStatus } from './lib/ghStatus.js';
import { APP_CONFIG } from './config.js';
import type { PRStatus, PullRequestMeta, TrackedPR } from './types.js';

interface Identity {
  owner: string;
  repo: string;
  number: number;
  /** Local-branch entries only; nothing in the UI creates them now. */
  source?: 'github' | 'local';
  branch?: string;
  localPath?: string;
  localRepo?: string;
}
function same(a: Identity, b: Identity) { return a.owner === b.owner && a.repo === b.repo && a.number === b.number; }
function prKey(id: Identity) { return `${id.owner}/${id.repo}#${id.number}`; }

/** "Ask AI about these failures" attaches the failure text as CI context. */
const CI_EXCERPT_MAX = 4000;
const CI_CHAT_MESSAGE = "What's causing these CI failures?";

/**
 * Friendlier message when the API error is a rate-limit response from GitHub.
 * Otherwise just returns the raw API message.
 */
function describeApiError(err: ApiCallError, what: string): string {
  if (err.code === 'RATE_LIMITED' || err.status === 429) {
    return `${what}: hit GitHub's rate limit. Auto-refresh paused for 10 minutes; manual refresh still works.`;
  }
  // GitHub's GraphQL backend returns 504 when our search query is too heavy
  // for it to compute in time — common for large team PR lists. The raw `gh`
  // CLI message is unactionable; rephrase to something the user can do
  // something about.
  if (/\bHTTP 504\b/i.test(err.message) || /couldn't respond to your request in time/i.test(err.message)) {
    return `${what}: GitHub timed out (HTTP 504) — this query is heavy on their backend. The list will retry on the next auto-refresh; you can also hit Refresh manually.`;
  }
  return `${what}: ${err.message}`;
}

/** Constellation of shader orbs scattered around the title text. Positions
 * are fixed (so the layout is stable); sizes and time offsets are random
 * per page load so the orbs don't pulse in unison. 12 orbs stays well
 * under the typical 16-WebGL-context-per-origin browser cap and leaves
 * room for the drawer-loading shader to spin up too. */
const TITLE_STAR_POSITIONS = [
  { top: '12%', left: '4%' },  { top: '78%', left: '6%' },
  { top: '90%', left: '14%' }, { top: '20%', left: '20%' },
  { top: '88%', left: '34%' }, { top: '14%', left: '50%' },
  { top: '58%', left: '62%' }, { top: '86%', left: '74%' },
  { top: '30%', left: '82%' }, { top: '72%', left: '90%' },
  { top: '16%', left: '94%' }, { top: '92%', left: '98%' },
] as const;

export function App() {
  const [titleStars] = useState(() => TITLE_STAR_POSITIONS.map((pos) => ({
    top: pos.top,
    left: pos.left,
    // 16–32px orbs at varying sizes for depth-of-field feel
    size: 16 + Math.floor(Math.random() * 17),
    // 0–20s offset desynchronises the color cycle + circle wobble
    offset: Math.random() * 20,
    // Random static rotation in radians — each orb's directional wobble
    // pattern sits at a different angle. No spin, just orientation.
    rotation: Math.random() * Math.PI * 2,
  })));
  const myPRs = useTrackedPRs();
  // Auto-fetch team PRs on app launch and every 5 minutes while the tab is visible.
  // The paginated search can hit GraphQL multiple times per refresh once the team
  // has >100 open PRs, so we keep the interval generous to stay well under the
  // secondary rate limit. The server-side 30s TTL cache absorbs racing refreshes
  // and manual Refresh always bypasses it.
  const teamPRs = useTeamPRs({
    autoRefreshMs: 5 * 60 * 1000,
    repo: APP_CONFIG.teamRepo,
    path: APP_CONFIG.teamYmlPath,
  });
  const minePRs = useAuthoredPRs(APP_CONFIG.myPRsAuthor, { autoRefreshMs: 5 * 60 * 1000 });
  // Separate tracked-PR bucket scoped to the My PRs tab — PRs the user pastes
  // here are kept distinct from the Added PRs tab.
  const mineAddedPRs = useTrackedPRs({ storageKey: 'connor-review.mineAddedPRs.v1' });
  const oncallPRs = useLabeledPRs(APP_CONFIG.oncallLabel);
  // Fallback repo for bare `#N` refs in the paste bar. Split the
  // `owner/repo` string from `APP_CONFIG.teamRepo` (e.g. `acme/monorepo`
  // → `{ owner: 'acme', repo: 'monorepo' }`). Undefined when teamRepo
  // isn't configured — the parser then just skips bare refs.
  const pasteDefaultRepo = useMemo(() => {
    const slug = APP_CONFIG.teamRepo ?? '';
    const [owner, repo] = slug.split('/');
    return owner && repo ? { owner, repo } : undefined;
  }, []);
  // Candidate repos surfaced in the paste bar's "Bare refs → [repo ▼]"
  // dropdown when a message uses bare `#N` refs without naming a repo.
  // Combines the teamRepo owner with each `freshEyesRepos` short name;
  // the picker also always includes the current defaultRepo so the
  // active choice is visible even when it wasn't in the config list.
  const pasteRepoCandidates = useMemo(() => {
    const ownerSlug = pasteDefaultRepo?.owner ?? APP_CONFIG.teamRepo.split('/')[0];
    if (!ownerSlug) return [];
    return (APP_CONFIG.freshEyesRepos ?? []).map((repo) => ({ owner: ownerSlug, repo }));
  }, [pasteDefaultRepo]);
  const [tab, setTab] = useState<TabId>('my');
  const workers = useWorkers(tab === 'workers' ? 2000 : 15000);
  const calendar = useCalendarEvents();
  const hiddenAgenda = useHiddenAgendaEvents();
  // Everything downstream of Calendar (agenda timeline, next-meeting FAB)
  // sees only non-hidden events; hidden ones are still in `calendar.events`
  // so the "N hidden — restore" affordance can still enumerate them.
  const visibleEvents = useMemo(
    () => filterVisible(calendar.events, hiddenAgenda.hidden),
    [calendar.events, hiddenAgenda.hidden],
  );
  const [currentEvent, setCurrentEvent] = useState<CalendarEvent | null>(null);
  // Locked to 'all' — the toggle UI was removed. Existing PRList +
  // advance plumbing still reads `mode`; useState keeps the type wide
  // enough that the existing 'untouched-only' branches typecheck even
  // though we never set them.
  const [mode] = useState<FilterMode>('all');
  const [current, setCurrent] = useState<Identity | null>(null);
  // PR whose CI-checks breakdown drawer is open. Set when the user clicks a
  // CiBadge anywhere (row or drawer header). Independent from the PR drawer
  // so a CI-checks click on a row doesn't dismiss the open PR drawer.
  const [ciChecksTarget, setCiChecksTarget] = useState<{ owner: string; repo: string; number: number } | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [pendingReviews, setPendingReviews] = useState<Record<string, string>>({});
  const viewedPaths = useViewedPaths();
  const { toasts, addToast, dismissToast } = useToasts();
  // Per-PR Claude chat lives at App level so it survives drawer close + PR nav.
  // `isViewing` reads through a ref so a reply that settles later sees the
  // drawer's current PR; replies that land off-screen toast.
  const chatViewRef = useRef({ current });
  chatViewRef.current = { current };
  const prChat = usePRChat({
    // Resolve a local checkout from `localRepos` (keyed by short repo name) so
    // Claude can grep the actual repo.
    repoPathFor: (repo) => APP_CONFIG.localRepos?.[repo],
    isViewing: (t) => {
      const v = chatViewRef.current;
      return !!v.current && same(v.current, t) && v.current.source !== 'local';
    },
    onReplyWhileAway: (t) => {
      addToast('info', `Claude answered on ${prKey(t)} — reopen to see it`);
    },
  });
  // Tracker open full-screen in the issue workspace (Issues tab). The PR
  // drawer opens on top of it when a PR ref is clicked.
  const [currentTracker, setCurrentTracker] = useState<{ root: PrRef; selected?: PrRef } | null>(null);
  // Issue chat mirrors prChat with its own store and the issues route family.
  const issueChatViewRef = useRef<PrRef | null>(null);
  const issueChat = usePRChat({
    repoPathFor: (repo) => APP_CONFIG.localRepos?.[repo],
    isViewing: (t) => {
      const v = issueChatViewRef.current;
      return !!v && same(v, t);
    },
    onReplyWhileAway: (t) => {
      addToast('info', `Claude answered on ${prKey(t)} — reopen to see it`);
    },
    storageKey: ISSUE_CHAT_STORAGE_KEY,
    kind: 'issues',
  });
  const handleIssueViewing = useCallback((r: PrRef | null) => { issueChatViewRef.current = r; }, []);
  const closeTracker = useCallback(() => setCurrentTracker(null), []);
  const openPrFromIssue = useCallback((r: PrRef) => {
    setCurrent({ owner: r.owner, repo: r.repo, number: r.number });
  }, []);
  // Entry points outside the drawer (CI checks) hand the drawer a request to
  // open its chat with context attached. Cleared once the drawer applies it.
  const [chatRequest, setChatRequest] = useState<ChatRequest | null>(null);
  const chatRequestNonce = useRef(0);
  const handleChatRequestHandled = useCallback((nonce: number) => {
    setChatRequest((r) => (r?.nonce === nonce ? null : r));
  }, []);
  // Conflict-resolution state — distinct from prChat so the
  // AIBadge never reads this activity (per the user's "don't count
  // toward the Claude badge" rule).
  const conflictResolutions = useConflictResolutions();
  // Same idea for the "Fix failing CI" flow — its own localStorage bucket.
  const ciFixes = useCiFixes();
  // Rebase is short-lived and drawer-only, so we don't need a persistent
  // hook for it — an in-memory Set of PR keys is enough to drive the
  // button's loading state.
  const [rebasesRunning, setRebasesRunning] = useState<Set<string>>(new Set());
  const workflowRuns = useWorkflowRuns();
  const userWorkflows = useUserWorkflows();
  const [workflowsManagerOpen, setWorkflowsManagerOpen] = useState(false);
  const [addPrModalOpen, setAddPrModalOpen] = useState(false);
  // Escape closes the Add PR modal — matches the rest of the app's modal
  // pattern (drawer, workflows manager, event drawer).
  useEffect(() => {
    if (!addPrModalOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setAddPrModalOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [addPrModalOpen]);

  /** Code-authored workflows in config.local.ts + user-authored ones in
   *  localStorage. Merged here so PRList renders both as pills and so
   *  workflowLabelOf in the drawer can resolve either. */
  const mergedWorkflows = useMemo(
    () => [...APP_CONFIG.prWorkflows, ...userWorkflows.workflows.map(userWorkflowToPr)],
    [userWorkflows.workflows],
  );

  /** Click handler for a workflow pill on a PR row. Builds the runtime
   *  bus, kicks off the workflow's async run, and lets the bus stream
   *  steps into the store as actions complete. */
  const runOneWorkflow = useCallback(async (workflow: PrWorkflow, pr: TrackedPR) => {
    const target = { owner: pr.owner, repo: pr.repo, number: pr.number };
    if (!workflowRuns.start(workflow.id, target)) {
      addToast('info', `Workflow "${workflow.label}" is already running for this PR`);
      return;
    }
    const bus = {
      appendStep: (step: import('./lib/workflowTypes.js').WorkflowStep) => workflowRuns.appendStep(workflow.id, target, step),
      updateStep: (idx: number, patch: Partial<import('./lib/workflowTypes.js').WorkflowStep>) => workflowRuns.updateStep(workflow.id, target, idx, patch),
      toast: addToast,
    };
    try {
      await runWorkflow(workflow, prToWorkflowPr(pr), bus, {
        resolveRepoPath: (repoName) => APP_CONFIG.localRepos?.[repoName] ?? null,
      });
      workflowRuns.finish(workflow.id, target, 'success');
    } catch (e) {
      workflowRuns.finish(workflow.id, target, 'failed', (e as Error).message);
      addToast('error', `Workflow "${workflow.label}" failed: ${(e as Error).message}`);
    }
  }, [addToast, workflowRuns]);
  const [refreshing, setRefreshing] = useState(false);
  // Bumped after server-side mutations that may invalidate the drawer's
  // cached meta + diff (e.g. fix-CI push). The drawer watches this and
  // re-runs its `usePRDetails` fetch when it changes.
  const [drawerReloadNonce, setDrawerReloadNonce] = useState(0);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [memberFilter, setMemberFilter] = useState<Set<string> | null>(null);
  // Team tab: when true, hide any PR whose CI rollup isn't SUCCESS (red, pending,
  // error, missing). Persisted across reloads so it survives tab refreshes.
  const [teamGreenCiOnly, setTeamGreenCiOnly] = useState<boolean>(() => {
    try { return localStorage.getItem('connor-review.teamGreenCiOnly.v1') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('connor-review.teamGreenCiOnly.v1', teamGreenCiOnly ? '1' : '0'); } catch { /* ignore */ }
  }, [teamGreenCiOnly]);

  // Calendar tab view choice — only meaningful when APP_CONFIG.calendarIframeUrl
  // is set. 'agenda' keeps the gcalcli-driven list; 'iframe' drops the tab body
  // into a Google Calendar embed. useCalendarEvents keeps running in both
  // modes so NextMeetingFab always has data.
  const [calendarView, setCalendarView] = useState<'agenda' | 'iframe'>(() => {
    try { return localStorage.getItem('connor-review.calendarView.v1') === 'iframe' ? 'iframe' : 'agenda'; }
    catch { return 'agenda'; }
  });
  useEffect(() => {
    try { localStorage.setItem('connor-review.calendarView.v1', calendarView); } catch { /* ignore */ }
  }, [calendarView]);
  // Oncall tab state-filter (Draft vs Ready for review). Defaults to Draft only — that's
  // what the on-call person actually needs to triage.
  const [oncallStates, setOncallStates] = useState<Set<OncallState>>(() => new Set<OncallState>(['draft']));

  // First time members load (or when they change), default to "show all".
  useEffect(() => {
    if (teamPRs.members.length === 0) return;
    setMemberFilter((cur) => cur ?? new Set(teamPRs.members));
  }, [teamPRs.members]);

  // Backfill ciStatus / ghStatus for entries that were saved to localStorage before those
  // fields existed. Runs silently — no banner / no spinner.
  useEffect(() => {
    const stale = myPRs.prs.filter((p) => p.ciStatus === undefined || p.ghStatus == null || p.createdAt === undefined || p.createdAt == null);
    if (stale.length === 0) return;
    let cancelled = false;
    Promise.allSettled(
      stale.map((p) => api.getPullRequest(p.owner, p.repo, p.number).then((meta) => ({ p, meta }))),
    ).then((results) => {
      if (cancelled) return;
      for (const r of results) {
        if (r.status === 'fulfilled') {
          const { p, meta } = r.value;
          myPRs.update(p, { title: meta.title, authorLogin: meta.authorLogin, ghStatus: computeGhStatus(meta), ciStatus: meta.ciStatus, ciUrl: meta.ciUrl, labels: meta.labels ?? [], createdAt: meta.createdAt, autoMergeEnabled: meta.autoMergeRequest != null, mergeQueueQueued: meta.mergeQueueEntry != null, hasConflicts: meta.mergeable === 'CONFLICTING', trunkInQueue: !!meta.trunkInQueue, ciCounts: meta.ciCounts, approvers: meta.approvers, metaFetchedAt: Date.now() });
        }
      }
    });
    return () => { cancelled = true; };
    // Intentional: run only once on initial load. Re-checking on every prs change would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filteredTeamPRs = useMemo(() => {
    // No member chips selected → empty list. (memberFilter === null happens briefly
    // before the team.yml fetch resolves; treat the same as "nothing selected".)
    if (!memberFilter || memberFilter.size === 0) return [];
    return teamPRs.prs.filter((p) => {
      if (p.authorLogin == null || !memberFilter.has(p.authorLogin)) return false;
      // Green-CI filter: drop anything whose CI rollup isn't SUCCESS. EXPECTED
      // (the GitHub state for "checks not yet reported") counts as not-green
      // since it usually means CI hasn't even started.
      if (teamGreenCiOnly && p.ciStatus !== 'SUCCESS') return false;
      return true;
    });
  }, [teamPRs.prs, memberFilter, teamGreenCiOnly]);

  const filteredOncallPRs = useMemo(() => {
    if (oncallStates.size === 0) return [];
    return oncallPRs.prs.filter((p) => {
      const state: OncallState = p.isDraft ? 'draft' : 'ready';
      return oncallStates.has(state);
    });
  }, [oncallPRs.prs, oncallStates]);

  /**
   * Combined My PRs list = authored (auto-fetched) ∪ manually-added (pasted).
   * Dedupe by `owner/repo/number`. Authored entries win on conflict because
   * their meta comes fresh from the API on every refresh.
   */
  const combinedMinePRs = useMemo(() => {
    const seen = new Set<string>();
    const out: TrackedPR[] = [];
    for (const p of minePRs.prs) {
      seen.add(prKey(p));
      out.push(p);
    }
    for (const p of mineAddedPRs.prs) {
      if (seen.has(prKey(p))) continue;
      seen.add(prKey(p));
      out.push(p);
    }
    return out.sort((a, b) => b.addedAt - a.addedAt);
  }, [minePRs.prs, mineAddedPRs.prs]);

  const oncallCountsByState: Record<OncallState, number> = useMemo(() => {
    const c: Record<OncallState, number> = { draft: 0, ready: 0 };
    for (const p of oncallPRs.prs) c[p.isDraft ? 'draft' : 'ready']++;
    return c;
  }, [oncallPRs.prs]);

  const toggleOncallState = useCallback((s: OncallState) => {
    setOncallStates((cur) => {
      const next = new Set(cur);
      if (next.has(s)) next.delete(s); else next.add(s);
      return next;
    });
  }, []);
  const selectAllOncallStates = useCallback(() => setOncallStates(new Set<OncallState>(['draft', 'ready'])), []);
  const clearAllOncallStates = useCallback(() => setOncallStates(new Set<OncallState>()), []);

  const tabPRs: TrackedPR[] =
    tab === 'my' ? myPRs.prs
    : tab === 'mine' ? combinedMinePRs
    : tab === 'team' ? filteredTeamPRs
    : filteredOncallPRs;

  // Tag filter — derives the [BRACKET] tags from the current tab's PR titles
  // and applies an OR filter. PRs with no bracket tags fall under [NONE].
  // Selection is per-tab (resets when the tab switches) so each tab's tag
  // chip set stays meaningful — global persistence would surface chips for
  // tags that don't exist on the active tab.
  const [tagFilters, setTagFilters] = useState<Record<TabId, Set<string> | null>>({} as Record<TabId, Set<string> | null>);
  const tagFilter = tagFilters[tab] ?? null;
  const setTagFilter = useCallback((next: Set<string> | null | ((cur: Set<string> | null) => Set<string> | null)) => {
    setTagFilters((cur) => {
      const prev = cur[tab] ?? null;
      const resolved = typeof next === 'function' ? next(prev) : next;
      return { ...cur, [tab]: resolved };
    });
  }, [tab]);

  const { tagList, tagCounts } = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const p of tabPRs) {
      const tags = effectiveTags(p.title);
      for (const t of tags) counts[t] = (counts[t] ?? 0) + 1;
    }
    // NONE pins to the end; real tags sort alphabetically so the chip order is stable.
    const list = Object.keys(counts).sort((a, b) => {
      if (a === NONE_TAG) return 1;
      if (b === NONE_TAG) return -1;
      return a.localeCompare(b);
    });
    return { tagList: list, tagCounts: counts };
  }, [tabPRs]);

  // First-time default: when a tab first surfaces tags, mark all on. Once the
  // user toggles anything, future tags appearing on the tab don't auto-enable.
  useEffect(() => {
    if (tagList.length === 0) return;
    setTagFilter((cur) => cur ?? new Set(tagList));
  }, [tagList, setTagFilter]);

  const toggleTag = useCallback((t: string) => {
    setTagFilter((cur) => {
      const base = cur ?? new Set(tagList);
      const next = new Set(base);
      if (next.has(t)) next.delete(t); else next.add(t);
      return next;
    });
  }, [tagList, setTagFilter]);
  const selectAllTags = useCallback(() => setTagFilter(new Set(tagList)), [tagList, setTagFilter]);
  const clearAllTags = useCallback(() => setTagFilter(new Set()), [setTagFilter]);

  const activePRs: TrackedPR[] = useMemo(() => {
    // Tag filter is My-PRs-only — other tabs aren't subject to it.
    if (tab !== 'mine') return tabPRs;
    // Skip filtering entirely when the chip filter would be a no-op — either
    // there's <2 tags (chip filter doesn't render) or the user hasn't touched
    // it yet (tagFilter === null → treat as all-on).
    if (tagList.length < 2 || tagFilter === null) return tabPRs;
    if (tagFilter.size === 0) return [];
    return tabPRs.filter((p) => {
      const tags = effectiveTags(p.title);
      return tags.some((t) => tagFilter.has(t));
    });
  }, [tab, tabPRs, tagFilter, tagList.length]);
  // For setStatus on the My PRs tab, route to whichever underlying list owns
  // the PR: authored ones go to the authored hook, pasted ones to the tracked
  // hook. If a PR id ends up in both, prefer authored (matches the dedupe rule).
  const setMineStatus = useCallback((id: { owner: string; repo: string; number: number }, status: PRStatus) => {
    const inAuthored = minePRs.prs.some((p) => same(p, id));
    if (inAuthored) minePRs.setStatus(id, status);
    else mineAddedPRs.setStatus(id, status);
  }, [minePRs, mineAddedPRs]);
  const activeSetStatus =
    tab === 'my' ? myPRs.setStatus
    : tab === 'mine' ? setMineStatus
    : tab === 'team' ? teamPRs.setStatus
    : oncallPRs.setStatus;

  const teamPRCountByMember = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const p of teamPRs.prs) {
      if (p.authorLogin) counts[p.authorLogin] = (counts[p.authorLogin] ?? 0) + 1;
    }
    return counts;
  }, [teamPRs.prs]);

  const toggleMember = useCallback((login: string) => {
    setMemberFilter((cur) => {
      const base = cur ?? new Set(teamPRs.members);
      const next = new Set(base);
      if (next.has(login)) next.delete(login);
      else next.add(login);
      return next;
    });
  }, [teamPRs.members]);

  const selectAllMembers = useCallback(() => setMemberFilter(new Set(teamPRs.members)), [teamPRs.members]);
  const clearAllMembers = useCallback(() => setMemberFilter(new Set()), []);

  // Close the drawer + clear any selection when switching tabs.
  useEffect(() => { setCurrent(null); setSelectedKeys(new Set()); }, [tab]);

  // Visible PRs after the untouched-only filter (matches what PRList renders).
  const visiblePRs = useMemo(
    () => (mode === 'untouched-only' ? activePRs.filter((p) => p.status === 'untouched') : activePRs),
    [activePRs, mode],
  );

  const toggleSelect = useCallback((id: Identity) => {
    setSelectedKeys((cur) => {
      const next = new Set(cur);
      const k = prKey(id);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => setSelectedKeys(new Set()), []);

  const deleteSelected = useCallback(() => {
    if (selectedKeys.size === 0) return;
    const ok = window.confirm(`Delete ${selectedKeys.size} PR${selectedKeys.size === 1 ? '' : 's'} from the list? (This only removes them from this app — it doesn't affect the PR on GitHub.)`);
    if (!ok) return;
    // Route each removal to the right list. Added tab uses `myPRs`; the My PRs
    // tab's pasted bucket is `mineAddedPRs`. Authored entries on the My tab
    // aren't selectable (PRList skips checkboxes for them), so we won't hit them.
    const removeFn = tab === 'mine' ? mineAddedPRs.remove : myPRs.remove;
    for (const p of activePRs) {
      if (selectedKeys.has(prKey(p))) {
        const id = { owner: p.owner, repo: p.repo, number: p.number };
        removeFn(id);
        // Drop any Claude state tied to the deleted PR so we don't carry orphans.
        prChat.clearAllForPR(id);
      }
    }
    setSelectedKeys(new Set());
    if (current && selectedKeys.has(prKey(current))) setCurrent(null);
  }, [selectedKeys, activePRs, myPRs, mineAddedPRs, tab, current, prChat]);

  /**
   * Optimistically add a batch of PRs to `target` (one of the tracked-PR hooks),
   * then fetch meta in parallel and patch each entry as it resolves.
   */
  const addPRsTo = useCallback(async (parsed: Identity[], target: typeof myPRs) => {
    if (parsed.length === 0) return;
    setAddError(null);
    for (const p of parsed) {
      target.add({ owner: p.owner, repo: p.repo, number: p.number, title: `PR #${p.number}`, authorLogin: null });
    }
    // fresh: true on every paste — re-pasting the same PR should refetch
    // (the user's intent is "check again, I think there's an update"). The
    // 5-min server cache would otherwise serve the stale response.
    const results = await Promise.allSettled(
      parsed.map((p) => api.getPullRequest(p.owner, p.repo, p.number, { fresh: true }).then((meta) => ({ p, meta }))),
    );
    const failures: ApiCallError[] = [];
    let sawAuthRequired = false;
    for (const r of results) {
      if (r.status === 'fulfilled') {
        const { p, meta } = r.value;
        target.update(p, { title: meta.title, authorLogin: meta.authorLogin, ghStatus: computeGhStatus(meta), ciStatus: meta.ciStatus, ciUrl: meta.ciUrl, labels: meta.labels ?? [], createdAt: meta.createdAt, autoMergeEnabled: meta.autoMergeRequest != null, mergeQueueQueued: meta.mergeQueueEntry != null, hasConflicts: meta.mergeable === 'CONFLICTING', trunkInQueue: !!meta.trunkInQueue, ciCounts: meta.ciCounts, approvers: meta.approvers, metaFetchedAt: Date.now() });
      } else {
        const err = r.reason as ApiCallError;
        console.error('Failed to fetch PR meta', err);
        if (err.code === 'AUTH_REQUIRED') sawAuthRequired = true;
        else failures.push(err);
      }
    }
    if (sawAuthRequired) setAuthRequired(true);
    if (failures.length > 0) {
      setAddError(failures.length === 1
        ? failures[0].message
        : `${failures.length} of ${parsed.length} PRs failed to load metadata. See devtools console for details.`);
    }
  }, []);

  const handleAdd = useCallback((parsed: Identity[]) => addPRsTo(parsed, myPRs), [addPRsTo, myPRs]);
  const handleAddMine = useCallback((parsed: Identity[]) => addPRsTo(parsed, mineAddedPRs), [addPRsTo, mineAddedPRs]);

  const handleAdvance = useCallback((id: Identity, newStatus: PRStatus) => {
    activeSetStatus(id, newStatus);
    const projected = activePRs.map((p) => (same(p, id) ? { ...p, status: newStatus } : p));
    setCurrent(nextUntouchedAfter(id, projected));
  }, [activePRs, activeSetStatus]);

  useEffect(() => {
    if (!current) return;
    const cur = activePRs.find((p) => same(p, current));
    if (mode === 'untouched-only' && cur && cur.status !== 'untouched') {
      setCurrent(nextUntouchedAfter(current, activePRs));
    }
  }, [mode, activePRs, current]);

  const currentPendingReviewId = current ? (pendingReviews[prKey(current)] ?? null) : null;

  const handleMetaLoaded = useCallback((id: Identity, meta: PullRequestMeta, fetchedAt: number = Date.now()) => {
    // Push the freshest meta we got from the drawer fetch into whichever
    // list-level store actually owns this PR. Previously this only updated the
    // Added PRs list (`myPRs`); team/oncall/mine rows stayed stale until the
    // next 5-minute auto-refresh — so a freshly-added auto-label, a new thread,
    // or a CI flip wasn't visible in the row count or chips until you hit
    // Refresh manually.
    //
    // BUT: only patch a list row when the drawer's fetch is newer than the
    // row's last refresh. If the list auto-refresh fired more recently, the
    // list already has the source of truth — letting the drawer's older meta
    // win would silently rewind the row (the "table defers to drawer" bug).
    const patch = {
      title: meta.title,
      authorLogin: meta.authorLogin,
      ghStatus: computeGhStatus(meta),
      ciStatus: meta.ciStatus,
      ciUrl: meta.ciUrl,
      labels: meta.labels ?? [],
      createdAt: meta.createdAt,
      autoMergeEnabled: meta.autoMergeRequest != null,
      mergeQueueQueued: meta.mergeQueueEntry != null,
      hasConflicts: meta.mergeable === 'CONFLICTING',
      trunkInQueue: !!meta.trunkInQueue,
      ciCounts: meta.ciCounts,
      approvers: meta.approvers,
      metaFetchedAt: fetchedAt,
    };
    /** Newest-wins guard: a row whose `metaFetchedAt` is greater than the
     * incoming `fetchedAt` was refreshed by the list more recently than this
     * drawer fetch. Skip it — patching would overwrite newer data with
     * older. Rows that have never been stamped (undefined) accept the patch
     * since they have no claim to freshness. */
    const isNewer = (rowFetchedAt: number | undefined): boolean =>
      rowFetchedAt == null || rowFetchedAt <= fetchedAt;
    const updateIfNewer = (
      store: { prs: TrackedPR[]; update: (id: Identity, patch: Partial<TrackedPR>) => void },
    ) => {
      const row = store.prs.find((p) => same(p, id));
      if (!row || isNewer(row.metaFetchedAt)) store.update(id, patch);
    };
    updateIfNewer(myPRs);
    updateIfNewer(mineAddedPRs);
    updateIfNewer(teamPRs);
    updateIfNewer(oncallPRs);
    updateIfNewer(minePRs);

    // Reflect any server-side pending review state into the client so the UI knows
    // to show "Add review comment" / "Finish your review" instead of "Start a review".
    setPendingReviews((cur) => {
      const k = prKey(id);
      const existing = cur[k];
      if (meta.viewerPendingReviewId && existing !== meta.viewerPendingReviewId) {
        return { ...cur, [k]: meta.viewerPendingReviewId };
      }
      if (!meta.viewerPendingReviewId && existing) {
        const next = { ...cur }; delete next[k]; return next;
      }
      return cur;
    });
  }, [myPRs, mineAddedPRs, teamPRs, oncallPRs, minePRs]);

  const setPendingReview = useCallback((id: Identity, reviewId: string | null) => {
    setPendingReviews((cur) => {
      const next = { ...cur };
      if (reviewId == null) delete next[prKey(id)];
      else next[prKey(id)] = reviewId;
      return next;
    });
  }, []);

  /** Fire the server-side conflict-resolution flow and patch list state.
   * Used by both the row's ConflictBadge click and the drawer footer's
   * "Try again" button. Returns nothing — UI reads state via
   * conflictResolutions.stateFor. */
  const resolveConflicts = useCallback(async (id: Identity) => {
    const repoPath = APP_CONFIG.localRepos?.[id.repo];
    if (!repoPath) {
      addToast('error', `Configure localRepos["${id.repo}"] in config.local.ts to auto-resolve conflicts`);
      return;
    }
    if (!conflictResolutions.start(id)) return; // concurrent click; already running
    const prRef = `${id.owner}/${id.repo}#${id.number}`;
    try {
      const result = await api.resolveConflicts(id.owner, id.repo, id.number, { repoPath });
      conflictResolutions.finishOk(id, result.commitSha);
      addToast('success', `Resolved conflicts on ${prRef} — pushed ${result.commitSha.slice(0, 8)}`);
      // Refresh the PR's meta so hasConflicts flips false on the row + drawer.
      try {
        const fresh = await api.getPullRequest(id.owner, id.repo, id.number, { fresh: true });
        handleMetaLoaded(id, fresh);
        // GitHub eventual consistency — re-fetch in 2s in case the push
        // hasn't propagated yet.
        setTimeout(async () => {
          try {
            const f2 = await api.getPullRequest(id.owner, id.repo, id.number, { fresh: true });
            handleMetaLoaded(id, f2);
          } catch { /* row will catch up on next auto-refresh */ }
        }, 2000);
      } catch { /* meta refetch is best-effort; the success state is already shown */ }
    } catch (e) {
      const err = e as ApiCallError;
      const code = (err as ApiCallError & { code?: string }).code;
      // Server may return a structured body for known errors (files list, etc.)
      // — surface the message verbatim so the user can copy/paste filenames.
      conflictResolutions.finishErr(id, err.message ?? String(e), code);
      addToast('error', `Conflict resolution failed for ${prRef}: ${err.message ?? 'unknown error'}`);
    }
  }, [addToast, conflictResolutions, handleMetaLoaded]);

  /** Rebase the PR onto its base branch, letting Claude resolve any
   *  conflict rounds under the same tight guidance the resolve-conflicts
   *  flow uses. In-memory running set drives the footer button's spinner
   *  state; toasts carry the terminal result. */
  const rebase = useCallback(async (id: Identity) => {
    const repoPath = APP_CONFIG.localRepos?.[id.repo];
    if (!repoPath) {
      addToast('error', `Configure localRepos["${id.repo}"] in config.local.ts to rebase`);
      return;
    }
    const key = `${id.owner}/${id.repo}#${id.number}`;
    setRebasesRunning((cur) => {
      if (cur.has(key)) return cur; // concurrent click; already running
      const next = new Set(cur);
      next.add(key);
      return next;
    });
    try {
      const result = await api.rebase(id.owner, id.repo, id.number, { repoPath });
      const roundsMsg = result.trivial
        ? 'trivial (no conflicts)'
        : `${result.stepsResolved} conflict round${result.stepsResolved === 1 ? '' : 's'}`;
      addToast('success', `Rebased ${key} — ${roundsMsg}, pushed ${result.commitSha.slice(0, 8)}`);
      // Refresh meta so hasConflicts + headSha update on the row + drawer.
      try {
        const fresh = await api.getPullRequest(id.owner, id.repo, id.number, { fresh: true });
        handleMetaLoaded(id, fresh);
      } catch { /* best-effort; auto-refresh will pick it up */ }
    } catch (e) {
      const err = e as ApiCallError & { code?: string };
      addToast('error', `Rebase failed for ${key}: ${err.message ?? 'unknown error'}`);
    } finally {
      setRebasesRunning((cur) => {
        if (!cur.has(key)) return cur;
        const next = new Set(cur);
        next.delete(key);
        return next;
      });
    }
  }, [addToast, handleMetaLoaded]);

  /** Fire the server-side fix-CI flow and patch list state on success. The
   * server installs deps + runs Claude in a worktree with broader tools
   * (Bash/Edit/Write/Grep/Glob/LS) and a long timeout. */
  const fixCi = useCallback(async (id: Identity) => {
    const repoPath = APP_CONFIG.localRepos?.[id.repo];
    if (!repoPath) {
      addToast('error', `Configure localRepos["${id.repo}"] in config.local.ts to fix CI`);
      return;
    }
    if (!ciFixes.start(id)) return;
    const prRef = `${id.owner}/${id.repo}#${id.number}`;
    try {
      const result = await api.fixCi(id.owner, id.repo, id.number, { repoPath });
      if ('noFailures' in result && result.noFailures) {
        ciFixes.finishNoFailures(id);
        addToast('info', `${prRef} has no failing CI checks — nothing for Claude to fix`);
        return;
      }
      if ('noChanges' in result && result.noChanges) {
        ciFixes.finishNoChanges(id);
        addToast('info', `Claude inspected ${prRef}'s failing checks and made no changes`);
        return;
      }
      // The "ok: true" path with commit info.
      const ok = result as Extract<typeof result, { commitSha: string }>;
      ciFixes.finishOk(id, {
        commitSha: ok.commitSha,
        filesChanged: ok.filesChanged ?? [],
        failingChecksFixed: ok.failingChecksFixed ?? [],
      });
      addToast('success', `Pushed CI fix on ${prRef} — ${ok.commitSha.slice(0, 8)} (${(ok.filesChanged ?? []).length} file${(ok.filesChanged ?? []).length === 1 ? '' : 's'})`);
      // Refresh everything that could've changed after the push:
      //   1. The drawer (if open on this PR) — bump the nonce to force a
      //      fresh `usePRDetails` fetch so the new commit + diff render
      //      instead of the pre-fix view.
      //   2. The list-level meta for this PR — immediate fetch + a couple of
      //      delayed re-fetches because GitHub's CI rollup takes 10-30s to
      //      reflect the new run that the push just triggered.
      setDrawerReloadNonce((n) => n + 1);
      const syncMeta = async () => {
        try {
          const fresh = await api.getPullRequest(id.owner, id.repo, id.number, { fresh: true });
          handleMetaLoaded(id, fresh);
        } catch { /* best-effort */ }
      };
      syncMeta();
      // GitHub kicks off a fresh CI run a few seconds after the push lands;
      // the rollup state lags. Two delayed re-fetches cover most cases without
      // hammering the API.
      setTimeout(syncMeta, 10_000);
      setTimeout(syncMeta, 30_000);
    } catch (e) {
      const err = e as ApiCallError;
      const code = (err as ApiCallError & { code?: string }).code;
      // Many of these errors (INSTALL_FAILED, PUSH_FAILED, …) carry the
      // actionable stderr in `payload.details` / `payload.stderr`. Fold it
      // into the persisted error so the user sees it in the drawer card
      // instead of only the high-level toast message.
      const detailsRaw = (err.payload && (err.payload.details || err.payload.stderr)) as unknown;
      const detailsText = Array.isArray(detailsRaw) ? detailsRaw.join('\n\n')
        : (typeof detailsRaw === 'string' && detailsRaw ? detailsRaw : '');
      const fullError = detailsText
        ? `${err.message ?? 'unknown error'}\n\n${detailsText}`
        : err.message ?? String(e);
      ciFixes.finishErr(id, fullError, code);
      addToast('error', `CI fix failed for ${prRef}: ${err.message ?? 'unknown error'}`);
    }
  }, [addToast, ciFixes, handleMetaLoaded]);

  const [issues2Refresh, setIssues2Refresh] = useState(0);
  const refreshAll = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setAddError(null);
    if (tab === 'my') {
      if (myPRs.prs.length === 0) { setRefreshing(false); return; }
      const results = await Promise.allSettled(
        myPRs.prs.map((p) => api.getPullRequest(p.owner, p.repo, p.number, { fresh: true }).then((meta) => ({ p, meta }))),
      );
      let sawAuthRequired = false;
      const failures: ApiCallError[] = [];
      for (const r of results) {
        if (r.status === 'fulfilled') {
          const { p, meta } = r.value;
          myPRs.update(p, { title: meta.title, authorLogin: meta.authorLogin, ghStatus: computeGhStatus(meta), ciStatus: meta.ciStatus, ciUrl: meta.ciUrl, labels: meta.labels ?? [], createdAt: meta.createdAt, autoMergeEnabled: meta.autoMergeRequest != null, mergeQueueQueued: meta.mergeQueueEntry != null, hasConflicts: meta.mergeable === 'CONFLICTING', trunkInQueue: !!meta.trunkInQueue, ciCounts: meta.ciCounts, approvers: meta.approvers, metaFetchedAt: Date.now() });
        } else {
          const err = r.reason as ApiCallError;
          console.error('Refresh failed for PR', err);
          if (err.code === 'AUTH_REQUIRED') sawAuthRequired = true;
          else failures.push(err);
        }
      }
      if (sawAuthRequired) setAuthRequired(true);
      if (failures.length > 0) {
        setAddError(failures.length === 1
          ? failures[0].message
          : `${failures.length} of ${myPRs.prs.length} PRs failed to refresh.`);
      }
    } else if (tab === 'mine') {
      // Refresh both lists: re-search authored PRs AND re-fetch meta for any
      // manually-pasted PRs (these don't auto-refresh on their own).
      const refreshAuthored = minePRs.fetch({ fresh: true });
      const refreshPasted = Promise.allSettled(
        mineAddedPRs.prs.map((p) => api.getPullRequest(p.owner, p.repo, p.number, { fresh: true }).then((meta) => ({ p, meta }))),
      ).then((results) => {
        for (const r of results) {
          if (r.status === 'fulfilled') {
            const { p, meta } = r.value;
            mineAddedPRs.update(p, { title: meta.title, authorLogin: meta.authorLogin, ghStatus: computeGhStatus(meta), ciStatus: meta.ciStatus, ciUrl: meta.ciUrl, labels: meta.labels ?? [], createdAt: meta.createdAt, autoMergeEnabled: meta.autoMergeRequest != null, mergeQueueQueued: meta.mergeQueueEntry != null, hasConflicts: meta.mergeable === 'CONFLICTING', trunkInQueue: !!meta.trunkInQueue, ciCounts: meta.ciCounts, approvers: meta.approvers, metaFetchedAt: Date.now() });
          }
        }
      });
      await Promise.all([refreshAuthored, refreshPasted]);
    } else if (tab === 'team') {
      await teamPRs.fetch({ fresh: true });
    } else if (tab === 'issues2') {
      setIssues2Refresh((n) => n + 1);
    } else if (tab === 'calendar') {
      await calendar.refresh();
    } else if (tab === 'workers') {
      await workers.refresh();
    } else {
      await oncallPRs.fetch({ fresh: true });
    }
    setRefreshing(false);
  }, [tab, myPRs, minePRs, mineAddedPRs, teamPRs, oncallPRs, calendar, workers.refresh, refreshing]);

  const untouchedCount = (list: TrackedPR[]) => list.filter((p) => p.status === 'untouched').length;

  return (
    <MentionsProvider value={teamPRs.members}>
    <main className="app">
      <header className="app-header">
        <h1 className="app-title">
          <span className="app-title-starfield">
            <ShaderConstellation orbs={titleStars} />
            Connor Command Center
          </span>
        </h1>
        <div className="app-header-actions">
          <button
            type="button"
            className="refresh-button"
            onClick={refreshAll}
            disabled={refreshing}
            title={tab === 'my' ? 'Refetch metadata for every tracked PR' : tab === 'mine' ? 'Refetch your authored PRs' : tab === 'team' ? 'Refetch the team PR list' : tab === 'issues2' ? 'Refetch your tracker issues' : tab === 'workers' ? 'Refetch Claude worker status' : tab === 'calendar' ? 'Refetch the calendar' : 'Refetch the on-call list'}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      <Tabs
        tabs={[
          { id: 'my', label: 'Added PRs', badge: untouchedCount(myPRs.prs) || null },
          ...(APP_CONFIG.myPRsAuthor
            ? [{ id: 'mine' as const, label: 'My PRs', badge: combinedMinePRs.length || null }]
            : []),
          { id: 'team', label: 'Team PRs', badge: teamPRs.hasLoaded ? (untouchedCount(teamPRs.prs) || null) : null },
          { id: 'oncall', label: `Oncall (${APP_CONFIG.oncallLabel})`, badge: oncallPRs.hasLoaded ? (untouchedCount(oncallPRs.prs) || null) : null },
          { id: 'issues2' as const, label: 'Issues', badge: null },
          { id: 'calendar' as const, label: 'Calendar', badge: null },
          { id: 'workers' as const, label: 'Workers', badge: (workers.data ? workers.data.running.length + (workers.data.preparing?.length ?? 0) : 0) || null },
        ]}
        active={tab}
        onChange={setTab}
      />

      {tab === 'my' && (() => {
        const approvedCount = myPRs.prs.filter((p) => p.status === 'approved').length;
        const removeApproved = () => {
          if (approvedCount === 0) return;
          const ok = window.confirm(`Remove ${approvedCount} approved PR${approvedCount === 1 ? '' : 's'} from the Added list? (This only removes them from this app — it doesn't affect the PR on GitHub.)`);
          if (!ok) return;
          for (const p of myPRs.prs.filter((pr) => pr.status === 'approved')) {
            myPRs.remove({ owner: p.owner, repo: p.repo, number: p.number });
          }
        };
        return (
          <>
            <AddPRBar onAdd={handleAdd} onRemoveApproved={removeApproved} approvedCount={approvedCount} defaultRepo={pasteDefaultRepo} pasteRepoCandidates={pasteRepoCandidates} />
            {addError && <ErrorToast message={addError} onDismiss={() => setAddError(null)} />}
          </>
        );
      })()}
      {tab === 'oncall' && (
        <>
          {APP_CONFIG.oncallLinks.length > 0 && (() => {
            // Render ungrouped links first, then each named group as its own row.
            const ungrouped = APP_CONFIG.oncallLinks.filter((l) => !l.group);
            const groups = new Map<string, typeof APP_CONFIG.oncallLinks>();
            for (const l of APP_CONFIG.oncallLinks) {
              if (!l.group) continue;
              const arr = groups.get(l.group) ?? [];
              arr.push(l);
              groups.set(l.group, arr);
            }
            return (
              <>
                {ungrouped.length > 0 && (
                  <p className="oncall-external-links">
                    {ungrouped.map((link) => (
                      <a key={link.url} href={link.url} target="_blank" rel="noopener noreferrer">
                        {link.label}
                      </a>
                    ))}
                  </p>
                )}
                {[...groups.entries()].map(([name, links]) => (
                  <div key={name} className="oncall-link-group">
                    <span className="oncall-link-group-label">{name}</span>
                    <p className="oncall-external-links">
                      {links.map((link) => (
                        <a key={link.url} href={link.url} target="_blank" rel="noopener noreferrer">
                          {link.label}
                        </a>
                      ))}
                    </p>
                  </div>
                ))}
              </>
            );
          })()}
          {!oncallPRs.hasLoaded ? (
            <div className="oncall-empty">
              <p>Pull all open, non-draft, non-approved PRs labeled <code>{APP_CONFIG.oncallLabel}</code>.</p>
              <p className="oncall-note">Manual fetch — this can be a large list, so it isn't auto-refreshed.</p>
              <button
                type="button"
                className="btn-primary oncall-fetch-button"
                onClick={() => oncallPRs.fetch({ fresh: true })}
                disabled={oncallPRs.loading}
              >
                {oncallPRs.loading ? 'Loading…' : `Load ${APP_CONFIG.oncallLabel} PRs`}
              </button>
            </div>
          ) : (
            <>
              <p className="tab-context">
                <span className="tab-context-freshness">
                  {oncallPRs.prs.length} PRs · last loaded {oncallPRs.lastFetchedAt ? new Date(oncallPRs.lastFetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '—'}
                  {oncallPRs.loading && <span className="loading-spinner" aria-label="Refreshing" />}
                  {' · '}
                  <button type="button" className="link-button" onClick={() => oncallPRs.fetch({ fresh: true })} disabled={oncallPRs.loading}>Refresh now</button>
                </span>
              </p>
              <OncallStateFilter
                selected={oncallStates}
                countsByState={oncallCountsByState}
                onToggle={toggleOncallState}
                onSelectAll={selectAllOncallStates}
                onClearAll={clearAllOncallStates}
              />
            </>
          )}
          {oncallPRs.error && !oncallPRs.errorDismissed && (
            <ErrorToast
              message={describeApiError(oncallPRs.error, `Failed to load ${APP_CONFIG.oncallLabel} PRs`)}
              onDismiss={oncallPRs.dismissError}
            />
          )}
        </>
      )}
      {tab === 'mine' && (
        <>
          {minePRs.lastFetchedAt && (
            <p className="tab-context">
              <span className="tab-context-freshness">
                Open PRs authored by <code>{APP_CONFIG.myPRsAuthor}</code> · auto-refreshes every 5 minutes · last updated {new Date(minePRs.lastFetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                {minePRs.loading && <span className="loading-spinner" aria-label="Refreshing" />}
              </span>
            </p>
          )}
          {!minePRs.lastFetchedAt && minePRs.loading && (
            <p className="tab-context">
              <span className="tab-context-freshness">loading my PRs<span className="loading-spinner" aria-label="Loading" /></span>
            </p>
          )}
          {minePRs.error && !minePRs.errorDismissed && (
            <ErrorToast
              message={describeApiError(minePRs.error, 'Failed to load my PRs')}
              onDismiss={minePRs.dismissError}
            />
          )}
          {addError && <ErrorToast message={addError} onDismiss={() => setAddError(null)} />}
        </>
      )}
      {tab === 'team' && (
        <>
          {teamPRs.lastFetchedAt && (
            <p className="tab-context">
              <span className="tab-context-freshness">
                auto-refreshes every minute · last updated {new Date(teamPRs.lastFetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
                {teamPRs.loading && <span className="loading-spinner" aria-label="Refreshing" />}
              </span>
            </p>
          )}
          {!teamPRs.lastFetchedAt && teamPRs.loading && (
            <p className="tab-context">
              <span className="tab-context-freshness">loading team PRs<span className="loading-spinner" aria-label="Loading" /></span>
            </p>
          )}
          {teamPRs.error && !teamPRs.errorDismissed && (
            <ErrorToast
              message={describeApiError(teamPRs.error, 'Failed to load team PRs')}
              onDismiss={teamPRs.dismissError}
            />
          )}
          {teamPRs.members.length > 0 && (
            <MemberFilter
              members={teamPRs.members}
              selected={memberFilter ?? new Set(teamPRs.members)}
              countsByMember={teamPRCountByMember}
              onToggle={toggleMember}
              onSelectAll={selectAllMembers}
              onClearAll={clearAllMembers}
            />
          )}
          {/* Green-CI quick filter — hides PRs with failing/pending/missing CI.
              Counter shows how many of the currently member-filtered PRs would
              survive if the toggle were on. */}
          {teamPRs.members.length > 0 && (() => {
            const greenCount = (memberFilter ?? new Set(teamPRs.members)).size === 0
              ? 0
              : teamPRs.prs.filter((p) => p.authorLogin != null && (memberFilter ?? new Set(teamPRs.members)).has(p.authorLogin) && p.ciStatus === 'SUCCESS').length;
            return (
              <label className="team-green-ci-toggle">
                <input
                  type="checkbox"
                  checked={teamGreenCiOnly}
                  onChange={(e) => setTeamGreenCiOnly(e.target.checked)}
                />
                <span>Green CI only{greenCount > 0 ? ` (${greenCount})` : ''}</span>
              </label>
            );
          })()}
        </>
      )}

      {authRequired && <AuthRequiredBanner onDismiss={() => setAuthRequired(false)} />}

      {/* Bulk-action bar — selection is available on every GitHub-PR tab so
          you can multi-select + copy links anywhere. Delete only renders on
          Added / mineAdded (the only tabs where rows are local state); on
          team / oncall / minePRs, Delete is suppressed and just Copy shows. */}
      {(tab === 'my' || tab === 'mine' || tab === 'team' || tab === 'oncall') && (() => {
        // Selection eligibility: any row across all GitHub-PR tabs.
        const selectableVisible = visiblePRs;
        if (selectableVisible.length === 0) return null;
        // Delete is only meaningful for locally-tracked entries.
        const canDelete = tab === 'my'
          ? selectedKeys.size > 0
          : tab === 'mine'
            ? Array.from(selectedKeys).some((k) => mineAddedPRs.prs.some((p) => prKey(p) === k))
            : false;
        return (
          <BulkActionsBar
            selectedCount={selectedKeys.size}
            totalVisible={selectableVisible.length}
            allSelected={selectableVisible.length > 0 && selectableVisible.every((p) => selectedKeys.has(prKey(p)))}
            // Added PRs is where bulk operations (Select all → Copy links,
            // delete stale rows) are the primary workflow; keep the bar up
            // so the affordance is always reachable without pre-selecting.
            alwaysShow={tab === 'my'}
            onSelectAll={() => setSelectedKeys(new Set(selectableVisible.map(prKey)))}
            onClear={clearSelection}
            onDelete={canDelete ? deleteSelected : undefined}
            onCopyLinks={async () => {
              // Resolve each selected key to a github.com URL, in the order the
              // PRs currently appear in the visible list (so the clipboard
              // output matches what the user sees).
              const lines = visiblePRs
                .filter((p) => selectedKeys.has(prKey(p)))
                .map((p) => `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`);
              if (lines.length === 0) return;
              const text = lines.join('\n');
              try {
                await navigator.clipboard.writeText(text);
                addToast('success', `Copied ${lines.length} PR link${lines.length === 1 ? '' : 's'} to clipboard`);
              } catch (e) {
                addToast('error', `Couldn't copy to clipboard: ${(e as Error).message}`);
              }
            }}
          />
        );
      })()}

      {tab === 'workers' && <WorkersTab data={workers.data} error={workers.error} onStop={workers.stop} />}

      {tab === 'issues2' && (
        <Issues2Tab refreshSignal={issues2Refresh} onOpen={(root, selected) => setCurrentTracker({ root, selected })} />
      )}

      {(() => {
        // The calendar tab renders ALWAYS (just hidden with display:none when
        // it's not the active tab) so the iframe's DOM node — and its loaded
        // Google Calendar session — survives tab switches. Reloading the
        // whole embed every time the user bounces to My PRs and back is
        // slow enough to feel broken.
        const iframeUrl = APP_CONFIG.calendarIframeUrl?.trim();
        const showIframeMode = !!iframeUrl && calendarView === 'iframe';
        return (
          <section className="calendar-tab" style={tab === 'calendar' ? undefined : { display: 'none' }}>
            {showIframeMode ? (
              // Iframe mode bypasses the gcalcli needs-setup / unknown panels
              // entirely — the embed doesn't depend on the local CLI. The
              // hook keeps polling in the background so NextMeetingFab has
              // events; when that fails, its FAB just goes idle, but this
              // tab is still functional.
              <iframe
                className="calendar-embed"
                src={iframeUrl}
                title="Google Calendar"
                loading="lazy"
              />
            ) : (
              <>
                {calendar.auth.kind === 'needs-setup' && (
                  <div className="calendar-connect">
                    <p>Calendar isn't set up yet.</p>
                    <p className="calendar-connect-note">{calendar.auth.message}</p>
                    <p className="calendar-connect-note" style={{ marginTop: 12 }}>
                      Run those commands in your shell, then click below.
                    </p>
                    <button type="button" className="calendar-connect-btn" onClick={() => void calendar.recheck()}>
                      I've installed it — recheck
                    </button>
                  </div>
                )}
                {calendar.auth.kind === 'ready' && (
                  <>
                    <p className="calendar-actions-row">
                      <span className="tab-context-freshness">
                        {calendar.lastFetchedAt && (
                          <>auto-refreshes every 5 min · last updated {new Date(calendar.lastFetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</>
                        )}
                        {calendar.loading && <span className="loading-spinner" aria-label="Refreshing" />}
                      </span>
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => void calendar.refresh()}
                        disabled={calendar.loading}
                        style={{ marginLeft: 'auto' }}
                      >Refresh</button>
                    </p>
                    {calendar.error && (
                      <ErrorToast message={calendar.error} onDismiss={() => { /* error clears on next successful fetch */ }} />
                    )}
                    <CalendarAgenda
                      events={visibleEvents}
                      hiddenCount={calendar.events.length - visibleEvents.length}
                      onHide={(event) => hiddenAgenda.hide(hideKeyOf(event))}
                      onShowAllHidden={hiddenAgenda.clear}
                      onOpen={setCurrentEvent}
                    />
                  </>
                )}
                {calendar.auth.kind === 'unknown' && (
                  <p className="empty"><span className="loading-spinner" aria-hidden="true" /> Checking calendar connection…</p>
                )}
              </>
            )}
            {iframeUrl && (
              // Toggle lives below the calendar body — the user rarely flips
              // back to the Agenda view, so hiding it below the fold keeps
              // the primary surface (iframe) uncluttered on load.
              <div className="calendar-view-toggle calendar-view-toggle-below" role="tablist" aria-label="Calendar view">
                <button
                  type="button"
                  role="tab"
                  aria-selected={calendarView === 'agenda'}
                  className={calendarView === 'agenda' ? 'calendar-view-toggle-on' : ''}
                  onClick={() => setCalendarView('agenda')}
                >Agenda</button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={calendarView === 'iframe'}
                  className={calendarView === 'iframe' ? 'calendar-view-toggle-on' : ''}
                  onClick={() => setCalendarView('iframe')}
                >Embed</button>
              </div>
            )}
          </section>
        );
      })()}

      <EventDrawer current={currentEvent} onClose={() => setCurrentEvent(null)} />

      {tab === 'mine' && (
        <div className="mine-tab-toolbar">
          <TagFilter
            tags={tagList}
            selected={tagFilter ?? new Set(tagList)}
            countsByTag={tagCounts}
            onToggle={toggleTag}
            onSelectAll={selectAllTags}
            onClearAll={clearAllTags}
          />
          <button
            type="button"
            className="workflows-entry-button"
            onClick={() => setWorkflowsManagerOpen(true)}
            title="Add, edit, or delete tag-driven Claude workflows"
          >
            ⚙ Workflows{userWorkflows.workflows.length > 0 ? ` (${userWorkflows.workflows.length})` : ''}
          </button>
          <button
            type="button"
            className="add-pr-entry-button"
            onClick={() => setAddPrModalOpen(true)}
            title="Track a PR by URL"
          >
            + Add PR
          </button>
        </div>
      )}

      {addPrModalOpen && (
        <>
          <div className="drawer-backdrop" onClick={() => setAddPrModalOpen(false)} aria-hidden="true" />
          <div className="add-pr-modal" role="dialog" aria-label="Add PR">
            <header className="add-pr-modal-header">
              <h2>Add PR(s)</h2>
              <button
                type="button"
                className="add-pr-modal-close"
                onClick={() => setAddPrModalOpen(false)}
                aria-label="Close"
              >×</button>
            </header>
            <p className="add-pr-modal-hint">Paste one or more GitHub PR URLs, one per line.</p>
            <AddPRBar
              onAdd={async (urls) => {
                await handleAddMine(urls);
                setAddPrModalOpen(false);
              }}
              defaultRepo={pasteDefaultRepo}
              pasteRepoCandidates={pasteRepoCandidates}
            />
          </div>
        </>
      )}

      <WorkflowsManager
        open={workflowsManagerOpen}
        onClose={() => setWorkflowsManagerOpen(false)}
        workflows={userWorkflows.workflows}
        onUpsert={userWorkflows.upsert}
        onRemove={userWorkflows.remove}
      />

      {tab !== 'issues2' && tab !== 'calendar' && tab !== 'workers' && <PRList
        prs={activePRs}
        mode={mode}
        onOpen={setCurrent}
        aiStateFor={prChat.badgeFor}
        // ConflictBadge becomes interactive when a click handler is wired —
        // we always pass these so any conflicting PR can be resolved from
        // the row, regardless of tab.
        conflictStateFor={(t) => conflictResolutions.stateFor(t)}
        onResolveConflicts={(t) => resolveConflicts({ ...t })}
        ciFixStateFor={(t) => ciFixes.stateFor(t)}
        rebasingFor={(t) => rebasesRunning.has(`${t.owner}/${t.repo}#${t.number}`)}
        onOpenCiChecks={(t) => setCiChecksTarget(t)}
        showCopyLink={tab === 'mine'}
        workflows={tab === 'mine' ? mergedWorkflows : undefined}
        workflowStateFor={tab === 'mine' ? workflowRuns.stateFor : undefined}
        onRunWorkflow={tab === 'mine' ? (w, pr) => void runOneWorkflow(w, pr) : undefined}
        freshEyes={APP_CONFIG.freshEyesLabel && APP_CONFIG.freshEyesRepos.length > 0 ? {
          label: APP_CONFIG.freshEyesLabel,
          repos: APP_CONFIG.freshEyesRepos,
          onRequest: async (id) => {
            const label = APP_CONFIG.freshEyesLabel;
            const prRef = `${id.owner}/${id.repo}#${id.number}`;
            const target = activePRs.find((p) => p.owner === id.owner && p.repo === id.repo && p.number === id.number);
            // Optimistic label patch so the eye icon hides immediately;
            // the auto-refresh will confirm from GitHub.
            const optimisticLabels = target ? [...target.labels, { name: label, color: 'ededed' }] : undefined;
            const inMine = !!target && minePRs.prs.some((p) => same(p, id));
            const inAdded = !!target && mineAddedPRs.prs.some((p) => same(p, id));
            if (target && optimisticLabels) {
              if (inMine) minePRs.update(target, { labels: optimisticLabels });
              if (inAdded) mineAddedPRs.update(target, { labels: optimisticLabels });
            }
            try {
              await api.addLabels(id.owner, id.repo, id.number, [label], { mode: 'add' });
              addToast('success', `Requested fresh-eyes review on ${prRef}`);
            } catch (e) {
              // Revert the optimistic patch on failure.
              if (target) {
                if (inMine) minePRs.update(target, { labels: target.labels });
                if (inAdded) mineAddedPRs.update(target, { labels: target.labels });
              }
              addToast('error', `Couldn't apply "${label}" on ${prRef}: ${(e as Error).message}`);
              throw e;
            }
          },
        } : undefined}
        onToggleAutoMerge={tab === 'mine' || tab === 'my' ? (id) => {
          const target = activePRs.find((p) => p.owner === id.owner && p.repo === id.repo && p.number === id.number);
          const isTrunk = (APP_CONFIG.trunkMergeRepos ?? []).includes(id.repo);
          // Optimistic flip. If the PR is already approved when enabling, also
          // assume it'll land straight in the merge queue (amber state) — that's
          // what GitHub does in practice. After the API call succeeds we refetch
          // meta to confirm the actual state. For Trunk repos GitHub doesn't
          // surface the queue state, so we skip the refetch and let the
          // optimistic flag carry until the next auto-refresh.
          const nextEnabled = !id.currentlyEnabled;
          const isApproved = target?.ghStatus === 'approved';
          const optimisticPatch = nextEnabled
            ? { autoMergeEnabled: true, mergeQueueQueued: isApproved }
            : { autoMergeEnabled: false, mergeQueueQueued: false };
          const inMine = !!target && minePRs.prs.some((p) => same(p, id));
          const inAdded = !!target && mineAddedPRs.prs.some((p) => same(p, id));
          const inTracked = !!target && myPRs.prs.some((p) => same(p, id));
          if (target && inMine) minePRs.update(target, optimisticPatch);
          if (target && inAdded) mineAddedPRs.update(target, optimisticPatch);
          if (target && inTracked) myPRs.update(target, optimisticPatch);
          const prRef = `${id.owner}/${id.repo}#${id.number}`;
          const apiCall = isTrunk
            ? api.trunkMerge(id.owner, id.repo, id.number, { action: id.currentlyEnabled ? 'cancel' : 'enable' })
            : (id.currentlyEnabled
              ? api.disableAutoMerge(id.owner, id.repo, id.number)
              : api.enableAutoMerge(id.owner, id.repo, id.number));
          apiCall
            .then(async (result) => {
              if (result && 'merged' in result && result.merged) {
                const mergedPatch = { ghStatus: 'merged' as const, autoMergeEnabled: false, mergeQueueQueued: false };
                if (target && inMine) minePRs.update(target, mergedPatch);
                if (target && inAdded) mineAddedPRs.update(target, mergedPatch);
                if (target && inTracked) myPRs.update(target, mergedPatch);
                addToast('success', `Merged ${prRef}`);
                return;
              }
              if (isTrunk) {
                addToast('success', id.currentlyEnabled
                  ? `Posted /trunk cancel on ${prRef}`
                  : `Posted /trunk merge on ${prRef} — Trunk will manage the queue from here`);
                return; // No GH state to refetch for Trunk repos.
              }
              addToast('success', id.currentlyEnabled ? `Cancelled merge-when-ready for ${prRef}` : `Merge when ready enabled for ${prRef}`);
              // Refetch the PR meta to replace the optimistic flags with the
              // authoritative ones. GitHub is eventually-consistent here, so we
              // do an immediate refetch and a delayed one (~2s) to catch the
              // merge-queue state once it lands.
              const sync = async () => {
                if (!target) return;
                try {
                  const meta = await api.getPullRequest(id.owner, id.repo, id.number, { fresh: true });
                  const truth = { autoMergeEnabled: meta.autoMergeRequest != null, mergeQueueQueued: meta.mergeQueueEntry != null };
                  if (inMine) minePRs.update(target, truth);
                  if (inAdded) mineAddedPRs.update(target, truth);
                  if (inTracked) myPRs.update(target, truth);
                } catch { /* keep the optimistic state — better than blanking */ }
              };
              sync();
              setTimeout(sync, 2000);
            })
            .catch((e) => {
              // Revert optimistic flip on failure (both fields).
              const revert = { autoMergeEnabled: id.currentlyEnabled, mergeQueueQueued: !!target?.mergeQueueQueued };
              if (target && inMine) minePRs.update(target, revert);
              if (target && inAdded) mineAddedPRs.update(target, revert);
              if (target && inTracked) myPRs.update(target, revert);
              addToast('error', isTrunk
                ? `Failed to post Trunk comment for ${prRef}: ${(e as Error).message}`
                : `Failed to toggle merge-when-ready for ${prRef}: ${(e as Error).message}`);
            });
        } : undefined}
        {...(tab === 'my' || tab === 'team' || tab === 'oncall'
          ? { selection: { selectedKeys, onToggle: toggleSelect } }
          : tab === 'mine'
          ? {
              // Every row on My PRs is selectable so the Copy-links bulk
              // action covers both authored + pasted entries; the bulk-bar
              // gates Delete to the pasted subset on its own.
              selection: { selectedKeys, onToggle: toggleSelect },
            }
          : {})}
      />}

      {currentTracker && (
        <IssueWorkspace
          key={`${prKey(currentTracker.root)}|${currentTracker.selected ? prKey(currentTracker.selected) : ''}`}
          root={currentTracker.root}
          initialSelected={currentTracker.selected}
          onClose={closeTracker}
          onOpenPr={openPrFromIssue}
          chat={issueChat}
          closeOnEscape={!current && !ciChecksTarget}
          onViewingChange={handleIssueViewing}
        />
      )}

      <CiChecksDrawer
        target={ciChecksTarget}
        onClose={() => setCiChecksTarget(null)}
        onFixCi={ciChecksTarget ? () => fixCi(ciChecksTarget) : undefined}
        ciFixRunning={ciChecksTarget ? ciFixes.stateFor(ciChecksTarget)?.kind === 'running' : false}
        onRebase={ciChecksTarget ? () => rebase(ciChecksTarget) : undefined}
        rebaseRunning={ciChecksTarget ? rebasesRunning.has(`${ciChecksTarget.owner}/${ciChecksTarget.repo}#${ciChecksTarget.number}`) : false}
        // "Ask AI about these N failures" closes the CI drawer and opens the
        // PR drawer's chat with the failures attached and a question prefilled.
        onAskAI={ciChecksTarget ? (prompt) => {
          const target = ciChecksTarget;
          chatRequestNonce.current += 1;
          setChatRequest({
            context: { kind: 'ci', excerpt: prompt.slice(0, CI_EXCERPT_MAX) },
            message: CI_CHAT_MESSAGE,
            nonce: chatRequestNonce.current,
          });
          setCiChecksTarget(null);
          setCurrent(target);
        } : undefined}
      />

      {current && (() => {
        const tracked = activePRs.find((p) => same(p, current));
        const idx = activePRs.findIndex((p) => same(p, current));
        const prevPr = idx > 0 ? activePRs[idx - 1] : null;
        const nextPr = idx >= 0 && idx < activePRs.length - 1 ? activePRs[idx + 1] : null;
        const toIdentity = (p: TrackedPR): Identity => ({
          owner: p.owner,
          repo: p.repo,
          number: p.number,
          source: p.source,
          branch: p.branch,
          localPath: p.localPath,
        });
        return (
          <ReviewDrawer
            current={current}
            prs={activePRs}
            pendingReviewId={currentPendingReviewId}
            reloadNonce={drawerReloadNonce}
            latestGhStatus={tracked?.ghStatus}
            latestCiStatus={tracked?.ciStatus}
            latestCiUrl={tracked?.ciUrl}
            viewedPaths={viewedPaths.getViewedFor(current)}
            onViewedChange={(p, v) => viewedPaths.setViewed(current, p, v)}
            onPendingReviewChange={setPendingReview}
            onMetaLoaded={handleMetaLoaded}
            onAdvance={handleAdvance}
            onNavigatePrev={() => prevPr && setCurrent(toIdentity(prevPr))}
            onNavigateNext={() => nextPr && setCurrent(toIdentity(nextPr))}
            canNavigatePrev={!!prevPr}
            canNavigateNext={!!nextPr}
            onToast={addToast}
            onSetStatus={activeSetStatus}
            onClose={() => setCurrent(null)}
            conflictResolution={conflictResolutions.stateFor(current)}
            onResolveConflicts={() => resolveConflicts(current)}
            onDismissConflictResolution={() => conflictResolutions.dismiss(current)}
            ciFix={ciFixes.stateFor(current)}
            onFixCi={() => fixCi(current)}
            onDismissCiFix={() => ciFixes.dismiss(current)}
            onRebase={() => rebase(current)}
            rebaseRunning={rebasesRunning.has(`${current.owner}/${current.repo}#${current.number}`)}
            onOpenCiChecks={() => setCiChecksTarget({ owner: current.owner, repo: current.repo, number: current.number })}
            workflowRun={workflowRuns.latestForPR(current)}
            workflowLabelOf={(workflowId) => mergedWorkflows.find((w) => w.id === workflowId)?.label ?? workflowId}
            onDismissWorkflowRun={(workflowId) => workflowRuns.dismiss(workflowId, current)}
            chat={prChat.chatFor(current)}
            onChatAsk={(message, context) => prChat.ask(current, message, context)}
            onChatStop={() => prChat.stop(current)}
            onChatRetry={() => prChat.retry(current)}
            onChatClear={() => prChat.clear(current)}
            onChatMarkRead={() => prChat.markRead(current)}
            chatRequest={chatRequest}
            onChatRequestHandled={handleChatRequestHandled}
          />
        );
      })()}
      <NotesFab />
      <NextMeetingFab
        events={visibleEvents}
        hasCalendar={calendar.auth.kind === 'ready'}
        onOpen={() => setTab('calendar')}
      />
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </main>
    </MentionsProvider>
  );
}
