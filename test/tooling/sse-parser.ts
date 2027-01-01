/**
 * A test-only event-stream parser that follows the WHATWG HTML "Server-sent events" interpretation
 * rules, so fixtures check what a browser EventSource would actually do with our bytes.
 */
export interface ParsedSseEvent {
  readonly type: string;
  readonly data: string;
  readonly lastEventId: string;
}

export interface ParsedSseStream {
  readonly events: readonly ParsedSseEvent[];
  /** Every `retry` value the client accepted, in order. */
  readonly retries: readonly number[];
  /** The reconnection time in effect at the end of the stream, or null if never set. */
  readonly reconnectionTime: number | null;
  /** The last event ID buffer at the end of the stream. */
  readonly lastEventId: string;
}

export function parseEventStream(stream: string): ParsedSseStream {
  const events: ParsedSseEvent[] = [];
  const retries: number[] = [];
  let reconnectionTime: number | null = null;
  let lastEventId = "";
  let idBuffer = "";
  let dataBuffer = "";
  let typeBuffer = "";

  const body = stream.startsWith("\uFEFF") ? stream.slice(1) : stream;
  const lines = body.split(/\r\n|\r|\n/);
  // A trailing block not terminated by a blank line is never dispatched.
  lines.pop();

  for (const line of lines) {
    if (line === "") {
      lastEventId = idBuffer;
      if (dataBuffer === "") {
        typeBuffer = "";
        continue;
      }
      events.push({
        type: typeBuffer === "" ? "message" : typeBuffer,
        data: dataBuffer.endsWith("\n") ? dataBuffer.slice(0, -1) : dataBuffer,
        lastEventId,
      });
      dataBuffer = "";
      typeBuffer = "";
      continue;
    }
    if (line.startsWith(":")) continue;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") typeBuffer = value;
    else if (field === "data") dataBuffer += value + "\n";
    else if (field === "id") {
      if (!value.includes("\u0000")) idBuffer = value;
    } else if (field === "retry" && /^[0-9]+$/.test(value)) {
      reconnectionTime = Number.parseInt(value, 10);
      retries.push(reconnectionTime);
    }
  }
  return { events, retries, reconnectionTime, lastEventId };
}
