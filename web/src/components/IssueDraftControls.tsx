import { useEffect, useState } from 'react';
import { ApiCallError, type IssueDraft } from '../lib/api.js';
import type { PushResult } from '../hooks/useIssueDraft.js';

interface Props {
  draft: IssueDraft | null;
  /** GitHub's current Markdown body, used as the starting text for a new draft. */
  githubBody: string;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  save: (body: string, baseSavedAt: string | null) => Promise<void>;
  discard: () => Promise<void>;
  push: (force?: boolean) => Promise<PushResult>;
  /** Called after a successful push so the host refetches the issue from GitHub. */
  onPushed: () => void;
}

function savedLabel(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** Banner above the issue body: edit locally, then push the draft to GitHub when ready. */
export function IssueDraftBanner({ draft, editing, onEditingChange, discard, push, onPushed }: Props) {
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setConflict(false); setError(null); }, [draft?.savedAt]);

  if (editing) return null;
  if (!draft) {
    return (
      <div className="issue-draft-bar">
        <button type="button" className="issue-draft-btn" onClick={() => onEditingChange(true)}>Edit locally</button>
      </div>
    );
  }

  const doPush = async (force: boolean) => {
    setBusy(true);
    setError(null);
    const r = await push(force);
    setBusy(false);
    if (r.ok) { setConflict(false); onPushed(); return; }
    if (r.conflict) setConflict(true);
    else setError(`Push failed: ${r.message}`);
  };
  const doDiscard = async () => {
    if (!window.confirm('Discard your local changes to this issue? This cannot be undone.')) return;
    setBusy(true);
    try { await discard(); } catch (e) { setError(`Discard failed: ${(e as Error).message}`); }
    setBusy(false);
  };

  return (
    <div className="issue-draft-bar issue-draft-bar-active" role="status">
      <span className="issue-draft-label">
        <strong>Local draft</strong> · saved {savedLabel(draft.savedAt)} · not on GitHub yet
      </span>
      <span className="issue-draft-actions">
        <button type="button" className="issue-draft-btn" disabled={busy} onClick={() => onEditingChange(true)}>Edit</button>
        <button type="button" className="issue-draft-btn" disabled={busy} onClick={() => { void doDiscard(); }}>Discard</button>
        <button type="button" className="issue-draft-btn issue-draft-btn-primary" disabled={busy} onClick={() => { void doPush(false); }}>
          Push to GitHub
        </button>
      </span>
      {conflict && (
        <span className="issue-draft-conflict" role="alert">
          The issue changed on GitHub since this draft started. Pushing will overwrite those changes.
          <button type="button" className="issue-draft-btn" disabled={busy} onClick={() => { void doPush(true); }}>Overwrite GitHub</button>
        </span>
      )}
      {error && <span className="issue-draft-error" role="alert">{error}</span>}
    </div>
  );
}

/** Markdown editor that replaces the rendered body while editing. */
export function IssueDraftEditor({ draft, githubBody, onEditingChange, save }: Props) {
  const [text, setText] = useState(draft?.body ?? githubBody);
  const [base, setBase] = useState<string | null>(draft?.savedAt ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const doSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await save(text, base);
      onEditingChange(false);
    } catch (e) {
      if (e instanceof ApiCallError && e.code === 'DRAFT_CHANGED') {
        const newer = e.payload.draft as IssueDraft | null;
        setBase(newer?.savedAt ?? null);
        setError('The draft changed while you were editing (a work job may have filled a cell). Save again to replace it with your text, or Cancel to see the newer draft.');
      } else {
        setError(`Save failed: ${(e as Error).message}`);
      }
    }
    setSaving(false);
  };

  return (
    <div className="issue-draft-editor">
      <textarea
        aria-label="Issue body (Markdown)"
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck
      />
      {error && <p className="issue-draft-error" role="alert">{error}</p>}
      <div className="issue-draft-actions">
        <button type="button" className="issue-draft-btn" disabled={saving} onClick={() => onEditingChange(false)}>Cancel</button>
        <button type="button" className="issue-draft-btn issue-draft-btn-primary" disabled={saving} onClick={() => { void doSave(); }}>
          Save locally
        </button>
      </div>
    </div>
  );
}
