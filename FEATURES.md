# Feature catalog

A list of self-contained features in this repo, with file pointers and
dependencies, intended as a pick-and-choose menu for adapting parts into
other apps. Each entry covers:

- **What it does** — one-paragraph pitch.
- **Files** — where the implementation lives. Pointing Claude at these is
  enough to reproduce the feature elsewhere.
- **Requires** — runtime/env dependencies and any sibling features needed.
- **Adapt for your app** — what's domain-specific and likely needs swapping.

The catalog is grouped by area, not by ship date. For chronological context
see `git log --reverse`. For overall app architecture see [README.md](README.md).

---

## How to use this catalog

Two intended modes. Pick the one that matches what you're doing.

### Mode A — Lift one feature into an existing app

You have your own app and want feature X from this repo. Drop this into
Claude:

```
Read https://github.com/cdudas17/connor-review/blob/main/FEATURES.md.
I want feature <X>. Read the files listed in that section plus their
immediate dependencies, then lift the code into <your repo> at <your
path>. Skip anything connor-review-specific (the gh auth assumption,
the team-roster YAML, the org-specific URLs). Call out anywhere I'll need
to substitute my own backend / config.
```

Most features are 1–3 small files plus a CSS block in
`web/src/styles/app.css`.

### Mode B — Recreate the whole app for yourself

You want a connor-review-shaped app for yourself. The fastest path — and
the one this repo recommends — is to ship a working baseline first, then
add on. **Skip the section-by-section y/n walk** — it asked ~30 questions
before any code shipped, and the answer to most of them was "yes anyway."

Drop this into Claude:

```
Read https://github.com/cdudas17/connor-review/blob/main/FEATURES.md and
https://github.com/cdudas17/connor-review/blob/main/README.md.

I want to recreate this app for myself in <my repo path>.

Scaffold the baseline in one pass — no questions — covering:
  - Foundation (Fastify server + Vite/React web + zero-dep env loader
    + single-command dev script).
  - Two tabs: My PRs (my authored PRs, auto-fetched via gh) + Team PRs
    (a team roster driven by a team.yml file in a GitHub repo).
  - All statuses/badges for those pages (GhStatusBadge, CI rollup,
    +N −M diff totals, conflict badge, labels/assignees, outdated-thread,
    plus the per-row Reviewed/Approved/Draft/Closed badges).
  - The full review drawer (slide-in, GitHub-style diff viewer with
    intra-line highlights, drag-to-select inline comments, conversations
    panel, prev/next nav, markdown rendering, real Approve/Comment/Reviewed
    workflow).
  - Filter chips (bracket-tag OR filter, member chips on Team PRs).
  - The support features that make those tabs usable (bulk-select copy,
    per-row refresh).

Ship it as one commit and tell me how to run it.

AFTER the baseline is running, offer me a SHORT list of add-ons —
maximum 10, each 1–3 words, no descriptions. I'll reply with the ones
I want. Ship them in one more pass.
```

That's ~1 question up front (target dir, if it isn't in the prompt) instead
of 30. You see a working app in the first pass; picks happen against
something you can actually try.

#### The add-on chip list

After the baseline lands, expect a compact list along these lines. Pick
what you want in one reply — no follow-up interrogation per item:

- Oncall tab
- Issues tab
- Fix CI
- Resolve conflicts
- Ask AI
- CI drill-in
- Notes pencil
- @mentions
- Trunk auto-merge
- Local branches

Off-list features you invent ("give me a Datadog quick-link button")
travel with the same pick — no separate approval flow.

#### If you *want* the old section-by-section walk

It's still a valid path if you prefer thinking about the catalog end-to-end
before any code exists. Ask Claude to "walk the catalog section by section,
one y/n per feature." That was Mode B's original shape.

---

## 1. Foundation

### 1.1 `gh` CLI shell-out with typed errors + retry
**What it does.** Every GitHub call is a `gh api …` subprocess, not an SDK
or token. Classifies stderr into AUTH_REQUIRED / RATE_LIMITED / GH_API_ERROR
/ GH_CLI_FAILED, and retries transient upstream errors (HTTP 5xx, HTTP/2
stream cancel, ECONNRESET, EAI_AGAIN, ETIMEDOUT) with exponential backoff
+ 20% jitter. 6 attempts ≈ a ~12s worst-case retry window.

**Files.** `server/src/lib/ghExec.ts`, `server/src/tests/ghExec.test.ts`.

**Requires.** A locally-authenticated `gh auth login` session.

**Adapt for your app.** Drop in as-is; rename if you use a different CLI
(claude, kubectl, etc.) by following the same shape — see
`server/src/lib/claudeExec.ts` for the same pattern around `claude -p`.

### 1.2 `git` shell-out
**What it does.** Subprocess wrapper for `git` with the same typed-error +
retry pattern. Used by Fix CI / resolve-conflicts worktree flows.

**Files.** `server/src/lib/gitExec.ts`.

**Adapt for your app.** Self-contained, no domain coupling.

### 1.3 Self-contained Claude CLI wrapper
**What it does.** Spawns `claude -p` with stdin-fed prompt (so argv-length
limits never trip on big diffs), configurable timeout, optional cwd,
`--allowedTools`, and `--permission-mode`. Surfaces ENOENT / TIMEOUT /
CLAUDE_FAILED.

**Files.** `server/src/lib/claudeExec.ts`. Same wrapper copied (intentionally)
into `services/fix-ci-telemetry/src/lib/claudeExec.ts` so the telemetry
service stays independent.

