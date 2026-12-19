# Route health capacity vs wallet quote

Route health values are observations sampled from the indexer. They can be up to
120000 ms old, as defined by `ROUTE_HEALTH_SAMPLE_AGE_POLICY.maxSampleAgeMs`.
The `stale` flag marks older samples.

`flowAvailable` is an observed value. No published capacity is a transaction
guarantee; a wallet quote performs its own checks.

## Disabled lane example

A lane whose latest sample has `available: false` and blocker code other than 0
is disabled. The response keeps the observed `flowAvailable` value.

## Unsampled lane example

A lane with no samples returns `sampleStatus: "no_samples"` in the history
endpoint and no current health row in the latest endpoint.
