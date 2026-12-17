export function PlayerIcon({ kind }: { kind: 'play' | 'pause' | 'previous' | 'next' | 'fullscreen' | 'back' | 'audio' | 'more' | 'panel' | 'loop' | 'markIn' | 'markOut' | 'chevron' }) {
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === 'play' ? <path d="m5 3 8 5-8 5Z" /> : null}
    {kind === 'pause' ? <path d="M5 3v10M11 3v10" /> : null}
    {kind === 'previous' ? <path d="M3 3v10m9-10L5 8l7 5Z" /> : null}
    {kind === 'next' ? <path d="M13 3v10M4 3l7 5-7 5Z" /> : null}
    {kind === 'fullscreen' ? <path d="M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4" /> : null}
    {kind === 'back' ? <path d="m7 3-5 5 5 5M2 8h12" /> : null}
    {kind === 'audio' ? <path d="M6 12V3l7-1v9M6 6l7-1M6 12c0 3-4 3-4 1s4-3 4-1Zm7-1c0 3-4 3-4 1s4-3 4-1Z" /> : null}
    {kind === 'more' ? <><circle cx="3" cy="8" r=".6" /><circle cx="8" cy="8" r=".6" /><circle cx="13" cy="8" r=".6" /></> : null}
    {kind === 'loop' ? <path d="M3 9V7a2 2 0 0 1 2-2h8m-2-2 2 2-2 2m2 0v2a2 2 0 0 1-2 2H3m2 2-2-2 2-2" /> : null}
    {kind === 'markIn' ? <path d="M7 3H4v10h3m3-8 3 3-3 3" /> : null}
    {kind === 'markOut' ? <path d="M9 3h3v10H9M6 5 3 8l3 3" /> : null}
    {kind === 'chevron' ? <path d="m4 6 4 4 4-4" /> : null}
    {kind === 'panel' ? <><rect x="2" y="2" width="12" height="12" rx="2" /><path d="M6 2v12" /></> : null}
  </svg>
}
