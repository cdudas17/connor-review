/**
 * Application configuration. This file ships with safe, generic defaults so
 * the repo is shareable. Real values for your team / org live in
 * `config.local.ts` (gitignored), which is loaded at build time and overrides
 * any fields it defines.
 *
 * Copy `config.local.example.ts` to `config.local.ts` and edit the values for
 * your environment.
 */

import type { PrWorkflow } from './lib/workflowTypes.js';

export interface ExternalLink {
  /** Visible label, can include leading emoji. */
  label: string;
  /** Absolute URL — opens in a new tab. */
  url: string;
  /** Optional group name. Links sharing a group render together in their own row, after the ungrouped ones. */
  group?: string;
}

export interface AppConfig {
  /** GitHub repo to read team members from, e.g. "acme/monorepo". Empty disables the Team PRs tab. */
  teamRepo: string;
  /** Path inside teamRepo to the YAML file with `github.members`. */
  teamYmlPath: string;
  /** PR label that drives the Oncall tab, e.g. "needs-review". */
  oncallLabel: string;
  /** External quick-links pinned to the top of the Oncall tab. */
  oncallLinks: ExternalLink[];
  /** GitHub login whose authored PRs populate the My PRs tab. Empty disables the tab. */
  myPRsAuthor: string;
  /**
   * Map of short repo names → absolute paths to local git checkouts that drive the Local tab.
   * Empty disables the Local tab. Example: { monorepo: '/Users/.../monorepo' }.
   * Server receives the path as a query param and validates it's a git repo before shelling out.
   */
  localRepos: Record<string, string>;
  /** Labels to ADD when clicking "Mark ready for review" on a draft PR. Empty = no-op. */
  markReadyAddLabels: string[];
  /** Labels to REMOVE when clicking "Mark ready for review" on a draft PR. Empty = no-op. */
  markReadyRemoveLabels: string[];
  /** When set (e.g. 'acme'), the floating "My open issues" panel only fetches
   * issues from this GitHub org/user. Empty = no filter (everything `gh` can see). */
  myIssuesOwner: string;
  /** Short repo names (matching the PR's GitHub repo name) where merging is
   * managed by Trunk's merge bot rather than GitHub's built-in auto-merge.
   * For these repos, clicking the "Merge when ready" button posts a
   * `/trunk merge` PR comment instead of calling enablePullRequestAutoMerge,
   * and the cancel action posts `/trunk cancel`. Example: ['web']. */
  trunkMergeRepos: string[];
  /**
   * Auto-apply labels when you leave visible feedback on a PR authored by a specific user.
   * Keys are GitHub logins; values are the labels to add. Fired after a successful Comment,
   * Approve, Request changes, standalone inline comment, thread reply, or submit-pending.
   * (Not fired for staged/pending reviews — only when something becomes visible upstream.)
   * Best-effort: failure to add a label only toasts; it doesn't undo the user's action.
   * Example: { octocat: ['Comments left by reviewer'] }
   */
  autoLabelOnReview: Record<string, string[]>;
  /**
   * Tag-driven Claude workflows on the My PRs tab. Each entry is a user-
   * authored async function that takes a PR + an action API and chains as
   * many Claude/Fix-CI/rebase/toast calls as needed. Workflows surface as
   * pill buttons on PR rows whose title contains the workflow's bracket-tag
   * (and optionally match the configured `matchCi` status). Empty = no
   * workflow buttons. See `web/src/lib/workflowTypes.ts` for the contract
   * and `config.local.example.ts` for usage.
   */
  prWorkflows: PrWorkflow[];
  /** Label to apply when clicking a row's "Request fresh-eyes review" eye
   *  icon. Empty disables the icon entirely (icon does not render). */
  freshEyesLabel: string;
  /** Short repo names (matching the PR's GitHub repo name) where the
   *  fresh-eyes eye icon should render. Empty = never render. Set to
   *  e.g. ['monorepo', 'web'] to enable on those two repos. */
  freshEyesRepos: string[];
  /** Optional Google Calendar embed URL. When set, the Calendar tab
   *  gains an Agenda ↔ Embed toggle; in Embed mode the tab renders
   *  this URL inside an iframe instead of the gcalcli-driven agenda
   *  view. Pull the URL from Google Calendar → Settings → Integrate
   *  calendar → Embed code (the `src` attribute of the generated
   *  <iframe>). Shared/work calendars show up when the browser
   *  session is signed into a Google account that has access.
   *  Empty = no toggle, tab behaves exactly as before. */
  calendarIframeUrl: string;
  /** Diff paths that start collapsed as Viewed (generated or config files). Unchecking
   *  one sticks for that PR. Setting this in config.local.ts replaces the defaults. */
  autoViewedPaths: RegExp[];
}

const DEFAULTS: AppConfig = {
  teamRepo: '',
  teamYmlPath: '',
  oncallLabel: 'needs-review',
  oncallLinks: [],
  myPRsAuthor: '',
  localRepos: {},
  autoLabelOnReview: {},
  markReadyAddLabels: [],
  markReadyRemoveLabels: [],
  myIssuesOwner: '',
  trunkMergeRepos: [],
  prWorkflows: [],
  freshEyesLabel: '',
  freshEyesRepos: [],
  calendarIframeUrl: '',
  autoViewedPaths: [/\.rbi$/],
};

// Vite's import.meta.glob lets us optionally pull in config.local.ts if it
// exists, without TS / the bundler erroring when it's missing.
const overrides = import.meta.glob<{ APP_CONFIG?: Partial<AppConfig> }>('./config.local.ts', { eager: true });
const local = Object.values(overrides)[0]?.APP_CONFIG ?? {};

export const APP_CONFIG: AppConfig = { ...DEFAULTS, ...local };
