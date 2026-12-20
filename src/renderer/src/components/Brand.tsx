export function Mark({ size = 30 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden="true" fill="none">
    <rect x="1" y="1" width="34" height="34" rx="10" fill="var(--accent)" />
    <g fill="var(--onAccent)">
      <circle cx="11.8" cy="24.1" r="3.2" />
      <circle cx="11.8" cy="11.6" r="3.2" />
      <circle cx="24.2" cy="11.6" r="3.2" />
    </g>
    <path d="M11.8 12v12c0-7.3 12.4-2.7 12.4-12" stroke="var(--onAccent)" strokeWidth="2.6" strokeLinecap="round" />
  </svg>
}

export function EmptyChat() {
  return <div className="welcome">
    <svg className="branch-art" viewBox="0 0 230 140" fill="none" aria-hidden="true">
      <g stroke="var(--accent)" strokeWidth="1.6">
        <path d="M115 52V63Q115 74 104 74H59Q48 74 48 85V91" />
        <path d="M115 52V63Q115 74 126 74H171Q182 74 182 85V91" strokeDasharray="4 4" />
        <circle cx="115" cy="56" r="3.5" fill="var(--raised)" />
      </g>
      <g stroke="var(--border)" fill="var(--raised)" strokeWidth="1.5">
        <rect x="54" y="7" width="122" height="45" rx="13" />
        <rect x="1" y="91" width="94" height="40" rx="12" />
        <rect x="135" y="91" width="94" height="40" rx="12" />
      </g>
      <circle cx="77" cy="29.5" r="11" fill="var(--userTint)" />
      <path d="M73 34a4 4 0 018 0 M77 29a2.3 2.3 0 100-4.6 2.3 2.3 0 100 4.6" stroke="var(--user)" strokeWidth="1.5" strokeLinecap="round"/>
      <g stroke="var(--dot)" strokeLinecap="round" strokeWidth="4.5">
        <path d="M99 25h58 M99 34h34 M41 107h37 M41 115h20 M174 107h37 M174 115h26" />
      </g>
      {[21, 155].map(x => <g key={x} transform={`translate(${x} 111)`}>
        <rect x="-10" y="-10" width="20" height="20" rx="6" fill="var(--tint)" />
        <path d="M0-6Q1-1 6 0Q1 1 0 6Q-1 1-6 0Q-1-1 0-6" fill="var(--accent)" />
      </g>)}
    </svg>
    <h1>Start a conversation</h1>
    <p>Start with a question. Branch from any reply and choose what to send with your next message.</p>
  </div>
}
