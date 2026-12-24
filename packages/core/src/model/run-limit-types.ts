/** What must be up before a run starts. */
export interface RunRequirements {
  /** URLs (an answer below 500 is up) and host:port addresses (a connection is up); {{variables}} work. */
  targets: string[];
  /** Keep trying this long (default: one try). */
  waitMs?: number;
}

export interface SuiteLimits {
  /** The longest the whole run may take (`maxDuration: 10m`). */
  maxDurationMs?: number;
  /** What must be up before it starts (`requires:`). */
  requires?: RunRequirements;
}

export interface RunOverTime {
  /** Stopped because it took longer than it may (then `cancelled` is true as well): the limit, and the steps that were running. */
  overTime?: { limitMs: number; running: string[] };
}
