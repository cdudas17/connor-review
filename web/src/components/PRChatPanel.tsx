import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatTurn, PRChat } from '../hooks/usePRChat.js';
import type { ChatContext } from '../lib/chatStream.js';
import { renderMarkdown } from '../lib/markdown.js';
import { EmojiTextarea } from './EmojiTextarea.js';

export interface PRChatPanelProps {
  chat: PRChat | null;
  onSend(message: string): void;
  onStop(): void;
  onRetry(): void;
  onClear(): void;
  onClose(): void;
  /** Attachments for the next send (highlight snapshot + "Ask in chat" chips). */
  pendingContext: ChatContext[];
  onRemovePendingContext(index: number): void;
  /** Pending chip hover/focus (index) or leave/blur (null). */
  onHoverPendingContext?: (index: number | null) => void;
  /** Bump to focus the composer. */
  focusSignal: number;
  /** Replaces the composer draft whenever `nonce` changes (not on mount). */
  draftSignal?: { text: string; nonce: number };
  /** Copy shown before the first turn. */
  emptyState?: string;
  /** Hide the header × when the host already has its own close control. */
  showClose?: boolean;
  /** Accessible name of the panel region. */
  label?: string;
  placeholder?: string;
}

const STICK_THRESHOLD_PX = 80;
const MARKDOWN_THROTTLE_MS = 100;
const PREVIEW_CHARS = 200;
const EMPTY_STATE = 'Ask anything about this PR. Claude can read the diff, the repo, and run gh.';
const PLACEHOLDER = 'Ask about this PR… (Enter to send · Shift+Enter for newline)';

export function contextLabel(c: ChatContext): string {
  switch (c.kind) {
    case 'lines': {
      const range = c.startLine == null || c.startLine === c.endLine ? `L${c.endLine}` : `L${c.startLine}–${c.endLine}`;
      return `${c.path} ${range}${c.side === 'LEFT' ? ' (old)' : ''}`;
    }
    case 'thread': return c.path == null ? 'Thread' : `Thread · ${c.path}:${c.line}`;
    case 'comment': return c.author == null ? 'Comment' : `@${c.author}'s comment`;
    case 'description': return 'PR description';
    case 'text': return 'Selection';
    case 'ci': return 'CI failures';
  }
}

function contextPreview(c: ChatContext): string {
  const text = c.kind === 'thread' || c.kind === 'ci' ? c.excerpt : c.kind === 'lines' ? c.text ?? '' : c.text;
  return text.slice(0, PREVIEW_CHARS);
}

/** Returns `value`, but while `active` updates at most once per MARKDOWN_THROTTLE_MS.
 * When `active` goes false the latest value is returned immediately. */
function useThrottled(value: string, active: boolean): string {
  const [shown, setShown] = useState(value);
  const lastAt = useRef(0);
  useEffect(() => {
    if (!active) { setShown(value); return; }
    const wait = lastAt.current + MARKDOWN_THROTTLE_MS - Date.now();
    if (wait <= 0) {
      lastAt.current = Date.now();
      setShown(value);
      return;
    }
    const t = setTimeout(() => { lastAt.current = Date.now(); setShown(value); }, wait);
    return () => clearTimeout(t);
  }, [value, active]);
  return active ? shown : value;
}

function ContextChip({ c, onRemove, onHover }: { c: ChatContext; onRemove?: () => void; onHover?: (active: boolean) => void }) {
  const label = contextLabel(c);
  return (
    <span
      className="pr-chat-chip"
      title={contextPreview(c)}
      onMouseEnter={onHover && (() => onHover(true))}
      onMouseLeave={onHover && (() => onHover(false))}
      onFocus={onHover && (() => onHover(true))}
      onBlur={onHover && (() => onHover(false))}
    >
      <span className="pr-chat-chip-label">{label}</span>
      {onRemove && (
        <button type="button" className="pr-chat-chip-remove" aria-label={`Remove ${label}`} onClick={onRemove}>×</button>
      )}
    </span>
  );
}

export function AITurnBody({ turn }: { turn: ChatTurn }) {
  const streaming = turn.status === 'streaming';
  const body = useThrottled(turn.body, streaming);
  const html = useMemo(() => (body ? renderMarkdown(body) : ''), [body]);
  return (
    <>
      {turn.tools && turn.tools.length > 0 && (
        <details className="pr-chat-tools">
          <summary>Ran {turn.tools.length} tool{turn.tools.length === 1 ? '' : 's'}</summary>
          <ul>
            {turn.tools.map((t, i) => (
              <li key={i}><strong>{t.name}</strong> <span className="pr-chat-tool-summary">{t.summary}</span></li>
            ))}
          </ul>
        </details>
      )}
      {turn.status === 'queued' ? (
        <div className="pr-chat-turn-loading">
          <span className="loading-spinner" aria-hidden="true" />
          <span>Waiting for another reply to finish…</span>
        </div>
      ) : streaming && !turn.body ? (
        <div className="pr-chat-turn-loading">
          <span className="loading-spinner" aria-hidden="true" />
          <span>Thinking…</span>
        </div>
      ) : html ? (
        <div className="markdown-body pr-chat-turn-body" dangerouslySetInnerHTML={{ __html: html }} />
      ) : null}
      {streaming && turn.body && (
        <div className="pr-chat-turn-loading pr-chat-turn-working">
          <span className="loading-spinner" aria-hidden="true" />
          <span>Still working…</span>
        </div>
      )}
    </>
  );
}

