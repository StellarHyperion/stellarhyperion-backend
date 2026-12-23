# Stellar event decoder compatibility

This matrix describes the checked-in deployment record and this backend's decoder. A deployment
record is current only when its `schemaVersion` is supported by the protocol validator; an unknown
version is unsupported and is rejected at configuration load rather than treated as current.

## Deployed variants

| Deployment variant | Record | Schema version | Compatibility |
| --- | --- | ---: | --- |
| `stellar-testnet` | [`deployments/testnet.json`](../deployments/testnet.json) | 1 | Supported |
| Any unrecognized schema version | Any deployment record | other than 1 | Unsupported; not advertised as current |

## Router topics

All supported tags use the `hyperion` event namespace. These are decoded by
[`src/chains/stellar/events.ts`](../src/chains/stellar/events.ts).

| Topic tag | Decoder result | Compatibility |
| --- | --- | --- |
| `out` | `bridgeOut` | Supported |
| `in` | `bridgeIn` | Supported |
| `park` | `claimParked` | Supported |
| `settled` | `claimSettled` | Supported |
| `queued` | `actionQueued` | Supported |
| `executed` | `actionExecuted` | Supported |
| `cancelled` | `actionCancelled` | Supported |
| `token` | `tokenRegistered` | Supported |
| `route` | `routeConfigured` | Supported |
| `pause` | `pauseSet` | Supported |
| `config`, `flow` | `ignored` (recognized, no row written) | Recognized |
| Any other tag | `unknown` (reported, not decoded) | Unsupported |

Unknown tags and schema versions must not be presented as compatible merely because an older
deployment record or decoder is available.