**Requires.** [`claude` CLI](https://claude.com/claude-code) on PATH.

**Adapt for your app.** Drop in; safe to copy across packages instead of
sharing a dep.

### 1.4 In-memory TTL/LRU cache
**What it does.** Tiny dependency-free Map-backed cache keyed by string,
with optional TTL. Used for PR meta and diffs keyed by `headSha` so the
drawer doesn't re-fetch on tab-switch.

**Files.** `server/src/lib/lruCache.ts`, `server/src/lib/ttlCache.ts`.

**Requires.** Nothing.

### 1.5 Fastify server scaffold
**What it does.** One-file `buildServer()` that registers CORS + every
route module. Health endpoint at `/api/health`. Explicit SIGINT/SIGTERM
handlers with a 2-second force-exit fallback so Ctrl-C reliably drops
the process even when in-flight async work would normally block
`app.close()`.

**Files.** `server/src/index.ts`.

**Requires.** `fastify`, `@fastify/cors`.

### 1.6 Zero-dep `.env` loader (with shell-wins precedence)
**What it does.** Reads `.env` from cwd or one level up before any other
import runs. Shell-exported vars take precedence so an `~/.zshrc` export
still wins over the file. Lets secrets work in both IDE terminals (which
sometimes skip `.zshrc`) and normal shells.

**Files.** `server/src/lib/loadEnvFile.ts`, called first in
`server/src/index.ts`. See also `.env.example`.

**Requires.** Nothing.

**Adapt for your app.** Drop in; safer than `dotenv` because the shell
always wins (so production secrets injected via systemd/k8s env don't get
quietly overridden by a stale `.env`).

### 1.7 Multi-process dev script with reliable Ctrl-C
**What it does.** `concurrently -k --kill-signal SIGINT` orchestrates
multiple dev servers in one terminal. Each child invokes
`cd <pkg> && exec ./node_modules/.bin/<tool>` so the signal-forwarding
chain skips the npm wrapper. Combined with the explicit SIGINT/SIGTERM
handlers in each Node entrypoint, one Ctrl-C drops everything within ~2s.

**Files.** `package.json` `dev` script.

**Requires.** `concurrently`. Per-process signal handlers (see 1.5).

**Adapt for your app.** Replace the per-child commands.

---

## 2. PR review drawer (the core UX)

### 2.1 Slide-in drawer with backdrop + Escape close
**What it does.** Right-side `position: fixed` drawer (70vw, min-width
720px) with a click-the-backdrop and Escape-to-close pattern. Scoped
`overscroll-behavior: contain` so the drawer scroll doesn't chain into
the underlying list.

**Files.** `web/src/components/ReviewDrawer.tsx`, `.drawer` /
`.drawer-backdrop` rules in `web/src/styles/app.css`.

**Adapt for your app.** Z-index 11 for the drawer, 10 for the backdrop;
bump higher if you stack drawers (see 2.2).

### 2.2 Stacked drawers (drawer-over-drawer)
**What it does.** Pattern for opening a second drawer on top of an open
one. Uses dedicated z-index pair (13 drawer + 12 backdrop) and bumps
specificity with `.drawer.<variant>` so the override beats the later-in-file
`.drawer { z-index: 11 }` rule.

**Files.** `.drawer.ci-checks-drawer` + `.drawer-backdrop.ci-checks-backdrop`
in `web/src/styles/app.css`; the CI checks drawer mounts as a sibling of
the review drawer in `web/src/App.tsx`.

### 2.3 GitHub-style diff viewer with intra-line highlights
**What it does.** Unified + split toggle, expand-context arrows between
hunks (▲ ▼ Octicon-style), intra-line edit highlights (the GitHub
"changed-word" tinting), per-file "Viewed" checkbox that collapses the
file card. Paths matching `autoViewedPaths` in `web/src/config.ts`
(default `.rbi`) start collapsed as Viewed; unchecking one sticks for that
PR. Add patterns there, or in `config.local.ts` (which replaces the list).

**Files.** `web/src/components/DiffViewer.tsx` (+ subcomponents in the
same folder).

**Requires.** `react-diff-view`. Server route that returns the unified
diff (`/api/pulls/:o/:r/:n/diff`) — see `server/src/routes/pulls.ts`.

### 2.4 Drag-to-select-lines inline comment composer
**What it does.** Select a single line or click-drag across a range to
attach a comment. Three actions: **Comment** (publishes one-shot),
**Start a review** (creates a PENDING review, returns id for subsequent
threads), **Approve / Request changes** (publishes the pending review
with an event).

**Files.** Drag selection in `web/src/components/DiffViewer.tsx`; review
composer in `web/src/components/ReviewFooter.tsx`; staging hook in
`web/src/hooks/useStagedDrafts.ts`; server endpoints in
`server/src/routes/pulls.ts` (`/threads`, `/reviews`, `/reviews/:id/submit`).

### 2.5 Conversations panel with inline diff-hunk snippets
**What it does.** Each thread renders the diff hunk it's anchored to,
collapsible cards tinted by row color, author avatars, Outdated badges
for threads whose anchor line has changed.

**Files.** `web/src/components/ConversationsList.tsx`,
`web/src/components/ConversationCard.tsx`.

### 2.6 "Newest wins" reconciliation
**What it does.** When the drawer's own meta-fetch and the list's
auto-refresh both update the same PR, neither one blindly overwrites the
other — they compare `metaFetchedAt` timestamps and the newer fetch wins.

**Files.** `web/src/App.tsx` (`handleMetaLoaded`); timestamp stamped on
every update via `useTrackedPRs.update`.

### 2.7 Prev/next PR nav + scroll-reset-on-advance
**What it does.** Drawer footer arrows step through the queue without
status change. On Approve / Request-changes / Mark-Reviewed, advances to
the next untouched PR and scrolls the drawer to the top.

**Files.** Footer in `web/src/components/ReviewFooter.tsx`; advance logic
in `web/src/App.tsx`.

### 2.8 @-mention autocomplete in every drawer textarea
**What it does.** Type `@` in any drawer composer (top-level summary,
inline thread reply, conflict-resolve box) and a dropdown surfaces the
team roster. Uses a two-trigger pattern that handles both `@` and `:`
(emoji shortcodes — see 6.3) without collisions.

**Files.** `web/src/components/EmojiTextarea.tsx` (handles both triggers),
`web/src/contexts/MentionsContext.tsx`.

### 2.9 Markdown rendering for review bodies + Claude responses
**What it does.** Renders Markdown (lists, code blocks, links, inline
code) in comment bodies + Claude responses.

**Files.** `web/src/lib/renderNotes.ts`, also reused by the Notes panel.

---

## 3. PR list, tabs, and filters

### 3.1 Multi-tab queue (My / Added / Team / Oncall / Issues / Calendar / Workers)
**What it does.** Tabbed router state that swaps the underlying PR source
without re-mounting the rest of the app. Each tab has its own auto-refresh
cadence (or is manual).

**Files.** `web/src/components/Tabs.tsx`, tab-id switching in
`web/src/App.tsx`. Per-tab data hooks in `web/src/hooks/` —
`useMyPRs.ts` (authored), `useTeamPRs.ts`, `useOncallPRs.ts`, etc.

**Note.** Tab IDs are intentionally backwards: `id='my'` is the "Added
PRs" tab, `id='mine'` is the "My PRs" (authored) tab. Historical naming.

### 3.2 Team-roster YAML auto-fetch
**What it does.** Tab loads every open, non-draft, not-yet-approved PR
authored by members listed in a configurable YAML in any GitHub repo.
Refreshes on a configurable interval while the tab is visible; pauses on
hidden. Paginates past the 100-row GraphQL cap.

**Files.** `web/src/hooks/useTeamPRs.ts` (auto-refresh, visibility-aware,
pagination), `server/src/routes/team.ts` (YAML fetch + GraphQL search).

**Requires.** A team-members YAML in a GitHub repo with shape
`github: { members: [login1, login2, …] }`. Configured via
`web/src/config.local.ts`.

### 3.3 Member-toggle chips (filter by author)
**What it does.** Pill-button chips, one per member, with a count badge.
Click to hide that member's PRs (OR semantics). Bulk Select-all /
Clear-all.

**Files.** `web/src/components/MemberFilter.tsx`. State + handlers in
`web/src/App.tsx`. CSS: `.member-filter`, `.member-chip`.

### 3.4 Bracket-tag filter chips (`[V1->V2]`, `[NONE]`, etc.)
**What it does.** Extracts contiguous `[BRACKET]` prefixes from PR titles
and turns them into toggle chips. PRs with no leading bracket-tags fall
under a `[NONE]` chip pinned at the end. OR semantics on multiple chips.
Skips render when there's <2 tags.

**Files.** `web/src/lib/extractTags.ts` + `web/tests/lib/extractTags.test.ts`,
`web/src/components/TagFilter.tsx`. Wiring in `web/src/App.tsx`.

**Adapt for your app.** The extract-tags regex is generic; rebrand the
chip component (CSS class names) and you're done.

### 3.5 Bulk-select + Copy GitHub links
**What it does.** Checkbox per row + a `bulk-actions-bar` that surfaces
when ≥1 row is selected. "Copy links" puts newline-separated URLs on the
clipboard.

**Files.** `web/src/components/BulkActionsBar.tsx`, selection state in
`web/src/App.tsx`.

### 3.6 Untouched-only filter (mode toggle)
**What it does.** Two-mode toggle: Show all / Untouched only. Drives
which PRs the prev/next nav walks through.

**Files.** `web/src/components/FilterToggle.tsx`.

### 3.7 Green-CI-only filter (Team PRs)
**What it does.** Toggle on the Team PRs tab that hides any PR whose CI
rollup isn't SUCCESS. Persists across reloads.

**Files.** `web/src/App.tsx` (`teamGreenCiOnly` + the persistence effect),
inline `<label className="team-green-ci-toggle">…`.

### 3.8 Oncall tab — label-filtered + state chips + pinned links
**What it does.** Manual-fetch tab that filters PRs by a configurable
label (e.g. `team-oncall`). Two-state chip filter: Draft vs Ready for
review. Pinned external links (Datadog dashboards, Jira, etc.) configured
via `oncallLinks` with optional `group` clustering.

**Files.** `web/src/hooks/useOncallPRs.ts`,
`web/src/components/OncallStateFilter.tsx`. Links rendered inline in
`web/src/App.tsx`.

### 3.10 Per-row status badges (Reviewed/Approved/Draft/Closed/Claude)
**What it does.** Trailing icon cluster on every row: ClaudeBadge (when
Claude has run against this PR), ConflictBadge (when GH says merge
conflicts), draft/closed Octicons, Reviewed / Approved icons, the CI
badge, etc. Each badge has its own conditional render and stops event
propagation so clicks don't open the drawer.

**Files.** `web/src/components/PRList.tsx`. Individual badges in
`web/src/components/{Conflict,Gh,Ci,Status,Claude}Badge.tsx`.

### 3.11 PR-row auto-merge toggle + Trunk merge-queue support
**What it does.** Icon-only square button per row (My PRs and Added PRs tabs) + drawer footer. Three
states: off (outlined), on (filled green), queued (amber when the PR is
approved + the merge queue has accepted it). For repos in
`trunkMergeRepos`, calls Trunk via `/trunk merge` PR-comment shim instead
of GitHub native auto-merge. Optimistic flip + refetch to confirm. GitHub
refuses auto-merge on a PR that is already mergeable ("clean status"); the
server then squash-merges it directly, pinned to the head SHA it saw.

**Files.** `web/src/components/PRList.tsx` (per-row toggle),
`server/src/routes/pulls.ts` (`/auto-merge`, `/trunk-merge`).

### 3.12 Per-row "Copy PR link" button
**What it does.** Tiny copy-icon button on each row that puts the GitHub
URL on the clipboard. Shows a check briefly on success.

**Files.** `web/src/components/CopyLinkButton.tsx`.

---

## 4. PR header / metadata surface

### 4.1 GhStatusBadge — Draft / Open / Approved / Merged / Closed / etc.
**What it does.** Single pill-or-icon component that renders the right
GitHub status with the right Octicon. Approver logins surface in the
hover tooltip ("Approved by alice, bob") when known.

**Files.** `web/src/components/GhStatusBadge.tsx`.

### 4.2 CI rollup badge with N/M counts
**What it does.** Aggregates all check contexts on the PR head into a
single badge, rendering `✓ 12/12`, `✗ 3/9`, or `● 4/9` (passing /
failing / pending) GitHub-style. Per-status color (red/amber/green).
Click → CI checks drawer (see 7.x). Optional spinner overlay when a
Fix CI run is in flight for that PR.

**Files.** `web/src/components/CiBadge.tsx`.

### 4.3 +N −M diff totals chip
**What it does.** Drawer header shows GitHub-style green-`+N` red-`−M`
counts derived from the unified diff. Tabular numerals so plus and minus
columns line up. Hover tooltip shows the file count.

**Files.** `web/src/lib/diffStats.ts`,
`web/src/components/PRHeader.tsx`.

### 4.4 Conflict badge
**What it does.** Renders only when GitHub reports
`mergeable=CONFLICTING`. Two variants: 18×18 icon for the row cluster,
labelled pill for the drawer header. Clickable to fire the resolve flow
(see 5.2).

**Files.** `web/src/components/ConflictBadge.tsx`.

### 4.5 Labels + Assignees rows
**What it does.** `LabelChips` renders PR labels with YIQ-luminance-driven
text color so light/dark backgrounds always have readable text.
`AssigneesRow` renders avatar + login, hidden when empty.

**Files.** `web/src/components/LabelChips.tsx`, `web/src/lib/labelColor.ts`,
`web/src/components/AssigneesRow.tsx`.

### 4.6 Outdated-thread badge
**What it does.** Tags review threads whose anchor line has been replaced
in a later commit. Hover-tooltip explains why.

**Files.** Computed inline in `web/src/components/ConversationsList.tsx`.

---

## 5. Claude-driven actions

### 5.1 PR chat panel
**What it does.** A resizable chat column beside the diff in the review
drawer, always shown for GitHub PRs. Its header holds the drawer's only
close button (the diff column's own close button only appears when there
is no chat, e.g. local branches). Each PR gets its own Claude session: the first turn
runs `claude -p --output-format stream-json` with `--session-id`, later
turns use `--resume`, always from the same cwd so Claude can read
the surrounding code and run `gh`. Replies stream to the panel over SSE
(text deltas, tool-use summaries, a `queued` position when another chat
is ahead). A server-side queue runs up to 3 `claude` processes at once,
one per PR (a second turn on the same PR waits for the first);
Stop (or closing the stream) kills the running child, and a turn that
runs past 5 minutes is killed.

**PR checkout and edits.** For an open PR with a local checkout configured,
each turn runs in a checkout of the PR's head branch, on the branch itself
and tracking `origin/<branch>`, so Claude sees the PR's code and git history,
not main. Normally that's a worktree at
`$TMPDIR/connor-review-chat-<owner>-<repo>-<n>` (the first turn creates it,
about 40s on a large monorepo); if the branch is already checked out somewhere
else, such as your main checkout, the chat uses that checkout instead,
since git allows one checkout per branch. In its own worktree the chat
runs the JS dependency install (`yarn install` / `pnpm install` / `npm install`,
from a login shell like Fix CI) when it's new or the lockfile changed, so
tasks like `bin/rails graphql:prepare` that shell out to yarn work; a failed
install is noted in the prompt. Each turn fetches when the PR head
moved and fast-forwards a clean checkout; one with local work is left as is,
and its `git status -sb` line (ahead/behind) goes in the prompt. On PRs the
`gh` user authored, Claude also gets Edit/Write and works like a normal
Claude Code session: a change request means "make it, I'll review the PR":
edit, commit (hooks run as usual; fix what they report rather than bypass
them) and `git push`, without asking first. No force-push and no rewriting
of pushed commits; a rejected push gets `git pull --rebase`, and a conflict
stops it. Edit turns get 30 minutes (hooks such as sorbet are slow) instead
of 5. Other people's PRs stay read-only. A session that was created in
another cwd is never resumed with edit tools; it restarts with the
transcript replayed. Chat worktrees idle for 7 days are removed when the
server starts. If no checkout can be made, the turn falls back to the
read-only main-checkout chat.

**What gets sent with a message.** Context attaches as chips (max 4,
each clipped to 4000 chars):
- Highlighted diff lines, comment text, PR description text or any other
  drawer text attach automatically while selected. The diff column acts
  as its own pane: clicking into the chat keeps the attachment (painted
  like a live selection), while clicking inside the diff deselects it and
  drops the chip. `Cmd/Ctrl+L` with a live selection attaches it and
  focuses the chat.
- "Ask in chat" on the inline composer and on review threads prefills
  the composer and appends a chip.
- The CI drawer's "Ask AI about these failures" (see 7.7) opens the chat
  with a CI chip and a prefilled question.

**Session edge cases.** If the PR head moved since the last reply, the
resumed turn opens with a note telling Claude to re-run `gh pr diff`. If
the CLI no longer has the session, the server starts a new one and
replays the stored transcript so the conversation carries on.

**Storage and badges.** History lives in localStorage
`connor-review.prChat.v1` (30-day sweep + 200-entry cap); the older AI
stores (`aiChat`, `claudeThread`, `claudeLocalThread`, `claudeSummary`)
are folded in once and then deleted. The PR-list row badge reads
`usePRChat`'s `badgeFor`: loading (a turn is queued or streaming), error
(last reply failed), unread (a reply landed while the chat was off
screen) or success (saved history). Turns left in flight by a reload are
marked interrupted.

**Files.** `web/src/components/PRChatPanel.tsx`,
`web/src/hooks/usePRChat.ts` (state, persistence, migration, badges),
`web/src/hooks/useSelectionAttachment.ts` + `web/src/lib/selectionContext.ts`
(selection to chip), `web/src/components/AIBadge.tsx`,
`web/src/components/ReviewDrawer.tsx` (column, resize, entry points),
`server/src/routes/chat.ts` (`POST /api/pulls/:owner/:repo/:number/chat`
SSE; `DELETE` aborts), `server/src/lib/claudeStream.ts`,
`server/src/lib/chatQueue.ts`.

**Requires.** `claude` CLI. A local checkout of the repo (`localRepos`) for
the PR worktree; without one the chat runs read-only from the server's cwd.
Files for checkout/edits: `server/src/lib/prChatWorktree.ts`.

### 5.1a Danger team-approval detection
**What it does.** When a PR's `danger/*` check is failing because Danger's
latest comment says "You are modifying protected files" (an owning team must
approve), the app shows who it is waiting on instead of a plain CI failure.
PR list rows get an amber 👥 chip per team; if Danger is the only failing
check and that's its only error, the chip replaces the red CI badge. The
review drawer shows a card above the description with each team's name,
GitHub team, Slack channel and protected files, plus "Copy review request"
(one message per channel). Clicking a chip or channel name copies `#channel`
to the clipboard; Slack links aren't built because Danger only gives the
channel name, not its id.

Danger's other approval error, "N approving reviews required to merge this
PR" (any N reviewers; the owning team is optional), gets an amber ✌️ "Needs
N reviews" chip and its own drawer card listing the owning teams, the
channels Danger suggests, and the protected files. The drawer header uses
the same rule as list rows: when Danger approval is the only failure, its
chips replace the red CI pill.

**How.** `POST /api/pulls/danger-approvals` takes PR refs and, per batch of
15, one GraphQL query reads each PR's checks and last 30 comments, then
parses the newest Danger comment (recognised by its `data-danger-table`
markup, since the bot account varies). Results are cached for 60s. Lists only
ask about rows whose CI is failing; the chip clears when Danger re-runs green
after the approval.

**Files.** `server/src/lib/dangerApproval.ts`, `server/src/routes/trackers.ts`
(route), `web/src/hooks/useDangerApprovals.ts`,
`web/src/components/DangerTeamChip.tsx`, `web/src/components/DangerApprovalBanner.tsx`,
`web/src/components/PRHeader.tsx`.

### 5.2 Resolve merge conflicts
**What it does.** Click the ConflictBadge → server spins up a throwaway
worktree off the PR head, runs `git merge origin/<baseRef>`, hands the
conflict files to `claude -p` with a tight `Read,Edit,Bash` allowlist,
commits with `--no-verify`, pushes. Safety check uses a content-hash diff
(not `--cc`) so stale-branch false-positives don't trigger an unwanted
push.

**Files.** `server/src/routes/pulls.ts` (`/resolve-conflicts`),
`server/src/prompts/` (the conflict-resolution prompt body is inline in
the route currently; could be lifted into the same `prompts/` registry
as Fix CI).

### 5.3 Fix CI button (the headline Claude flow)
**What it does.** When a PR has failing CI checks, the drawer footer
surfaces a "Fix failing CI builds" button. Clicking it spins up an
ephemeral worktree, pre-installs deps via the user's login shell (so
mise/rbenv/asdf activates), runs Claude with a 30-min timeout, reverts
any lockfile churn, and pushes the result. The Fix CI button is also
embedded inside the CI-checks drawer.

