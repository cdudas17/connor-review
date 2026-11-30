import { useMemo, useState } from 'react';
import { parsePRUrls, type ParsedPR } from '../lib/parsePRUrl.js';
import { mergeHtmlPRLinks } from '../lib/pasteHtmlLinks.js';

interface Props {
  onAdd: (prs: ParsedPR[]) => void;
  /** When set, renders a "Remove approved" button next to Add. Click bulk-removes
   *  approved PRs from the calling list. */
  onRemoveApproved?: () => void;
  /** Number of approved PRs in the calling list. Drives the button label and disabled state. */
  approvedCount?: number;
  /** Repo to attribute bare `#N` refs to when the pasted text doesn't
   *  name a repo. Typically wired to `APP_CONFIG.teamRepo`. */
  defaultRepo?: { owner: string; repo: string };
  /** Repos the picker offers when bare `#N` refs land via `defaultRepo`.
   *  Populated at the App level from `freshEyesRepos` + `teamRepo`.
   *  When the paste contains bare `#N` refs and no repo mention, the
   *  bar shows a "Bare refs → [repo ▼]" dropdown so the user can flip
   *  the attribution before hitting Add. */
  pasteRepoCandidates?: Array<{ owner: string; repo: string }>;
}

export function AddPRBar({ onAdd, onRemoveApproved, approvedCount = 0, defaultRepo, pasteRepoCandidates = [] }: Props) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Per-paste override for the bare-ref target repo. Cleared whenever
  // the paste is committed or the textarea is cleared.
  const [overrideRepo, setOverrideRepo] = useState<{ owner: string; repo: string } | null>(null);

  const effectiveDefault = overrideRepo ?? defaultRepo;
  const preview = useMemo(() => parsePRUrls(value, { defaultRepo: effectiveDefault }), [value, effectiveDefault]);

  const submit = () => {
    if (value.trim() === '') {
      setError('Paste one or more GitHub PR URLs');
      return;
    }
    if (preview.prs.length === 0) {
      setError('No valid GitHub PR URLs found');
      return;
    }
    setError(null);
    setValue('');
    setOverrideRepo(null);
    onAdd(preview.prs);
  };

  // Merge the default + user candidates + any explicit override so the
  // dropdown always includes the value that's currently active. Dedupe
  // by "owner/repo" slug so we don't render the same option twice.
  const dropdownOptions = useMemo(() => {
    const raw = [
      ...(effectiveDefault ? [effectiveDefault] : []),
      ...(defaultRepo && defaultRepo !== effectiveDefault ? [defaultRepo] : []),
      ...pasteRepoCandidates,
    ];
    const seen = new Set<string>();
    const out: Array<{ owner: string; repo: string }> = [];
    for (const r of raw) {
      const key = `${r.owner}/${r.repo}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
    }
    return out;
  }, [effectiveDefault, defaultRepo, pasteRepoCandidates]);
  const activeKey = effectiveDefault ? `${effectiveDefault.owner}/${effectiveDefault.repo}` : '';

  return (
    <div className="add-pr-bar">
      <textarea
        placeholder="Paste a GitHub PR URL (or several, one per line)"
        value={value}
        onChange={(e) => {
          const next = e.target.value;
          setValue(next);
          if (error) setError(null);
          if (next.trim() === '') setOverrideRepo(null);
        }}
        onPaste={(e) => {
          const plain = e.clipboardData.getData('text/plain');
          const merged = mergeHtmlPRLinks(plain, e.clipboardData.getData('text/html'));
          if (merged === plain) return;
          // insertText (not setValue) keeps the paste on the native undo stack.
          e.preventDefault();
          document.execCommand('insertText', false, merged);
        }}
        onKeyDown={(e) => {
          // Enter submits; Shift+Enter inserts a newline (default behavior).
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
        rows={Math.min(8, Math.max(1, value.split('\n').length))}
      />
      <div className="add-pr-bar-actions">
        <button type="button" onClick={submit}>
          {preview.prs.length > 1 ? `Add ${preview.prs.length} PRs` : 'Add'}
        </button>
        {onRemoveApproved && (
          <button
            type="button"
            className="add-pr-bar-remove-approved"
            onClick={onRemoveApproved}
            disabled={approvedCount === 0}
            title="Remove every approved PR from this list"
          >
            Remove approved{approvedCount > 0 ? ` (${approvedCount})` : ''}
          </button>
        )}
        {value.trim() !== '' && (
          <p className="add-pr-bar-hint">
            {preview.prs.length === 0
              ? `0 valid URLs · ${preview.invalidCount} ignored`
              : `${preview.prs.length} valid${preview.invalidCount > 0 ? ` · ${preview.invalidCount} ignored` : ''}`}
            {preview.resolvedViaDefault > 0 && effectiveDefault && (
              <>
                {' · '}<span className="add-pr-bar-default-notice">
                  {preview.resolvedViaDefault} bare #N →{' '}
                  {dropdownOptions.length > 1 ? (
                    <select
                      className="add-pr-bar-repo-picker"
                      value={activeKey}
                      onChange={(e) => {
                        const [owner, repo] = e.target.value.split('/');
                        setOverrideRepo(owner && repo ? { owner, repo } : null);
                      }}
                      aria-label="Repo for bare #N references"
                      title="Repo for bare #N references in this paste"
                    >
                      {dropdownOptions.map((r) => (
                        <option key={`${r.owner}/${r.repo}`} value={`${r.owner}/${r.repo}`}>
                          {r.owner}/{r.repo}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <code>{effectiveDefault.owner}/{effectiveDefault.repo}</code>
                  )}
                </span>
              </>
            )}
            {' · '}<kbd>Enter</kbd> to add · <kbd>Shift</kbd>+<kbd>Enter</kbd> for new line
          </p>
        )}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
