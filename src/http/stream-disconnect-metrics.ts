export const STREAM_DISCONNECT_REASONS = [
  "ordinary_close",
  "planned_shutdown",
  "backpressure_timeout",
  "invalid_cursor",
] as const;

export type StreamDisconnectReason = (typeof STREAM_DISCONNECT_REASONS)[number];

type StreamDisconnectCounts = Record<StreamDisconnectReason, number>;

const counts: StreamDisconnectCounts = {
  ordinary_close: 0,
  planned_shutdown: 0,
  backpressure_timeout: 0,
  invalid_cursor: 0,
};

let shuttingDown = false;
const active = new Set<{
  note(reason: StreamDisconnectReason): void;
  end(): void;
}>();

export function markStreamShutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const stream of [...active]) {
    stream.note("planned_shutdown");
    stream.end();
  }
}

export function isStreamShuttingDown(): boolean {
  return shuttingDown;
}

export function recordStreamDisconnect(reason: StreamDisconnectReason): void {
  // Fixed bounded labels only; never attach cursor values or transaction hashes.
  counts[reason] += 1;
}

export function readStreamDisconnectMetrics(): Readonly<StreamDisconnectCounts> {
  return { ...counts };
}

export function registerActiveStream(stream: {
  note(reason: StreamDisconnectReason): void;
  end(): void;
}): () => void {
  active.add(stream);
  return () => {
    active.delete(stream);
  };
}