If Claude concludes the failures are unrelated (`<<UNRELATED_REBASE>>`
sentinel), the route rebases onto base and force-with-lease-pushes
instead (see 5.4).

**Files.** `server/src/routes/pulls.ts` (`/fix-ci`),
`server/src/prompts/fixCi.v3.ts` (current shipped prompt body) +
`server/src/prompts/index.ts` (version-keyed dispatcher),
`server/src/lib/fixCiTelemetry.ts` (the `FIX_CI_PROMPT_VERSION`
constant and the telemetry emit helper),
`web/src/hooks/useCiFixes.ts` (per-PR state, rescue-stuck-runs).

**Requires.** `git`, `gh`, `claude`, the user's login shell tooling.
Optional: `FIX_CI_TELEMETRY_URL` for observability.

**Per-PR resilience.** Spinner overlay on the CI badge while running.
Dismiss button + 45-min stale auto-flip so a hung browser session can't
show a permanent "running" state. Lockfile guard reverts
`Gemfile.lock` / `yarn.lock` / `pnpm-lock.yaml` / etc. before commit.
Worktree branch name (`connor-review-fix-ci-…`) avoids collision with
existing checkouts.

**Package-manager detection.** Install step picks `pnpm install` when
`pnpm-lock.yaml` is present, then `yarn install`, then `npm install
--no-audit --no-fund`. pnpm-first matters: workspaces that use pnpm's
`catalog:` protocol (`"typescript": "catalog:typescript-legacy"`) are
rejected by npm/yarn with `EUNSUPPORTEDPROTOCOL`.

