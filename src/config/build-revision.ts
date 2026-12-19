/**
 * Public build provenance derived from release metadata.
 *
 * Only hexadecimal Git commit revisions are accepted, so hostnames, arbitrary environment
 * variable values and credentials cannot reach the public liveness response.
 */
export const UNKNOWN_BUILD_REVISION = "unknown";

const BUILD_REVISION_RE = /^[0-9a-f]{7,64}$/i;
const RELEASE_METADATA_VARIABLES = [
  "HYPERION_REVISION",
  "VERCEL_GIT_COMMIT_SHA",
  "GITHUB_SHA",
] as const;

export function sanitizeBuildRevision(value: unknown): string {
  return typeof value === "string" && BUILD_REVISION_RE.test(value.trim())
    ? value.trim().toLowerCase()
    : UNKNOWN_BUILD_REVISION;
}

export function resolveBuildRevision(env: Readonly<Record<string, string | undefined>>): string {
  for (const name of RELEASE_METADATA_VARIABLES) {
    const candidate = sanitizeBuildRevision(env[name]);
    if (candidate !== UNKNOWN_BUILD_REVISION) return candidate;
  }
  return UNKNOWN_BUILD_REVISION;
}