export function PRChatPanel({
  chat, onSend, onStop, onRetry, onClear, onClose, pendingContext, onRemovePendingContext, onHoverPendingContext, focusSignal, draftSignal,
  emptyState = EMPTY_STATE, showClose = true, label = 'PR chat', placeholder = PLACEHOLDER,
}: PRChatPanelProps) {
  const [draft, setDraft] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const prevFocusSignal = useRef(focusSignal);
  const prevDraftNonce = useRef(draftSignal?.nonce);

  const turns = chat?.turns ?? [];
  const busy = turns.some((t) => t.status === 'queued' || t.status === 'streaming');
  const canSend = !busy && draft.trim().length > 0;
  const firstMigrated = turns.findIndex((t) => t.migrated);

  useEffect(() => {
    if (focusSignal !== prevFocusSignal.current) {
      prevFocusSignal.current = focusSignal;
      textareaRef.current?.focus();
    }
  }, [focusSignal]);

  useEffect(() => {
    if (draftSignal && draftSignal.nonce !== prevDraftNonce.current) {
      prevDraftNonce.current = draftSignal.nonce;
      setDraft(draftSignal.text);
    }
  }, [draftSignal]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [chat]);

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD_PX;
  };

  const submit = () => {
    if (!canSend) return;
    onSend(draft);
    setDraft('');
    stickRef.current = true;
  };

  return (
    <section className="pr-chat-panel" aria-label={label}>
      <header className="pr-chat-header">
        <h3>
          Chat
          {turns.length > 0 && <span className="pr-chat-count">{turns.length} turn{turns.length === 1 ? '' : 's'}</span>}
        </h3>
        <div className="pr-chat-header-actions">
          {turns.length > 0 && (
            <button type="button" className="pr-chat-clear" onClick={onClear} title="Clear this conversation">Clear</button>
          )}
          {showClose && (
            <button type="button" className="pr-chat-close" onClick={onClose} aria-label="Close drawer" title="Close">×</button>
          )}
        </div>
      </header>
      <div className="pr-chat-list" ref={listRef} onScroll={onScroll}>
        {turns.length === 0 ? (
          <p className="pr-chat-empty">{emptyState}</p>
        ) : (
          <ol className="pr-chat-turns">
            {turns.map((t, i) => (
              <li key={t.id} className="pr-chat-turn-item">
                {i === firstMigrated && <div className="pr-chat-divider">Earlier inline questions</div>}
                <div className={`pr-chat-turn pr-chat-turn-${t.role}`}>
                  <header className="pr-chat-turn-header"><strong>{t.role === 'user' ? 'You' : 'AI'}</strong></header>
                  {t.role === 'user' ? (
                    <>
                      {t.context && t.context.length > 0 && (
                        <div className="pr-chat-chips">
                          {t.context.map((c, ci) => <ContextChip key={ci} c={c} />)}
                        </div>
                      )}
                      <p className="pr-chat-turn-body pr-chat-turn-user-body">{t.body}</p>
                    </>
                  ) : (
                    <>
                      <AITurnBody turn={t} />
                      {/* Stored turns carry no status, so `error` alone marks a failed turn. */}
                      {(t.error || t.status === 'error') && (
                        <div className="pr-chat-turn-error-row">
                          <p className="pr-chat-turn-error">{t.error || 'Failed'}</p>
                          {i === turns.length - 1 && (
                            <button type="button" className="pr-chat-retry" onClick={onRetry}>Retry</button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
      <div className="pr-chat-composer">
        {pendingContext.length > 0 && (
          <div className="pr-chat-chips pr-chat-pending">
            {pendingContext.map((c, i) => (
              <ContextChip
                key={i}
                c={c}
                onRemove={() => onRemovePendingContext(i)}
                onHover={onHoverPendingContext && ((active) => onHoverPendingContext(active ? i : null))}
              />
            ))}
          </div>
        )}
        <EmojiTextarea
          ref={textareaRef}
          aria-label="Message Claude"
          placeholder={placeholder}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // EmojiTextarea consumes Enter while its suggestion popup is open.
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="pr-chat-composer-actions">
          {busy && <button type="button" className="pr-chat-stop" onClick={onStop}>Stop</button>}
          <button type="button" className="btn-ask-ai" disabled={!canSend} onClick={submit}>Send</button>
        </div>
      </div>
    </section>
  );
}