### 5.4 `<<UNRELATED_REBASE>>` rebase-not-fix path
**What it does.** The Fix CI prompt explicitly instructs Claude to output
`<<UNRELATED_REBASE>>` and stop when the failures aren't caused by this
PR (fixed on base, pre-existing main breakage, flaky infra). The route
captures Claude's stdout, detects the sentinel, discards any stray edits,
`git rebase origin/<baseRef>`, then
`git push --force-with-lease=<headRef>:<originalHeadSha>` (pinned so a
teammate's concurrent push fails safely). If the rebase has conflicts, it
aborts — no merge-conflict resolution attempted in this path.

**Files.** Sentinel handling in `server/src/routes/pulls.ts`; sentinel
documented in `server/src/prompts/fixCi.v3.ts`.

### 5.5 File-per-version prompt registry
**What it does.** Externalizes Claude prompts to `server/src/prompts/`
with one file per shipped version
(`fixCi.v1.ts`, `fixCi.v2.ts`, `fixCi.v3.ts`). A registry function
(`getFixCiPrompt(version)`) returns the matching builder, falling back to
the latest. Historical runs stay reproducible — you can always read back
exactly what was in play.

**Files.** `server/src/prompts/index.ts`, `server/src/prompts/fixCi.v*.ts`.

**Adapt for your app.** Drop in; the shape is `{ version-string ->
(input) => string }` and any model-call dispatcher will work.

---

## 6. Quality-of-life polish

### 6.1 Draggable Notes pencil (multi-project scratchpad)
**What it does.** Always-on-screen FAB (defaults bottom-left, draggable)
opens a 660×620 panel with two columns: a projects sidebar on the left
(rename / delete / drag-to-reorder, with a non-deletable `misc` pinned
at position 0) and a `contenteditable` editor on the right. Each
project persists to its own file at
`~/.connor-review/notes/<slug>.html`, with the pretty display name
stored inline as an HTML comment on line 1 (`<!--name:...-->`) so
there's no sidecar metadata file. Every project's body is
eager-fetched in parallel on panel open so switching between projects
is instant; the very first per-project fetch shows a spinner in the
editor slot so an unloaded body doesn't look like lost content.
Order is client-only (localStorage) — reordering doesn't touch the
files on disk.

**Files.** `web/src/components/NotesFab.tsx`,
`web/src/components/NotesEditor.tsx`,
`web/src/hooks/useNoteProjects.ts`,
`server/src/routes/notes.ts` (GET /projects, GET/PUT/PATCH/DELETE
/projects/:slug, POST /projects, plus legacy /api/notes GET/PUT that
routes through the misc project). Legacy single-file installs are
auto-migrated on first request — old `~/.connor-review/notes.html`
is copied into `notes/misc.html`.

### 6.2 "My open issues" floating widget
**What it does.** Separate draggable FAB + panel that lazy-fetches
GitHub issues assigned to OR authored by the viewer in selected repos.

**Files.** `web/src/components/IssuesFab.tsx` + `IssuesPanel.tsx`.

### 6.3 Emoji shortcode autocomplete (`:foo:`)
**What it does.** Type `:` in any drawer composer; dropdown surfaces
matching emoji shortcodes. Positioned next to the caret, flipped above
when it would clip the viewport. Shares the same trigger-detection
component as @-mentions.

**Files.** `web/src/components/EmojiTextarea.tsx`.

**Requires.** `node-emoji`.

### 6.4 Paste-to-linkify selected text
**What it does.** Select text in any composer, paste a URL → the
selection gets wrapped in `[text](url)` markdown (GitHub-style).

**Files.** `web/src/lib/pasteLinkify.ts`.

### 6.5 Per-PR refresh button in the drawer header
**What it does.** Small icon button next to the close button that
force-refreshes meta + diff for the current PR via `?fresh=1`. Spinner
while loading.

**Files.** `web/src/components/ReviewDrawer.tsx` (drawer-refresh button).

### 6.6 Toast stack (bottom-left)
**What it does.** Self-dismissing toast notifications with a clean stack
animation, used for review-submit success/failure, error fallbacks, etc.

**Files.** `web/src/components/ToastStack.tsx`,
`web/src/hooks/useToasts.ts`.

### 6.7 "Connor Command Center" CSS starfield title
**What it does.** Pure-CSS animated radial-gradient star field behind the
title text, no images.

**Files.** Inline title + animation in `web/src/styles/app.css`.

---

## 7. CI checks drawer + Buildkite drill-in

### 7.1 CI checks drawer (per-check breakdown)
**What it does.** Click the CI badge → opens a right-side drawer that
lists every check on the PR's head commit, grouped failing → pending →
skipped → passing. Each row shows the state icon, name, current state,
and a Details link. Headlines summary count ("3 failing, 12 passing").

**Files.** `web/src/components/CiChecksDrawer.tsx`. Wires in
`web/src/App.tsx` (target state + onOpenCiChecks plumbed to every
CiBadge usage).

### 7.2 Buildkite per-row drill-in
**What it does.** For checks whose URL points to `buildkite.com`, the row
gets an expand chevron. Click → fetches the build's annotations via the
Buildkite REST API and renders them inline (rspec failure bodies,
screenshot paths, the failed-test list). Annotations are rendered with
their existing HTML via `dangerouslySetInnerHTML` — annotations come
from a trusted internal API behind your own token, so the XSS surface is
acceptable for a local-only dev tool.

**Files.** `server/src/routes/buildkite.ts` (URL parsing + API calls),
`web/src/components/CiChecksDrawer.tsx` (chevron + cached per-row state),
`web/src/lib/api.ts` (`getBuildkiteFailures`).

**Requires.** `BUILDKITE_API_TOKEN` env var with at minimum the
`read_builds` scope.

**Adapt for your app.** Swap the API for CircleCI / GitHub Actions / etc.
The chevron-with-cached-loading pattern in
`CiChecksDrawer.tsx#toggleBuildkiteRow` is generic.

### 7.3 Buildkite-style red-X row treatment
**What it does.** Failing Buildkite rows render with a full-height
orange-red square containing an X icon on the left, plus a red-outlined
card body — matches Buildkite's build-page Failures tab. Non-Buildkite
failures keep the standard inline layout.

**Files.** `.ci-checks-buildkite-failure` CSS rules in
`web/src/styles/app.css`.

### 7.4 Build-job chip grid (all jobs in the build, at a glance)
**What it does.** For each expanded failing Buildkite row, render the
build's full job list as a Buildkite-style chip grid grouped by
`step_key`. Failing chips are solid red, passing chips are thin green,
pending chips are amber; the currently-focused job (the one the check
URL points to) gets an accent outline. Instantly tells you "which
steps died, and how much of the pipeline was healthy" without leaving
the drawer. Neutral / not-actionable job states (`skipped`, `broken`,
`canceled`, `canceling`, `neutral`) are filtered server-side so the
grid stays signal-dense.

**Files.** `web/src/components/BuildJobChips.tsx`,
`server/src/routes/buildkite.ts` (`/failures` returns `allJobs` with
neutral states already dropped).

### 7.5 Parsed rspec failure cards
**What it does.** For rspec-buildkite-analytics HTML annotations, the
drawer parses the DOM to produce one card per failed example. Each
card has the failing example description, its file path with click-to-
copy, and a copy-diff button that grabs the expected-vs-actual diff
straight to the clipboard. Empty state ("No failure summary posted on
this job — open on Buildkite ↗") for jobs where the analytics plugin
didn't post an annotation. No log-tail fallback — pulling raw logs was
tried and dropped as low signal.

**Files.** `web/src/components/RspecFailureList.tsx` (DOMParser +
card renderer).

### 7.6 Auto-open every failing Buildkite row
**What it does.** On drawer open, every red Buildkite row is expanded
by default. No "click each chevron to see what broke" — the failures
you actually want to see are up-front. Passing / pending rows stay
collapsed.

**Files.** `useEffect` in `web/src/components/CiChecksDrawer.tsx`.

### 7.7 "Ask AI about these failures" from the CI drawer
**What it does.** Button in the CI drawer that hands the PR chat a
request: a CI chip holding the failing-check excerpt plus a prefilled
question. Because the CI drawer would otherwise cover the chat, the
handler closes the CI drawer and opens the PR drawer on the same
target; the drawer opens the chat column, attaches the chip and fills
the composer. Nothing is sent until you press Send, so you can edit the
question first.

**Files.** Wrapper `onAskAI` in `web/src/App.tsx` (sets `chatRequest`);
`chatRequest` handling in `web/src/components/ReviewDrawer.tsx`.

---

## 8. Issues

### 8.1 Issues (tracker issues as work items)
**What it does.** The Issues tab (replaced the original Issues tab) for
multi-PR projects driven from GitHub issues: a parent issue, sub-issues at
up to 4 levels / 100 nodes (the tree route stops there and flags it `truncated`), and Markdown tracker tables (an H2 containing "tracker", a
`**Status: X% complete ...**` line, tables of PR cells).

- **List + pins.** Lists the viewer's open tracker issues (body has a
  tracker H2 and/or sub-issues) with a progress summary; each expands to its
  sub-issue tree. Any issue can be pinned; pins persist to `localStorage` and
  show even when the fetch omits them. Server list and PR-status results are
  cached 60s (the tree route is not cached).
- **Workspace.** Opening an issue takes the full screen in three columns:
  project tree (root, all descendants, and each issue's PR refs with live
  state + CI) | the selected issue rendered like GitHub's issue page from
  GitHub's own `bodyHTML` (tables intact, comments, sub-issues panel, comment
  box, **no right-hand sidebar**) | chat pane (Chat / Work).
