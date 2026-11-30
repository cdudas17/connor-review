import { useEffect, useState } from 'react';
import { dangerApprover, type DangerApproval } from '../lib/api.js';
import { useCopyChannel } from './DangerTeamChip.js';

interface Props {
  approval: DangerApproval;
  prTitle: string;
  prUrl: string;
}

function requestMessage(approval: DangerApproval, prTitle: string, prUrl: string): string {
  const lines = approval.teams.map((t) =>
    `${t.slackChannel}: Could someone from ${t.name} review ${prTitle} ${prUrl}? Danger needs an approval from ${dangerApprover(t)} for ${t.files.length} protected file${t.files.length === 1 ? '' : 's'}.`,
  );
  const r = approval.reviewsRequired;
  if (r) {
    lines.push(`Could I get a review on ${prTitle} ${prUrl}? Danger needs ${r.count} approving reviews for ${r.files.length} protected file${r.files.length === 1 ? '' : 's'}.`);
  }
  return lines.join('\n');
}

/** Drawer card shown while Danger is waiting on owning-team approval. */
export function DangerApprovalBanner({ approval, prTitle, prUrl }: Props) {
  const [copiedChannel, copyChannel] = useCopyChannel();
  const [copiedRequest, setCopiedRequest] = useState(false);
  useEffect(() => {
    if (!copiedRequest) return;
    const t = setTimeout(() => setCopiedRequest(false), 1500);
    return () => clearTimeout(t);
  }, [copiedRequest]);

  return (
    <section className="danger-approval" aria-label="Waiting on Danger approvals">
      {approval.teams.length > 0 && <h3>👥 Waiting on owning-team approval<span className="src">from Danger</span></h3>}
      {approval.teams.map((t) => (
        <div key={t.name}>
          <div className="danger-approval-team">
            <span className="name">{t.name}</span>
            {t.githubTeam && <code>{t.githubTeam}</code>}
            {t.reviewers && t.reviewers.length > 0 && (
              <span className="gh-muted" title={t.reviewers.join(', ')}>
                {t.reviewers.length} reviewer{t.reviewers.length === 1 ? '' : 's'}
              </span>
            )}
            <button
              type="button"
              className="danger-approval-channel"
              title={`Copy ${t.slackChannel}`}
              onClick={() => copyChannel(t.slackChannel)}
            >
              {copiedChannel === t.slackChannel ? `Copied ${t.slackChannel}` : t.slackChannel}
            </button>
          </div>
          <details>
            <summary>{t.files.length} protected file{t.files.length === 1 ? '' : 's'}</summary>
            <ul>{t.files.map((f) => <li key={f}>{f}</li>)}</ul>
          </details>
        </div>
      ))}
      {approval.reviewsRequired && (
        <div>
          <h3>✌️ Needs {approval.reviewsRequired.count} approving reviews<span className="src">from Danger</span></h3>
          <div className="danger-approval-team">
            <span className="name">Anyone can approve; the owning team is not required.</span>
          </div>
          {(approval.reviewsRequired.owners.length > 0 || approval.reviewsRequired.channels.length > 0) && (
            <div className="danger-approval-team">
              {approval.reviewsRequired.owners.map((o) => <code key={o}>{o}</code>)}
              {approval.reviewsRequired.channels.map((c) => (
                <button key={c} type="button" className="danger-approval-channel" title={`Copy ${c}`} onClick={() => copyChannel(c)}>
                  {copiedChannel === c ? `Copied ${c}` : c}
                </button>
              ))}
            </div>
          )}
          <details>
            <summary>{approval.reviewsRequired.files.length} protected file{approval.reviewsRequired.files.length === 1 ? '' : 's'}</summary>
            <ul>{approval.reviewsRequired.files.map((f) => <li key={f}>{f}</li>)}</ul>
          </details>
        </div>
      )}
      <div className="danger-approval-actions">
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(requestMessage(approval, prTitle, prUrl)).then(() => setCopiedRequest(true), () => undefined);
          }}
        >
          Copy review request
        </button>
        {copiedRequest && <span className="copied" role="status">Copied</span>}
        {!approval.approvalOnly && <span className="gh-muted">Other checks are failing too.</span>}
      </div>
    </section>
  );
}
