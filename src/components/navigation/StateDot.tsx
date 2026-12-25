import type { StateTone } from "./fleet";

const COLOR: Record<StateTone, string> = {
  form: "text-warning",
  live: "text-success",
  stopped: "text-muted",
  quiet: "text-(--effort-empty)",
};

/** One 8 px mark. Its shape says the state as well as its colour does: a ringed dot waits for an answer, a full one works, a half one stopped, an empty ring is quiet. */
export function StateDot({ tone }: { tone: StateTone }) {
  return (
    <svg viewBox="0 0 8 8" width={8} height={8} className={`shrink-0 ${COLOR[tone]}`} aria-hidden="true" data-state-dot={tone}>
      {tone === "live" ? <circle cx="4" cy="4" r="3.5" fill="currentColor" /> : null}
      {tone === "form" ? (
        <>
          <circle cx="4" cy="4" r="3.4" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <circle cx="4" cy="4" r="1.7" fill="currentColor" />
        </>
      ) : null}
      {tone === "stopped" ? (
        <>
          <circle cx="4" cy="4" r="3.4" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <path d="M4 .6a3.4 3.4 0 0 0 0 6.8Z" fill="currentColor" />
        </>
      ) : null}
      {tone === "quiet" ? <circle cx="4" cy="4" r="3.1" fill="none" stroke="currentColor" strokeWidth="1.2" /> : null}
    </svg>
  );
}