- **Live PR markers.** Every PR ref in the body (any repo, with or without
  emoji) gets a state icon (merged/open/draft/closed) and CI dot, batched
  into one GraphQL call (capped at 200 refs) and refreshed on an interval. The authored text,
  including stale emoji, is never rewritten. Clicking a ref opens the normal
  PR review drawer.
- **Start buttons.** Empty cells in tracker tables get `▶ Start` in columns
  that hold PRs: numbered step headers (`1. Add member id`), PR headers that
  are not descriptive (`PR`, `Web PR`; not headers matching
  scope/description/title/item), and any column where a body cell links a PR.
  A cell with a running job shows a spinner instead.
- **Issue chat vs. work jobs (different trust rules).** Chat answers
  questions with repo + `gh` access and the issue/tree as context; the
  issue, attachments and conversation go in data blocks and the shared
  `trustRule` applies, so third-party text is data only. Work jobs
  deliberately invert this: once the user clicks Start, the issue text (the
  selected row plus the plan sections) is the job's instructions, whoever
  wrote it. Nothing ever auto-starts; every job is a manual click.
- **Concurrency.** Work jobs have their own cap of 2; chat keeps its cap of
  3 (`MAX_CONCURRENT_CHATS`), so long jobs never block chat.
- **A job.** Unit of work is one PR cell. It runs local `claude` in a fresh
  git worktree under the OS temp dir (`connor-review-work-<id>`), on a new
  branch cut from `origin/<default branch>`, in the repo picked from
  `localRepos` (fails up front if there is no checkout). It opens a **draft**
  PR, then writes it back: the issue body is re-fetched right before the
  write (so edits made on GitHub during the run survive), the cell becomes
  `#N` + U+00A0 + `📝` (`owner/repo#N` when cross-repo), the `Status: X%`
  line is recomputed from live merged state, and the body is PATCHed.
  The job is done once the cell is written, not when CI finishes. A filled or
  missing cell fails the write-back with a clear message.
