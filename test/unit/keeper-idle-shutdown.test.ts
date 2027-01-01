import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../../src/config/config.js";
import { KeeperWorker } from "../../src/keeper/worker.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger, RecordingDb } from "../stellar-fakes.js";

const harness = vi.hoisted(() => ({
  connect: vi.fn<() => Promise<void>>(),
  workerClose: vi.fn<() => Promise<void>>(),
  queueClose: vi.fn<() => Promise<void>>(),
  disconnect: vi.fn(),
  schedules: vi.fn<() => Promise<void>>(),
  removeSchedules: vi.fn<() => Promise<void>>(),
}));

vi.mock("bullmq", () => ({
  Queue: class {
    upsertJobScheduler = harness.schedules;
    removeJobScheduler = harness.removeSchedules;
    close = harness.queueClose;
  },
  Worker: class {
    on = vi.fn();
    close = harness.workerClose;
  },
}));

vi.mock("ioredis", () => ({
  Redis: class {
    connect = harness.connect;
    disconnect = harness.disconnect;
  },
}));

describe("keeper worker idle shutdown (#479)", () => {
  const config = loadConfig({
    env: completeEnv({ KEEPER_ENABLED: "true", KEEPER_STELLAR_SECRET: undefined }),
  });
  const { logger } = capturingLogger();

  beforeEach(() => {
    harness.connect.mockReset().mockResolvedValue(undefined);
    harness.workerClose.mockReset().mockResolvedValue(undefined);
    harness.queueClose.mockReset().mockResolvedValue(undefined);
    harness.disconnect.mockReset();
    harness.schedules.mockClear();
    harness.removeSchedules.mockClear();
  });

  it("releases Redis and BullMQ resources once with no follow-up schedule on idle shutdown", async () => {
    const worker = new KeeperWorker(config, new RecordingDb(), logger);
    worker.start();
    await vi.waitFor(() => {
      expect(worker.readiness().state).toBe("ready");
    });
    const scheduleCallsBeforeShutdown = harness.schedules.mock.calls.length;
    const removeCallsBeforeShutdown = harness.removeSchedules.mock.calls.length;

    await Promise.all([worker.stop(), worker.stop()]);
    await worker.stop();

    expect(harness.workerClose).toHaveBeenCalledTimes(1);
    expect(harness.queueClose).toHaveBeenCalledTimes(1);
    expect(harness.disconnect).toHaveBeenCalledTimes(1);
    expect(harness.schedules).toHaveBeenCalledTimes(scheduleCallsBeforeShutdown);
    expect(harness.removeSchedules).toHaveBeenCalledTimes(removeCallsBeforeShutdown);
  });

  it("waits for an in-flight start and closes the handle it opened", async () => {
    let releaseConnect!: () => void;
    harness.connect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseConnect = resolve;
        }),
    );
    const worker = new KeeperWorker(config, new RecordingDb(), logger);
    worker.start();
    await vi.waitFor(() => {
      expect(releaseConnect).toBeTypeOf("function");
    });
    const stopping = worker.stop();
    releaseConnect();
    await stopping;

    expect(harness.connect).toHaveBeenCalledTimes(1);
    expect(harness.workerClose).toHaveBeenCalledTimes(1);
    expect(harness.queueClose).toHaveBeenCalledTimes(1);
    expect(harness.disconnect).toHaveBeenCalledTimes(1);
  });

  it("releases partially opened resources when queue startup fails", async () => {
    harness.schedules.mockRejectedValueOnce(new Error("redis unavailable"));
    const worker = new KeeperWorker(config, new RecordingDb(), logger);
    worker.start();
    await vi.waitFor(() => {
      expect(harness.schedules).toHaveBeenCalled();
      expect(harness.workerClose).toHaveBeenCalledTimes(1);
    });

    await vi.waitFor(() => {
      expect(worker.readiness().state).toBe("degraded");
    });
    expect(harness.queueClose).toHaveBeenCalledTimes(1);
    expect(harness.disconnect).toHaveBeenCalledTimes(1);

    await worker.stop();
    expect(harness.workerClose).toHaveBeenCalledTimes(1);
    expect(harness.queueClose).toHaveBeenCalledTimes(1);
    expect(harness.disconnect).toHaveBeenCalledTimes(1);
  });
});
