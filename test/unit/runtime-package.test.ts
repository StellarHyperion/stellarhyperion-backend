import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("runtime package contents", () => {
  it("packs migrations and public contracts while excluding source and diagnostics outputs", () => {
    const destination = mkdtempSync(join(tmpdir(), "hyperion-package-"));
    const output = execFileSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", destination],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8" },
    );
    const [pack] = JSON.parse(output) as [{ filename: string }];
    const archive = join(destination, pack.filename);
    const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);

    expect(entries).toContain("package/migrations-manifest.json");
    expect(entries).toContain("package/deployments/testnet.json");
    expect(entries).toContain("package/bin/migrate.mjs");
    expect(entries.some((entry) => entry.startsWith("package/dist/"))).toBe(true);
    expect(entries.some((entry) => entry.endsWith(".sql"))).toBe(true);
    expect(entries.some((entry) => entry.startsWith("package/migrations/"))).toBe(true);
    expect(entries.some((entry) => entry.startsWith("package/deployments/"))).toBe(true);
    expect(entries.some((entry) => entry.startsWith("package/src/"))).toBe(false);
    expect(entries.some((entry) => entry.startsWith("package/test/"))).toBe(false);
    expect(entries.some((entry) => entry.startsWith("package/coverage/"))).toBe(false);
    expect(entries.some((entry) => entry === "package/diagnostics.json")).toBe(false);
    expect(entries.some((entry) => entry.startsWith("package/diagnostics/"))).toBe(false);
  });
});
