# Refreshing a transfer detail after it changes

A transfer can move through several stages after your client first reads it. This guide covers how
a client should refresh one transfer's detail when a list view still shows older data, and why the
local submission record must stay intact while it does so.

Related: [live event-stream delivery](./live-event-stream-delivery.md) describes the stream
that can signal a change, and its resync rules.

## Endpoints involved

| Endpoint                                | Cache behavior                                                                 | Used for                                        |
| --------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------- |
| `GET /v1/transfers/:id`                 | `Cache-Control: private, no-cache, max-age=0, must-revalidate`, with an `ETag` | Canonical state of one transfer                 |
| `GET /v1/transfers/:originChain/:nonce` | Same as above                                                                  | Canonical state when you know the nonce         |
| `GET /v1/transfers?…` (list)            | `Cache-Control: no-store`                                                      | Browsing; rows may lag the detail               |
| `GET /v1/transfers/:id/stream`          | Server-sent events                                                             | Change notifications while a transfer is active |

The detail response is revalidated on every use because it is marked `no-cache`. A client that sends
`If-None-Match` with the stored `ETag` receives either `200` with a new body and `ETag`, or `304`
with no body. A `304` means the stored body is still current. Keep that body and its `ETag`.

The list is not cacheable, so a list page is only a snapshot taken when it was fetched. Nothing in
the HTTP layer updates it when a detail changes.

## Why the list and the detail can disagree

Each list row and each detail response is built from the transfer at the moment of the request.
Between two requests, the transfer can advance. Any view that keeps list rows in memory will
therefore show an older stage than a fresh detail request returns. This is expected. It is not an
error and should not be "fixed" by merging the detail into the list in the same request.

## Safe refresh sequence

Use this sequence when a user opens a transfer, or when a stream or polling tick reports a change
for a transfer that a list is displaying.

1. **Render from what you already have.** Show the list row, or the last detail you stored, with its
   known stage. Do not blank the row while the refresh runs.
2. **Request the detail with its validator.** Send `GET /v1/transfers/:id` with
   `If-None-Match: <stored ETag>`.
   - `200`: parse the body, store the new body and its `ETag`, and render it.
   - `304`: keep the stored body and render it. Do not clear or replace it.
   - `404`: the transfer is not visible through this API. Stop refreshing it and keep the local
     submission record (see below).
   - `5xx` or network failure: keep the last rendered state and retry later with backoff.
3. **Update the list row by identity, not by position.** Match the row by the transfer `id` and
   replace only the fields that the detail provides for that row. Do not reorder the list, insert
   new rows, or remove rows as a side effect of one detail refresh. Pagination and sort order belong
   to the next list request.
4. **Mark the list as stale rather than reloading it.** If the detail's stage differs from the row's
   stage, the list is now older than the detail. Show the updated row and, if the list is
   presented as a complete view, indicate that other rows may also have changed. Reload the list
   only when the user asks for it, or on its own refresh schedule.
5. **Resume change tracking.** If the transfer is not final, keep the stream or polling going.
   If the stream reports a `resync` event or a `cursor_expired` error, follow the resync rules in
   the stream guide and then return to step 2.

## What to invalidate, and what to keep

Invalidate or replace:

- **The stored detail body for that `id`** when a `200` arrives. The `ETag` changes with the body.
- **The matching list row** (by `id`), using only fields the detail supplies.
- **Any derived view** that computes a status from the row, such as a progress bar or a "waiting"
  label. Recompute it from the new stage.
- **The stream cursor** for that transfer when the stream reports `resync` or `cursor_expired`.
  Discard it and do not reuse it on the next connection.

Do not invalidate:

- **The local submission record.** This is the record your client wrote when it submitted the
  transfer, such as the transaction hash, the submitted amount, the origin chain, and the time the
  user confirmed it. It describes what the client did. The API describes what the network later
  reported. Those are different facts, and the detail may not yet reflect the submission (for
  example, right after submission, or after a `404`).
- **The `ETag` on a `304`.** It still identifies the current body.
- **Other transfers' rows and cached details.** A refresh is scoped to one transfer `id`.

### Why the submission record stays intact

- The API can lag or be unavailable. If a refresh clears the submission record, the client loses the
  only copy of the information the user needs to find or dispute the transfer.
- The submission record is the input to lookups by transaction hash (`/v1/transfers/by-tx/...`)
  and to recovery after a reload. Removing it breaks both.
- When the detail later arrives, it should be matched to the submission record. Overwriting the
  record with the detail loses the client's own timestamps and inputs. Store the detail alongside
  the record instead.

## Example sequence (pseudocode)

```ts
async function refreshDetail(id: string, store: Store, list: ListView) {
  const cached = store.detail(id); // { body, etag } or undefined
  const headers: Record<string, string> = { Accept: "application/json" };
  if (cached?.etag) headers["If-None-Match"] = cached.etag;

  const res = await fetch(`/v1/transfers/${encodeURIComponent(id)}`, {
    headers,
    credentials: "omit",
  });

  if (res.status === 304 && cached) {
    list.updateRow(id, cached.body); // same body, nothing to store again
    return;
  }
  if (res.status === 200) {
    const body = await res.json();
    store.setDetail(id, { body, etag: res.headers.get("ETag") ?? undefined });
    list.updateRow(id, body); // replace only this row, by id
    list.markStale(); // the rest of the list is a snapshot
    return;
  }
  if (res.status === 404) return; // keep the submission record
  throw new Error(`transfer detail refresh failed: ${res.status}`); // keep last render; retry
}
```

`store.setDetail` must not touch the submission record. Keep the two in separate storage keys, for
example `submission:<localId>` for the record and `detail:<transferId>` for the API state, and link
them by transfer `id` once the API returns one.

## Checklist

- [ ] Render the last known state while refreshing.
- [ ] Send `If-None-Match` with the stored `ETag`, and treat `304` as "keep the body".
- [ ] Update list rows by `id` only, and mark the list stale rather than reordering it.
- [ ] Discard the stream cursor on `resync` or `cursor_expired`.
- [ ] Never delete or overwrite the local submission record during a refresh.
