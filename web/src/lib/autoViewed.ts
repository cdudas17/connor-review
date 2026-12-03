import { APP_CONFIG } from '../config.js';

/** True when `path` matches a `autoViewedPaths` pattern, so its diff starts collapsed as Viewed. */
export function isAutoViewed(path: string, patterns: RegExp[] = APP_CONFIG.autoViewedPaths): boolean {
  return patterns.some((p) => {
    p.lastIndex = 0;
    return p.test(path);
  });
}
