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

export function recordStreamDisconnect(reason: StreamDisconnectReason): void {
  counts[reason] += 1;
}

export function readStreamDisconnectMetrics(): Readonly<StreamDisconnectCounts> {
  return { ...counts };
}
