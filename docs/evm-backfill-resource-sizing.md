# EVM backfill resource sizing

Backfill range size should be estimated from observed log density, not from a successful process exit alone.

- **Density:** inspect recent completed ranges and the number of logs written per block. Use observed density to estimate `logs/block`.
- **Bandwidth:** estimate provider bytes and RPC calls as `block_count / log_range * request overhead`, then reserve headroom for retries and response padding.
- **Write pressure:** estimate database writes as matching logs plus ignored/conflict records. A range with few matching logs can still have high provider pressure.
- **Batch size:** start below the configured `logRange`, reduce when response limits or write latency rise, and increase only after observed success with margin.
- **Progress indicators:** use `next`, `to`, `blockCount`, `pageCount`, and current/terminal job state. A successful exit may mean "no more work" or "cancelled/failed"; read the reported state and counts before inferring coverage.
- **Pressure labels:** backfill previews report `small`, `moderate`, or `high` by fixed block-count bands relative to configured log range; these labels do not expose provider filters.

Never infer complete coverage from exit status alone. Confirm the reported from/to range, completed pages, logs written/ignored, cursor position, and final job state.
