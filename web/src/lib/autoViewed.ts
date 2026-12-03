import { APP_CONFIG } from '../config.js';

export function isAutoViewed(path: string, patterns: RegExp[] = APP_CONFIG.autoViewedPaths): boolean {
  return patterns.some((p) => {
    // A /g regex keeps lastIndex between test() calls.
    p.lastIndex = 0;
    return p.test(path);
  });
}
