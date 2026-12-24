# Live event-stream delivery

<!-- documented-symbol: DEFAULT_STREAM_RATE_LIMIT_MAX, STREAM_CURSOR_TTL_MS, STREAM_REPLAY_LIMIT -->

Hyperion exposes a public, read-only Server-Sent Events (SSE) stream for tracking a single indexed
transfer's lifecycle:

- `GET /v1/transfers/:id/stream` (alias: `GET /api/v1/transfers/:id/stream`)

`:id` is the indexed transfer's positive decimal-string identifier (for example, `"123"`). All
amounts, nonces, block numbers, and transfer/history IDs remain base-10 strings so full-width
identifiers never lose precision in JavaScript.

## Security and browser credentials assumptions

The public API serves indexed chain state only. **It does not accept wallet secrets, private keys,
seed phrases, signed transactions, API keys, cookies, or user authentication tokens.**

From `src/http/server.ts`:

- `Access-Control-Allow-Origin: *` is returned on all responses, with no
  `Access-Control-Allow-Credentials: true` header.
- `Access-Control-Allow-Headers` permits `Accept`, `Content-Type`, `If-None-Match`,
  `X-API-Schema-Version`, and `Last-Event-ID`. The last one lets a cross-origin `fetch` client
  resume a stream after reconnecting: the browser preflights the request, and without this header
  the reconnect fails before the stream opens.
- `Access-Control-Expose-Headers` exposes `ETag`, `Cache-Control`, `X-API-Schema-Version`, and
  `Retry-After`.

Client implications:

- **Never send credentials or wallet secrets:** Do not attach `Authorization` headers, cookies,
  signer material, or wallet secrets to any stream or REST request.
- **`EventSource` in browsers:** Construct `new EventSource(url)` with the default
  `withCredentials: false`. Passing `{ withCredentials: true }` fails CORS checks against
  `Access-Control-Allow-Origin: *`.
- **`fetch` in browsers and Node.js:** Pass `credentials: "omit"` (never `"include"`).
- **Schema version negotiation:** `EventSource` cannot send custom request headers, so pass
  `?schemaVersion=1.1` in the URL when you want the `1.1` metadata envelope (`1.0` is the
  default). `fetch` clients can use either `?schemaVersion=1.1` or `X-API-Schema-Version: 1.1`.
- **Cross-origin `Last-Event-ID` with `fetch`:** Native `EventSource` automatically sends the
  `Last-Event-ID` header on browser reconnects without triggering a custom-header CORS preflight.
  Because `Access-Control-Allow-Headers` does not list `Last-Event-ID`, direct cross-origin browser
  `fetch` requests that set a `Last-Event-ID` header will fail CORS preflight unless proxied
  same-origin. Use `EventSource` in cross-origin browsers, or use `fetch` with `Last-Event-ID`
  from Node.js / a same-origin backend proxy.

## Stream parameters and rate limits

Optional query parameters on `GET /v1/transfers/:id/stream`:

| Query parameter       | Allowed range / values | Default | Notes                                                 |
| --------------------- | ---------------------- | ------- | ----------------------------------------------------- |
| `schemaVersion`       | `"1.0"` or `"1.1"`     | `"1.0"` | Unsupported values return `400`.                      |
| `pollIntervalMs`      | `1000`–`30000` ms      | `1000`  | Out-of-range values are clamped (`stream-intervals`). |
| `heartbeatIntervalMs` | `5000`–`60000` ms      | `15000` | Out-of-range values are clamped (`stream-intervals`). |

Stream connections have a dedicated rate-limit budget (`DEFAULT_STREAM_RATE_LIMIT_MAX = 20`
requests per `60000` ms per client IP by default). Exceeding it returns `429 too_many_requests`
with a `Retry-After` header (seconds) and JSON `retryAfterMs`.

## Reverse-proxy buffering (supported host configuration)

The stream endpoint sends the first `transfer_update` frame immediately after the HTTP 200 response
headers, then keeps the connection open for poll/heartbeat events. Reverse proxies that buffer
upstream responses (common with nginx-style defaults) can delay that first frame until the buffer
fills or the upstream closes.

The server sets these headers on every successful stream response; deployments must preserve them
end-to-end so the client receives the initial frame without delay:

| Header              | Value               | Why it must reach the client                                                                  |
| ------------------- | ------------------- | --------------------------------------------------------------------------------------------- |
| `Content-Type`      | `text/event-stream` | Identifies the response as an SSE stream.                                                     |
| `Cache-Control`     | `no-cache`          | Prevents caches/proxies from storing or reusing stream state.                                 |
| `Connection`        | `keep-alive`        | Keeps the HTTP connection open for incremental events.                                        |
| `X-Accel-Buffering` | `no`                | Disables response buffering in nginx-style proxies so the first frame is flushed immediately. |

The regression test in `test/unit/stream-proxy-buffering.test.ts` exercises this with a local
buffering proxy configured like the supported host: when `X-Accel-Buffering: no` is present the
proxy streams bytes through, and the test fails if the initial `transfer_update` frame is delayed.

## Current event names

Every SSE event frame includes an opaque `id:` cursor token, an `event:` name, and a JSON `data:`
payload. Heartbeat comments (`: ping\n\n`) are emitted on `heartbeatIntervalMs` to keep idle
connections alive.

| Event name        | When emitted                                                                                       | Payload shape                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `rail_transition` | During `Last-Event-ID` replay (up to 100 rows) and when new `rail_attestation_history` rows commit | `{ transferId, historyId, oldStatus, newStatus, reason, railStatus, evidenceReference, observedAt }` |
| `transfer_update` | Immediately on connect (after any replayed `rail_transition` events) and on state changes          | `Transfer` (or `Transfer` + `schemaVersion` + `metadata` when `schemaVersion=1.1`)                   |
| `complete`        | When `destination.delivered === true`, `stage === "delivered"`, or `stage === "settled"`           | Same `Transfer` shape as `transfer_update`; server closes the stream immediately afterward           |
| `resync`          | Mid-stream if polling detects an unusable cursor window (for example, `> 100` missed transitions)  | `{ error: "cursor_expired", message: "...", resync: true }`; server closes the stream                |

Notes on lifecycle semantics:

- `rail_transition` events report sanitized candidate rail diagnostics (`pending`, `attested`,
  `delivered`, `failed`, `expired`). Provider status alone never proves destination payout; check
  `destination.delivered === true` and `destination.provenance.status === "confirmed"` on
  `transfer_update` / `complete`.
- `stage === "failed"` and `stage === "parked"` do **not** emit `complete` or close the stream,
  because failed transfers can be operator-requeued and parked claims can later transition to
  `settled`.
- Close the client stream as soon as `complete` arrives so reconnect logic does not reopen a
  finished transfer.

## Cursor format and when a cursor can no longer be used

As implemented in `src/http/stream-cursor.ts`, each event's `id:` line is a base64url JSON cursor
binding `{ v: 1, transferId, historyId, at }` (maximum 512 characters).

A cursor cannot be used and triggers `StreamCursorError` (`409 cursor_expired`) when any of the
following occur:

1. **Expired TTL:** More than `STREAM_CURSOR_TTL_MS` (15 minutes) elapsed since the cursor was
   issued.
2. **Replay window exceeded:** More than `STREAM_REPLAY_LIMIT` (100) `rail_attestation_history`
   transitions occurred for the transfer since the cursor's `historyId`.
3. **Transfer mismatch or tampering:** The token is malformed, exceeds 512 chars, has `v !== 1`, has
   a `transferId` different from `:id`, has a future timestamp, or names a `historyId` ahead of or
   missing from that transfer's `rail_attestation_history`.

How the server reports an unusable cursor:

- **On connect/reconnect with `Last-Event-ID`:** HTTP `409 Conflict` JSON body:
  ```json
  {
    "error": "cursor_expired",
    "code": "bad_request",
    "message": "Reconnect without Last-Event-ID to resync current transfer state.",
    "resync": true,
    "requestId": "..."
  }
  ```
- **Mid-stream during polling:** An SSE `event: resync` frame with the same `cursor_expired` /
  `resync: true` JSON payload, followed by immediate stream closure.

What clients must do when a cursor can no longer be used:

