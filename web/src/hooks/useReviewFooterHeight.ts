import { useEffect, useRef } from 'react';

const VAR_NAME = '--review-footer-h';

/** Publishes the review footer's height as a root CSS variable so fixed toasts can sit above its buttons. */
export function useReviewFooterHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement;
    const observer = new ResizeObserver(() => {
      root.style.setProperty(VAR_NAME, `${el.offsetHeight}px`);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty(VAR_NAME);
    };
  }, []);
  return ref;
}
