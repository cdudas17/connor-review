import type { ChatContext } from './chatStream.js';
import type { ReviewThread } from '../types.js';

const MAX_EXCERPT = 4000;

/** Chat context for a review thread: its comment bodies, oldest first. */
export function threadChatContext(thread: ReviewThread): ChatContext {
  return {
    kind: 'thread',
    path: thread.path,
    line: thread.line,
    url: thread.comments[0]?.url ?? null,
    excerpt: thread.comments.map((c) => c.body).join('\n---\n').slice(0, MAX_EXCERPT),
  };
}