1. **Discard the stored cursor** immediately — never retry with the rejected `Last-Event-ID`.
2. **Resync canonical state** by calling `GET /v1/transfers/:id` (with `credentials: "omit"`).
   - If the response is `404`, stop (the transfer does not exist).
   - If the transfer is already finalized (`destination.delivered` or `stage === "delivered"` or
     `stage === "settled"`), emit the snapshot and do not reconnect.
3. **Open a new stream without `Last-Event-ID`:**
   - In `EventSource`, close the existing instance (`es.close()`) and construct a **new**
     `EventSource(url)` so the browser clears its internal `Last-Event-ID` buffer.
   - In `fetch`, clear `lastEventId = null` before opening the next stream request.
   - The new connection begins from the latest committed transition and immediately sends a fresh
     `transfer_update` snapshot with a new cursor.

## `EventSource` client example (browser)

This example works directly in browsers against cross-origin deployments:

- Uses `withCredentials: false` (default) so CORS succeeds with `Access-Control-Allow-Origin: *`.
- Passes `?schemaVersion=1.1` as a query parameter instead of a custom header.
- Relies on browser-managed `Last-Event-ID` for transient drops, and handles both in-band
  `resync` events and `EventSource.CLOSED` errors (which occur on HTTP `409`, `404`, or `429`) by
  resynchronizing via `GET /v1/transfers/:id` and opening a fresh `EventSource` without a stale
  cursor.

```ts
export interface StreamOptions {
  apiBaseUrl: string;
  transferId: string;
  schemaVersion?: "1.0" | "1.1";
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  signal?: AbortSignal;
  onTransition?: (transition: Record<string, unknown>) => void;
  onUpdate: (transfer: Record<string, unknown>) => void;
  onComplete?: (transfer: Record<string, unknown>) => void;
  onError?: (error: Error) => void;
}

function isTransferFinalized(transfer: Record<string, unknown>): boolean {
  const destination = transfer.destination as Record<string, unknown> | undefined;
  return (
    destination?.delivered === true ||
    transfer.stage === "delivered" ||
    transfer.stage === "settled"
  );
}

function buildStreamUrl(options: StreamOptions): string {
  const url = new URL(
    `/v1/transfers/${encodeURIComponent(options.transferId)}/stream`,
    options.apiBaseUrl,
  );
  url.searchParams.set("schemaVersion", options.schemaVersion ?? "1.1");
  if (options.pollIntervalMs !== undefined) {
    url.searchParams.set("pollIntervalMs", String(options.pollIntervalMs));
  }
  if (options.heartbeatIntervalMs !== undefined) {
    url.searchParams.set("heartbeatIntervalMs", String(options.heartbeatIntervalMs));
  }
  return url.toString();
}

export function subscribeTransferWithEventSource(options: StreamOptions): () => void {
  const streamUrl = buildStreamUrl(options);
  const detailUrl = new URL(
    `/v1/transfers/${encodeURIComponent(options.transferId)}`,
    options.apiBaseUrl,
  );
  detailUrl.searchParams.set("schemaVersion", options.schemaVersion ?? "1.1");

  let es: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let attempt = 0;

  const cleanup = () => {
    stopped = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (es !== null) {
      es.close();
      es = null;
    }
  };

  if (options.signal) {
    if (options.signal.aborted) {
      cleanup();
      return cleanup;
    }
    options.signal.addEventListener("abort", cleanup, { once: true });
  }

  const scheduleReconnect = (delayMs: number) => {
    if (stopped) return;
    const jitter = Math.floor(Math.random() * 250);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connectFresh();
    }, delayMs + jitter);
  };

  const resyncAndMaybeReconnect = async () => {
    if (stopped) return;
    attempt += 1;
    const backoffMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));

    try {
      // Public read-only fetch: omit credentials and never send wallet secrets.
      const res = await fetch(detailUrl.toString(), {
        credentials: "omit",
        cache: "no-store",
        ...(options.signal ? { signal: options.signal } : {}),
      });

      if (res.status === 404 || res.status === 400) {
        options.onError?.(new Error(`Transfer stream stopped with HTTP ${String(res.status)}`));
        cleanup();
        return;
      }

      if (res.status === 429) {
        const retryAfterHeader = Number(res.headers.get("Retry-After"));
        const body = (await res.json().catch(() => ({}))) as { retryAfterMs?: number };
        const waitMs =
          typeof body.retryAfterMs === "number"
            ? body.retryAfterMs
            : Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
              ? retryAfterHeader * 1000
              : backoffMs;
        scheduleReconnect(waitMs);
        return;
      }

      if (res.ok) {
        const snapshot = (await res.json()) as Record<string, unknown>;
        options.onUpdate(snapshot);
        if (isTransferFinalized(snapshot)) {
          options.onComplete?.(snapshot);
          cleanup();
          return;
        }
      }

      // Open a brand-new EventSource so any expired/invalid Last-Event-ID is discarded.
      scheduleReconnect(backoffMs);
    } catch (error) {
      if (stopped) return;
      options.onError?.(error instanceof Error ? error : new Error("Resync failed"));
      scheduleReconnect(backoffMs);
    }
  };

  const connectFresh = () => {
    if (stopped) return;
    if (es !== null) {
      es.close();
      es = null;
    }

    // Default withCredentials is false, matching Access-Control-Allow-Origin: *.
    const source = new EventSource(streamUrl);
    es = source;

    source.addEventListener("rail_transition", (event) => {
      attempt = 0;
      const payload = JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>;
      options.onTransition?.(payload);
    });

    source.addEventListener("transfer_update", (event) => {
      attempt = 0;
      const payload = JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>;
      options.onUpdate(payload);
    });

    source.addEventListener("complete", (event) => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>;
      options.onComplete?.(payload);
      cleanup();
    });

    source.addEventListener("resync", () => {
      // Cursor exceeded replay bounds mid-stream: close and resync without Last-Event-ID.
      source.close();
      if (es === source) es = null;
      void resyncAndMaybeReconnect();
    });

    source.addEventListener("error", () => {
      if (stopped) return;
      // When EventSource transitions to CLOSED (e.g., 409 cursor_expired, 404, 429),
      // resync via REST and replace the instance to drop any unusable Last-Event-ID.
      if (source.readyState === EventSource.CLOSED) {
        if (es === source) es = null;
        void resyncAndMaybeReconnect();
      }
      // If readyState === EventSource.CONNECTING, the browser automatically retries
      // with its last received Last-Event-ID.
    });
  };

  connectFresh();
  return cleanup;
}
```

