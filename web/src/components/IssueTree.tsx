import {
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
} from '@primer/octicons-react';
import type { PrRef, PrStatus, TrackerNode } from '../lib/api.js';

export const nodeKey = (n: PrRef) => `${n.owner}/${n.repo}#${n.number}`;

interface Props {
  root: TrackerNode;
  selected: string | null;
  onSelect: (node: TrackerNode) => void;
  prRefsFor?: (node: TrackerNode) => PrRef[];
  statuses?: Record<string, PrStatus>;
  workingKeys?: Set<string>;
}

function PrState({ status }: { status: PrStatus }) {
  const Icon = status.state === 'merged' ? GitMergeIcon
    : status.state === 'closed' ? GitPullRequestClosedIcon
    : status.state === 'draft' ? GitPullRequestDraftIcon
    : GitPullRequestIcon;
  return (
    <>
      <span className={`issue-tree-pr-icon issue-tree-pr-${status.state}`} title={status.state}>
        <Icon size={12} />
      </span>
      {status.ci && (
        <span className={`issue-tree-ci issue-tree-ci-${status.ci}`} title={`CI ${status.ci}`} />
      )}
    </>
  );
}

function Node({ node, ...rest }: Props & { node: TrackerNode }) {
  const { selected, onSelect, prRefsFor, statuses, workingKeys } = rest;
  const key = nodeKey(node);
  const working = workingKeys?.has(key) ?? false;
  const refs = prRefsFor?.(node) ?? [];
  const pct = node.total > 0 ? Math.round((node.completed / node.total) * 100) : node.state === 'closed' ? 100 : 0;
  return (
    <li className="issue-tree-item">
      <div
        className={`issue-tree-row${selected === key ? ' issue-tree-row-selected' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => onSelect(node)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(node); }
        }}
      >
        <span
          className={`issue-tree-ring issue-tree-ring-${node.state}`}
          style={{ ['--pct' as string]: `${pct}%` }}
          aria-hidden="true"
        />
        <span className="issue-tree-title">{node.title}</span>
        {node.total > 0 && (
          <span className="issue-tree-count">{node.completed}/{node.total}</span>
        )}
        {refs.map((r) => {
          const rk = nodeKey(r);
          const status = statuses?.[rk];
          return (
            <span key={rk} className="issue-tree-pr" title={status?.title}>
              {status && <PrState status={status} />}
              #{r.number}
            </span>
          );
        })}
        {working && <span className="loading-spinner" role="status" aria-label="Working" />}
      </div>
      {node.children.length > 0 && (
        <ul className="issue-tree-children">
          {node.children.map((c) => <Node key={nodeKey(c)} node={c} {...rest} />)}
        </ul>
      )}
      {node.truncated && <div className="issue-tree-truncated">more sub-issues not loaded</div>}
    </li>
  );
}

/** Nested sub-issue tree of a tracker, any depth. Node keys are `owner/repo#N`. */
export function IssueTree(props: Props) {
  return (
    <ul className="issue-tree">
      <Node node={props.root} {...props} />
    </ul>
  );
}
