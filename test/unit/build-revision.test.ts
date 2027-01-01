import { describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config/config.js";
import {
  UNKNOWN_BUILD_REVISION,
  resolveBuildRevision,
  sanitizeBuildRevision,
} from "../../src/config/build-revision.js";
import type { Database } from "../../src/db/pool.js";
import { buildServer } from "../../src/http/server.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";

class MockDb {
  async ping(): Promise<void> {
    await Promise.resolve();
  }

  async query(): Promise<{ rows: unknown[]; rowCount: number }> {
    await Promise.resolve();
    return { rows: [], rowCount: 0 };
  }
}

describe("public build revision", () => {
  it("reports unknown for local builds without release metadata", () => {
    expect(resolveBuildRevision({})).toBe(UNKNOWN_BUILD_REVISION);
    expect(resolveBuildRevision({ HYPERION_REVISION: "", GITHUB_SHA: "not-a-sha" })).toBe(
      UNKNOWN_BUILD_REVISION,
    );
  });

  it("accepts only hexadecimal commit revisions from release metadata", () => {
    const sha = "ABCDEF1234567890ABCDEF1234567890ABCDEF12";
    expect(resolveBuildRevision({ HYPERION_REVISION: ` ${sha} ` })).toBe(sha.toLowerCase());
    expect(resolveBuildRevision({ VERCEL_GIT_COMMIT_SHA: sha })).toBe(sha.toLowerCase());
    expect(resolveBuildRevision({ GITHUB_SHA: sha })).toBe(sha.toLowerCase());
    expect(resolveBuildRevision({ HYPERION_REVISION: "main", VERCEL_GIT_COMMIT_SHA: sha })).toBe(
      sha.toLowerCase(),
    );
    for (const unsafe of [
      "https://user:secret@release-host.invalid/path",
      "release-host.invalid",
      "token=secret-value",
      "012345",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0",
      "zzzzzzz",
    ]) {
      expect(sanitizeBuildRevision(unsafe)).toBe(UNKNOWN_BUILD_REVISION);
    }
  });

  it("exposes buildRevision on the liveness response", async () => {
    const sha = "abcdef1234567890abcdef1234567890abcdef12";
    const config = loadConfig({
      env: completeEnv({ INDEXER_ENABLED: "false", VERCEL_GIT_COMMIT_SHA: sha }),
    });
    const app = buildServer({
      config,
      logger: capturingLogger().logger,
      db: new MockDb() as unknown as Database,
      readiness: [],
    });
    try {
      const response = await app.inject({ method: "GET", url: "/health" });
      expect(response.statusCode).toBe(200);
      expect(response.json().buildRevision).toBe(sha);
    } finally {
      await app.close();
    }
  });

  it("uses explicit unknown locally and never reflects unsafe environment values", async () => {
    const localConfig = loadConfig({
      env: completeEnv({ INDEXER_ENABLED: "false" }),
    });
    const localApp = buildServer({
      config: localConfig,
      logger: capturingLogger().logger,
      db: new MockDb() as unknown as Database,
      readiness: [],
    });
    try {
      const local = await localApp.inject({ method: "GET", url: "/health" });
      expect(local.statusCode).toBe(200);
      expect(local.json().buildRevision).toBe(UNKNOWN_BUILD_REVISION);
    } finally {
      await localApp.close();
    }

    const markers = ["private-host.invalid", "save-this-secret", "credential-token-value"];
    const config = loadConfig({
      env: completeEnv({
        INDEXER_ENABLED: "false",
        HYPERION_REVISION: `https://user:${markers[1]}@${markers[0]}/release`,
        VERCEL_GIT_COMMIT_SHA: markers[0],
        GITHUB_SHA: markers[2],
      }),
    });
    const app = buildServer({
      config,
      logger: capturingLogger().logger,
      db: new MockDb() as unknown as Database,
      readiness: [],
    });
    try {
      const response = await app.inject({ method: "GET", url: "/health" });
      expect(response.statusCode).toBe(200);
      expect(response.json().buildRevision).toBe(UNKNOWN_BUILD_REVISION);
      for (const marker of markers) expect(response.body).not.toContain(marker);
    } finally {
      await app.close();
    }
  });
});