## `fetch`-stream client example (Node.js / same-origin)

Use `fetch` with a `ReadableStream` SSE parser when you need explicit control over headers,
custom backoff, or Node.js execution (`Node >= 22.13`).

- Passes `credentials: "omit"` and never sends cookies, API keys, or wallet secrets.
- Captures the `id:` field from each dispatched SSE frame and sends `Last-Event-ID` on reconnect.
- Handles `409 cursor_expired` and in-band `event: resync` by clearing `lastEventId`, fetching
  `GET /v1/transfers/:id` to resynchronize state, and reconnecting without `Last-Event-ID` if the
  transfer is not yet finalized.
- Respects `429` `Retry-After` / `retryAfterMs` and applies capped exponential backoff with jitter.

```ts
export interface FetchStreamOptions {
  apiBaseUrl: string;
  transferId: string;
  schemaVersion?: "1.0" | "1.1";
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  signal?: AbortSignal;
  onTransition?: (transition: Record<string, unknown>) => void;
  onUpdate: (transfer: Record<string, unknown>) => void;
  onComplete?: (transfer: Record<string, unknown>) => void;
}

interface ParsedSseEvent {
  id: string | undefined;
  event: string;
  data: string;
}

function parseSseBlock(block: string): ParsedSseEvent | null {
  let id: string | undefined;
  let event = "message";
  const dataLines: string[] = [];

  for (const rawLine of block.split("\n")) {
    if (rawLine.length === 0 || rawLine.startsWith(":")) {
      // Empty line or SSE heartbeat comment (e.g. ": ping").
      continue;
    }
    const colonIndex = rawLine.indexOf(":");
    const field = colonIndex === -1 ? rawLine : rawLine.slice(0, colonIndex);
    const rawValue = colonIndex === -1 ? "" : rawLine.slice(colonIndex + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

    if (field === "id" && !value.includes("\0")) {
      id = value;
    } else if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  return { id, event, data: dataLines.join("\n") };
}

function isFinalized(transfer: Record<string, unknown>): boolean {
  const destination = transfer.destination as Record<string, unknown> | undefined;
  return (
    destination?.delivered === true ||
    transfer.stage === "delivered" ||
    transfer.stage === "settled"
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function consumeTransferStream(options: FetchStreamOptions): Promise<void> {
  const version = options.schemaVersion ?? "1.1";
  const streamUrl = new URL(
    `/v1/transfers/${encodeURIComponent(options.transferId)}/stream`,
    options.apiBaseUrl,
  );
  if (options.pollIntervalMs !== undefined) {
    streamUrl.searchParams.set("pollIntervalMs", String(options.pollIntervalMs));
  }
  if (options.heartbeatIntervalMs !== undefined) {
    streamUrl.searchParams.set("heartbeatIntervalMs", String(options.heartbeatIntervalMs));
  }

  const detailUrl = new URL(
    `/v1/transfers/${encodeURIComponent(options.transferId)}`,
    options.apiBaseUrl,
  );

  let lastEventId: string | null = null;
  let attempt = 0;

  const resyncSnapshot = async (): Promise<boolean> => {
    const res = await fetch(detailUrl.toString(), {
      credentials: "omit",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "X-API-Schema-Version": version,
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.status === 404) {
      throw new Error(`Transfer ${options.transferId} not found`);
    }
    if (!res.ok) return false;
    const snapshot = (await res.json()) as Record<string, unknown>;
    options.onUpdate(snapshot);
    if (isFinalized(snapshot)) {
      options.onComplete?.(snapshot);
      return true;
    }
    return false;
  };

  while (!options.signal?.aborted) {
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "X-API-Schema-Version": version,
    };
    if (lastEventId !== null) {
      headers["Last-Event-ID"] = lastEventId;
    }

    let response: Response;
    try {
      response = await fetch(streamUrl.toString(), {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) return;
      attempt += 1;
      const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
      await sleep(delayMs + Math.floor(Math.random() * 250), options.signal);
      continue;
    }

    if (response.status === 404 || response.status === 400) {
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      throw new Error(body.message ?? `Stream rejected with HTTP ${String(response.status)}`);
    }

    if (response.status === 409) {
      // Cursor expired, invalid, or replay window (> 100 transitions) exceeded.
      // Discard Last-Event-ID, resync current transfer state, and reconnect fresh if active.
      lastEventId = null;
      const done = await resyncSnapshot();
      if (done) return;
      attempt = 0;
      continue;
    }

    if (response.status === 429) {
      const retryAfterSeconds = Number(response.headers.get("Retry-After"));
      const body = (await response.json().catch(() => ({}))) as { retryAfterMs?: number };
      const waitMs =
        typeof body.retryAfterMs === "number"
          ? body.retryAfterMs
          : Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
            ? retryAfterSeconds * 1000
            : 5000;
      await sleep(waitMs + Math.floor(Math.random() * 250), options.signal);
      continue;
    }

    if (!response.ok || response.body === null) {
      attempt += 1;
      const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
      await sleep(delayMs + Math.floor(Math.random() * 250), options.signal);
      continue;
    }

    attempt = 0;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let needsResync = false;

    try {
      while (!options.signal?.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");

        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");

          const parsed = parseSseBlock(block);
          if (parsed === null) continue;
          if (parsed.id !== undefined) {
            lastEventId = parsed.id;
          }

          const payload = JSON.parse(parsed.data) as Record<string, unknown>;
          if (parsed.event === "rail_transition") {
            options.onTransition?.(payload);
          } else if (parsed.event === "transfer_update") {
            options.onUpdate(payload);
          } else if (parsed.event === "complete") {
            options.onComplete?.(payload);
            return;
          } else if (parsed.event === "resync") {
            // Mid-stream replay window exceeded: drop the cursor and resync.
            lastEventId = null;
            needsResync = true;
            break;
          }
        }

        if (needsResync) break;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }

    if (options.signal?.aborted) return;

    if (needsResync) {
      const done = await resyncSnapshot();
      if (done) return;
      continue;
    }

    attempt += 1;
    const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
    await sleep(delayMs + Math.floor(Math.random() * 250), options.signal);
  }
}
```
