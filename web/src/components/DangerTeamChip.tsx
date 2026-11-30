import { useEffect, useState } from 'react';
import type { DangerReviewsRequired, DangerTeam } from '../lib/api.js';

/** Copies `#channel`; Slack links need channel ids we don't have, so the name is the handoff. */
export function useCopyChannel(): [string | null, (channel: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = (channel: string) => {
    void navigator.clipboard?.writeText(channel).then(() => setCopied(channel), () => setCopied(null));
  };
  return [copied, copy];
}

/** Amber "needs team approval" chip for a PR row; click copies the team's Slack channel. */
export function DangerTeamChip({ team }: { team: DangerTeam }) {
  const [copied, copy] = useCopyChannel();
  return (
    <button
      type="button"
      className="danger-team-chip has-tooltip"
      data-tooltip={copied ? `Copied ${copied}` : `Danger needs an approval from ${team.name}${team.githubTeam ? ` (${team.githubTeam})` : ''}. Click to copy ${team.slackChannel}`}
      aria-label={`Needs ${team.name} approval; copy ${team.slackChannel}`}
      onClick={(e) => { e.stopPropagation(); copy(team.slackChannel); }}
    >
      👥 {copied ? 'Copied' : team.name}
    </button>
  );
}

/** Amber "needs N reviews" chip: Danger wants N approvals from anyone; click copies the owners' channel. */
export function DangerReviewsChip({ reviews }: { reviews: DangerReviewsRequired }) {
  const [copied, copy] = useCopyChannel();
  const channel = reviews.channels[0];
  const owners = reviews.owners.length > 0 ? ` Owned by ${reviews.owners.join(', ')}; the owning team is not required.` : '';
  const label = `Needs ${reviews.count} reviews`;
  return (
    <button
      type="button"
      className="danger-team-chip has-tooltip"
      data-tooltip={copied ? `Copied ${copied}` : `Danger needs ${reviews.count} approving reviews from anyone.${owners}${channel ? ` Click to copy ${channel}` : ''}`}
      aria-label={label}
      onClick={(e) => { e.stopPropagation(); if (channel) copy(channel); }}
    >
      ✌️ {copied ? 'Copied' : label}
    </button>
  );
}
