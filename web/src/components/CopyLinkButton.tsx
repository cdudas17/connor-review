import { useEffect, useRef, useState } from 'react';

interface Props {
  url: string;
  /** Accessible label. Defaults to "Copy link". */
  label?: string;
  className?: string;
}

/** Small header-adjacent button that copies a comment's GitHub URL to the
 * clipboard and flips to a "Copied!" state briefly. Falls back to a manual
 * prompt if the clipboard API isn't available (older Safari, no https). */
export function CopyLinkButton({ url, label = 'Copy link', className }: Props) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  const onClick = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      window.prompt('Copy this link:', url);
      return;
    }
    setCopied(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      className={`copy-link-btn${copied ? ' copy-link-btn-copied' : ''}${className ? ` ${className}` : ''}`}
      onClick={onClick}
      title={copied ? 'Copied' : label}
      aria-label={copied ? 'Copied' : label}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}

function CopyIcon() {
  // Heroicons-style 16px clipboard/document-duplicate. Matches the rest
  // of the app's 16px inline icons.
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
      <rect x="4" y="2.5" width="8" height="10" rx="1.5" />
      <path d="M6 5.5H2.5A1.5 1.5 0 0 0 1 7v6.5A1.5 1.5 0 0 0 2.5 15H9a1.5 1.5 0 0 0 1.5-1.5V12.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" focusable="false">
      <path d="M3 8.5l3 3 7-7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