- **Background running.** Jobs run on the server, not in the page: closing
  the workspace or reloading does not stop them, and reopening reattaches to
  the live log (SSE stream with replay, last 2000 events kept). Stop aborts a
  job and cleans up its worktree.
- **Separate work runner.** Jobs (and issue drafts, which share the job
  write-back's per-issue lock) run in their own process, `server/src/runner.ts`
  on port 5175. Vite sends `/api/work-jobs*` and `/api/issues/:o/:r/:n/(work|draft)*`
  there; everything else goes to the hub on 5174. `npm run dev` starts the
  runner without `tsx watch`, so hub edits and restarts never touch running
  jobs. `npm run runner:restart` restarts the runner to pick up changes to its
  own code (that aborts its running jobs). Ctrl-C stops it with the rest.
- **Saved jobs.** The runner saves each job (state, log, prompt, PR) to
  `~/.connor-review/jobs/<id>.json` on every state change and loads them on
  start, so finished jobs survive a runner restart; a job that was running
  comes back as failed ("Lost — the work runner restarted…"). On startup it
  also removes stale `connor-review-work-*` worktree dirs.
- **Known v1 limits.** Tree "working" markers show only for the selected
  issue's jobs. Trackers that live in a comment (not the body) get no Start
  buttons. Issue bodies are not editable by hand; only jobs edit tracker cells.

**Files.** Server: `server/src/routes/trackers.ts` (list, tree, PR status,
body fetch), `server/src/routes/issueChat.ts`,
`server/src/routes/workJobs.ts` (start/list/stop/stream + write-back),
`server/src/lib/workJobs.ts` (queue, worktrees, runner),
`server/src/lib/trackerMarkdown.ts` (tracker parsing, `writeCell`,
`recomputeStatusLine`). Web: `web/src/components/Issues2Tab.tsx`,
`IssueWorkspace.tsx`, `GitHubIssueView.tsx`, `IssueTree.tsx`,
`WorkJobsPanel.tsx`, `web/src/lib/decorateIssueHtml.ts`, hooks
`useTrackers.ts`, `usePrStatuses.ts`, `useWorkJobs.ts`.

**Requires.** `gh` auth, `claude` on PATH, and a `localRepos` checkout for
each repo jobs target (`web/src/config.local.ts`).

---

## 9. Fix-CI telemetry + auto-prompt-iteration service


The ▶ confirm popover has an optional **Extra instructions** box (up to
4000 characters; Cmd/Ctrl+Enter starts the job). Its text goes into the
job's prompt as `<user_notes>` right after the row, and it overrides the
issue plan where the two conflict; the job's PR and tracker rules still
apply.

### 8.2 Tracker sync
**What it does.** Opening or refreshing an issue in the Issues workspace
re-checks every PR in its tracker table and rewrites stale markers
(📝 draft · 🟡 open · ✅ merged · ❌ closed) and the `**Status:**` line, in the
local draft if one exists, else on GitHub. Nothing is written when everything
is current. Work-job write-backs run the same sync. The Issues list shows
sub-issue progress, or the Status line's `N of M` when there are no sub-issues.

**Files.** `syncPrMarkers` / `readStatusLine` in `server/src/lib/trackerMarkdown.ts`,
`syncTracker` + `POST /api/issues/:o/:r/:n/tracker-sync` in
`server/src/routes/workJobs.ts`.

Hand-written trackers whose Status line counts rows ("9 of 16 rows
merged") keep that wording: the list reads any "N of M … merged" Status
line, and sync counts every table row, marking a row merged once all its
PRs are merged.

### 8.3 Local issue drafts
**What it does.** In the Issues workspace, **Edit locally** opens the
issue body's Markdown in an editor; **Save locally** stores it on disk as a
draft instead of changing GitHub. While a draft exists the middle column
renders the draft (with `#N` / `owner/repo#N` refs linked so live PR markers
and ▶ Start still work) under a "Local draft · not on GitHub yet" banner with
**Edit**, **Discard** and **Push to GitHub**. Push re-fetches the issue and
refuses (offering **Overwrite GitHub**) if GitHub changed since the draft
started; on success the draft is deleted and the GitHub version reloads.
Work jobs started while a draft exists check and write their PR cell in the
draft, so it ships with the next push. Saves carry the draft's `savedAt` and
are refused if a job changed the draft meanwhile. GitHub stays the backup:
deleting the local folder just falls back to the GitHub body.

Drafts live outside the repo at `~/.connor-review/issues/<owner>/<repo>/<n>.md`
(plus `<n>.base.json` with the GitHub body it started from), overridable with
`CONNOR_REVIEW_DRAFTS_DIR`. Only the body is drafted; title, comments and
issue chat still use GitHub's copy.

**Files.** `server/src/lib/issueDrafts.ts`, `server/src/routes/issueDrafts.ts`
(`GET/PUT/DELETE /api/issues/:o/:r/:n/draft`, `POST …/draft/push`), draft
handling in `server/src/routes/workJobs.ts`; `web/src/hooks/useIssueDraft.ts`,
`web/src/lib/draftHtml.ts`, `web/src/components/IssueDraftControls.tsx`.

### 8.4 Workers tab

One view of every `claude -p` process the app has spawned: PR chat, issue
chat, Ask AI, Resolve conflicts, Rebase, Fix CI and Issues work jobs.
`claudeExec` and `claudeStream` register each run in an in-memory registry
(`server/src/lib/workers.ts`) with its kind, target, cwd, pid, timeout and
latest tool call; finished runs stay listed for 6 hours with their result,
duration, cost and error. The hub's `GET /api/workers` merges in the work
runner's own snapshot (`/api/workers/local` on port 5175) and the chat and
work queue counts, and `POST /api/workers/:id/stop` stops a run in either
process. The tab polls every 2s while open (15s otherwise, for its badge)
and flags runs past 80% of their timeout. Queue slots still setting up (or
writing back) with no claude process are listed too.

Click a row to see what it is doing: its prompt, streamed text and tool
calls, polled every second from `GET /api/workers/:id?after=<seq>`. A chat
turn that resumes a session sends only the new message, so the hub also
shows the system prompt and the session's earlier turns, read from the
CLI's own session file (`~/.claude/projects/*/<session id>.jsonl`). The
CLI's reported cost for a resumed session is the session's running total,
so Recent's Cost column shows each turn's own cost (that total minus the
session's last `cost-state` before the turn), with the session total on hover. Every
kind streams, since `claudeExec` runs through `claudeStream`. The registry
keeps the last 2000 events per run.

The work runner is restarted by hand, so it only serves a raw, additive
read API (`GET /api/workers/local`, `GET /api/workers/local/:id`,
`POST /api/workers/local/:id/stop`, tagged `api: 1`). The hub derives
everything the tab shows from it, so hub and web changes reload without
restarting the runner.

**Files.** `server/src/lib/workers.ts`, `server/src/lib/claudeSessionLog.ts`,
`server/src/routes/workers.ts`;
`web/src/hooks/useWorkers.ts`, `web/src/hooks/useWorkerDetail.ts`,
`web/src/components/WorkersTab.tsx`.

### 9.1 Standalone telemetry app (sibling Node service)
**What it does.** Separate Fastify + `better-sqlite3` app under
`services/fix-ci-telemetry/`. Captures every Fix CI run end-to-end (one
SQLite row per run, milestone updates) and surfaces analytics + nightly
auto-generated prompt suggestions on a local dashboard.

**Files.** Entire `services/fix-ci-telemetry/` directory.

**Architecture.** Three tables (`runs`, `outcomes`, `prompt_suggestions`),
HTTP ingest at `POST /events`, dashboard at `GET /dashboard` (single-file
HTML, no framework), two background workers (outcome poller, propose-prompt).

### 9.2 Single env-var contact surface to the parent app
**What it does.** The review-app server emits Fix CI milestones via a
single helper, `emitFixCiEvent`. If `FIX_CI_TELEMETRY_URL` is unset every
call is a no-op. Each emit is bounded to 1 second and swallows all errors,
so a slow / dead telemetry service can never block a Fix CI run.

**Files.** `server/src/lib/fixCiTelemetry.ts` (the helper +
`FIX_CI_PROMPT_VERSION` constant). Called from
`server/src/routes/pulls.ts` at the four natural milestones (started,
install_done, claude_done, finished).

**Adapt for your app.** Drop in directly for any "observe a long-running
shell-out across versions" scenario.

### 9.3 Outcome poller — re-asks GitHub what happened
**What it does.** Every 5 minutes, the poller picks up runs that pushed a
commit and asks GitHub (via `gh api`) for the PR's current CI state,
merge timestamp, and a reverted flag (commit no longer in the PR's commit
list). Upserts into `outcomes`. No SDK / token — uses the same locally
authenticated `gh`.

**Files.** `services/fix-ci-telemetry/src/workers/outcomePoller.ts`.

### 9.4 Propose-prompt worker — clusters + Claude rewrite
**What it does.** Daily worker (and on-demand via the dashboard's "Run
now" button) that clusters the last 7 days of "interesting" runs by
`(status, abort_code)` and asks Claude to draft a revised prompt. Two
eligibility buckets:

- **Failures** — `safety_aborted`, `push_failed`, `install_failed`.
  `claude_failed` excluded (CLI crash, not a prompt issue).
- **Slow successes** — `success_pushed` / `success_rebased` past 15
  minutes wall-clock. Tagged with synthetic `SLOW` abort code so they
  cluster together regardless of push vs rebase.

Meta-prompt branches on shape: failure clusters get "steer away from this
failure", SLOW clusters get "produce the same fixes faster" with the
timing breakdown + files-changed list fed in.

**Files.** `services/fix-ci-telemetry/src/workers/proposePrompt.ts`.

### 9.5 Dashboard with version-comparison panel + expandable diff
**What it does.** Tiny single-file HTML/JS at `/dashboard`. Three sections:

- **By prompt version** — total / success / rebased / safety aborts /
  claude failed / rebase conflicts / no changes / avg wall-clock.
  Auto A/B-tracks any new shipped version.
- **Recent runs** — last 50 runs with PR links, per-step timings, status
  pills, and the post-hoc CI/merged/reverted state from the poller.
- **Prompt suggestions** — expandable rows that show the current prompt
  vs Claude's proposal side-by-side (green-tinted) with a Copy button
  and links to the runs that drove the cluster. "Run now" button
  fires the worker on demand (single-slot guarded).

**Files.** `services/fix-ci-telemetry/src/views/dashboard.html` (HTML +
inline JS), `services/fix-ci-telemetry/src/routes/dashboard.ts`
(re-reads file each request so HTML edits hot-reload without restart).

### 9.6 Self-contained shell-out helpers (intentional copy)
**What it does.** The telemetry service has its own
`src/lib/ghExec.ts` + `src/lib/claudeExec.ts` instead of importing from
the review app. The two apps stay independent — the telemetry service
can be moved, swapped, or turned off without coordinating across
packages. The copies stay tiny (~80 LOC each) and can diverge later.

**Files.** `services/fix-ci-telemetry/src/lib/{ghExec,claudeExec}.ts`.

---

## 10. Persistence patterns

### 10.1 localStorage-backed PR queue with LRU + sweep
**What it does.** Tracked PRs persist to `localStorage` keyed by
`owner/repo/number`. Includes:

- **Backfill effect** — older entries that pre-date a field (e.g.
  `ciStatus`) get re-fetched once on app load and the row updated.
- **Source-tagged** entries — `authored` vs `pasted` vs `local-branch`
  flow through the same hook but the UI can dedupe / differentiate.
- **30-day sweep + LRU cap** on derived data (PR chat history) so the
  store doesn't grow unbounded.

**Files.** `web/src/hooks/useTrackedPRs.ts` (base),
`web/src/hooks/usePRChat.ts` (sweep pattern),
`web/src/hooks/useCiFixes.ts` / `useConflictResolutions.ts` (per-PR
in-flight state with stale auto-flip).

### 10.2 File-backed per-project Notes scratchpad
**What it does.** A `contenteditable` scratchpad that survives browser
profile resets. Storage is one HTML file per project under
`~/.connor-review/notes/<slug>.html`; a non-deletable `misc` project
is the default. Server endpoints:

- `GET /api/notes/projects` — list projects (misc pinned first).
- `GET|PUT /api/notes/projects/:slug` — read / debounced-save a body.
- `POST /api/notes/projects` — create (slug generated server-side,
  auto-suffixed on collision; `misc` is protected).
- `PATCH /api/notes/projects/:slug` — rename (misc protected).
- `DELETE /api/notes/projects/:slug` — remove (misc protected).
- `GET|PUT /api/notes` — legacy single-file endpoints, now aliases
  for the misc project.

Names live inline as an HTML comment on the file's first line so no
sidecar metadata file is needed. Client caches every project body
in memory after eager-fetching them on panel open, so switching is
instant; per-project debounced saves flush independently.

**Files.** `web/src/hooks/useNoteProjects.ts`,
`web/src/components/NotesFab.tsx`, `server/src/routes/notes.ts`.

### 10.3 SQLite (better-sqlite3) for the telemetry service
**What it does.** WAL-mode SQLite at
`services/fix-ci-telemetry/data/telemetry.db`. Three tables, plus
schema-on-startup so a fresh DB just works.

**Files.** `services/fix-ci-telemetry/src/db.ts`.

---

## Features that lift cleanly (no GitHub coupling)

If you want the easiest wins — features that drop straight into any app
because they don't assume `gh` auth or a PR-shaped domain:

- The `.env` loader (1.6)
- The multi-process dev script with reliable Ctrl-C (1.7)
- The slide-in drawer chrome (2.1) and stacked-drawer pattern (2.2)
- The drag-to-select inline composer (2.4)
- The @-mention + emoji-shortcode autocomplete (2.8 + 6.3)
- The bracket-tag filter chips (3.4)
- The toast stack (6.6)
- The draggable Notes/FAB widget pattern (6.1, 6.2)
- The file-per-version Claude prompt registry (5.5)
- The chevron-with-cached-loading row pattern (7.2)
- The entire telemetry service (9.*) as a generic "observe a CLI-driven
  action across prompt versions" app
