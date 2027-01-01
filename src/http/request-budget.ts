import type { FastifyInstance, FastifyRequest } from "fastify";

import type { Queryable, QueryResultRows } from "../db/pool.js";

/** Public reads must finish promptly even when an upstream client keeps its socket open. */
export const PUBLIC_READ_BUDGET_MS = 10_000;

export class RequestBudgetExceededError extends Error {
  readonly statusCode = 504;

  constructor() {
    super("public read exceeded its request budget");
    this.name = "RequestBudgetExceededError";
  }
}

export class RequestShutdownError extends Error {
  readonly statusCode = 503;

  constructor() {
    super("server is shutting down");
    this.name = "RequestShutdownError";
  }
}

interface ServerShutdownState {
  readonly controller: AbortController;
  readonly activeQueries: Set<Promise<unknown>>;
  readonly listeners: Set<() => void>;
  readonly drainTimeoutMs: number;
}

const serverShutdownStates = new WeakMap<FastifyInstance, ServerShutdownState>();
const requestShutdownStates = new WeakMap<FastifyRequest, ServerShutdownState>();

async function waitForDrain(
  activeQueries: ReadonlySet<Promise<unknown>>,
  drainTimeoutMs: number,
): Promise<void> {
  if (activeQueries.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...activeQueries]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, drainTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Links Fastify's `preClose` shutdown hook to in-flight request queries and SSE streams so
 * server shutdown aborts pending reads and waits for cancellation within the drain budget.
 */
export function attachServerShutdown(
  app: FastifyInstance,
  drainTimeoutMs = PUBLIC_READ_BUDGET_MS,
): void {
  const state: ServerShutdownState = {
    controller: new AbortController(),
    activeQueries: new Set(),
    listeners: new Set(),
    drainTimeoutMs,
  };
  serverShutdownStates.set(app, state);
  app.addHook("onRequest", (request, _reply, done) => {
    requestShutdownStates.set(request, state);
    done();
  });
  app.addHook("preClose", async () => {
    state.controller.abort(new RequestShutdownError());
    for (const listener of [...state.listeners]) {
      state.listeners.delete(listener);
      listener();
    }
    await waitForDrain(state.activeQueries, state.drainTimeoutMs);
  });
}

export function requestShutdownSignal(request: FastifyRequest): AbortSignal | undefined {
  return (requestShutdownStates.get(request) ?? serverShutdownStates.get(request.server))
    ?.controller.signal;
}

export function onServerShutdown(request: FastifyRequest, listener: () => void): () => void {
  const state = requestShutdownStates.get(request) ?? serverShutdownStates.get(request.server);
  if (state === undefined) return () => undefined;
  if (state.controller.signal.aborted) {
    listener();
    return () => undefined;
  }
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Couples a database query to the HTTP connection, server shutdown, and a bounded read budget.
 * Database owns server-side cancellation and waits for it before releasing its client.
 */
export async function requestQuery(
  request: FastifyRequest,
  db: Queryable,
  sql: string,
  params: readonly unknown[] = [],
  budgetMs = PUBLIC_READ_BUDGET_MS,
  externalSignal?: AbortSignal,
): Promise<QueryResultRows> {
  const state = requestShutdownStates.get(request) ?? serverShutdownStates.get(request.server);
  if (state?.controller.signal.aborted) {
    throw new RequestShutdownError();
  }
  if (externalSignal?.aborted) {
    externalSignal.throwIfAborted();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new RequestBudgetExceededError());
  }, budgetMs);

  const abort = () => {
    controller.abort(new Error("request connection closed"));
  };
  const abortFromShutdown = () => {
    controller.abort(new RequestShutdownError());
  };
  const abortFromExternal = () => {
    controller.abort(externalSignal?.reason);
  };
  request.raw.once("aborted", abort);
  request.raw.socket.once("close", abort);
  const removeShutdownListener = onServerShutdown(request, abortFromShutdown);
  externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
  if (request.raw.socket.destroyed) abort();

  let queryPromise: Promise<QueryResultRows> | undefined;
  try {
    queryPromise = db.query(sql, params, { signal: controller.signal });
    state?.activeQueries.add(queryPromise);
    return await queryPromise;
  } catch (error) {
    if (state?.controller.signal.aborted) {
      throw new RequestShutdownError();
    }
    throw error;
  } finally {
    if (queryPromise !== undefined) state?.activeQueries.delete(queryPromise);
    clearTimeout(timer);
    request.raw.off("aborted", abort);
    request.raw.socket.off("close", abort);
    removeShutdownListener();
    externalSignal?.removeEventListener("abort", abortFromExternal);
  }
}
