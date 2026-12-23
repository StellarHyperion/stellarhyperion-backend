/**
 * A shareable, read-only operator summary for one retained keeper job.
 *
 * The summary is built from an allow-list: the public job kind, the queue state, a fixed terminal
 * category and a safe next action. The raw failure message, stack trace, payload, job options,
 * queue name and Redis connection never leave this module, so the output can be pasted into an
 * incident channel without exposing queue configuration or credentials.
 */
import type { KeeperJobName } from "./types.js";

export const KEEPER_JOB_SUMMARY_VERSION = 1;

/** The subset of a BullMQ job the summary may read. A BullMQ `Job` satisfies it structurally. */
export interface KeeperJobLike {
  readonly name: string;
  readonly attemptsMade: number;
  readonly failedReason?: string;
  readonly finishedOn?: number;
  getState(): Promise<string>;
}

/** The subset of a BullMQ `Queue` the summary may call: lookup only, never a write. */
export interface KeeperJobReader {
  getJob(jobId: string): Promise<KeeperJobLike | undefined>;
}

export type KeeperJobKind = KeeperJobName | "unsupported";

export type KeeperFailureCategory =
  | "maintenance_paused"
  | "spending_cap_reached"
  | "unresolved_submission"
  | "transaction_failed"
  | "network_unverified"
  | "signer_unavailable"
  | "invalid_payload"
  | "unsupported_job"
  | "unclassified";

export interface FailedKeeperJobSummary {
  readonly schemaVersion: typeof KEEPER_JOB_SUMMARY_VERSION;
  readonly status: "failed";
  readonly jobId: string;
  readonly kind: KeeperJobKind;
  readonly state: "failed";
  readonly category: KeeperFailureCategory;
  readonly nextAction: string;
  /** Whether `npm run keeper:requeue` may be used once the next action is done. */
  readonly requeueEligible: boolean;
  readonly attemptsMade: number;
  readonly failedAt: string | null;
}

export interface NotFailedKeeperJobSummary {
  readonly schemaVersion: typeof KEEPER_JOB_SUMMARY_VERSION;
  readonly status: "not_failed";
  readonly jobId: string;
  readonly kind: KeeperJobKind;
  readonly state: string;
  readonly message: string;
}

export interface KeeperJobNotFound {
  readonly schemaVersion: typeof KEEPER_JOB_SUMMARY_VERSION;
  readonly status: "not_found";
  readonly jobId: string;
  readonly message: string;
}

export type KeeperJobSummary =
  FailedKeeperJobSummary | NotFailedKeeperJobSummary | KeeperJobNotFound;

/**
 * Ordered rules mapping a failure message to a category. Only the category leaves this module;
 * the message itself is never copied into the summary.
 */
const CATEGORY_RULES: readonly (readonly [RegExp, KeeperFailureCategory])[] = [
  [/maintenance is paused/i, "maintenance_paused"],
  [/spending cap reached/i, "spending_cap_reached"],
  [/unknown keeper job name/i, "unsupported_job"],
  [
    /outcome (?:is|remains) (?:unknown|not terminal)|reconcil|unresolved|checkpoint/i,
    "unresolved_submission",
  ],
  [/failed on chain|rejected by rpc/i, "transaction_failed"],
  [/network mismatch|network could not be verified/i, "network_unverified"],
  [/signer/i, "signer_unavailable"],
  [/claim settlement|claim ids?\b|batch/i, "invalid_payload"],
];

const NEXT_ACTIONS: Readonly<Record<KeeperFailureCategory, string>> = {
  maintenance_paused:
    "Maintenance is paused by policy. Leave the job failed until the pause is lifted, then requeue it with npm run keeper:requeue after review.",
  spending_cap_reached:
    "The keeper spending window is exhausted. Wait for the window to reset or have the cap reviewed, then requeue it with npm run keeper:requeue.",
  unresolved_submission:
    "A saved transaction outcome is not terminal. Do not resubmit by hand; npm run keeper:requeue reconciles saved public hashes first and refuses while any remain unresolved.",
  transaction_failed:
    "The transaction failed on chain or was rejected by RPC. Review its saved public hash in keeper_checkpoint, then requeue it with npm run keeper:requeue.",
  network_unverified:
    "The keeper could not confirm its Stellar network. Check the replica's RPC and network settings and wait for /ready to report the keeper ready before requeueing.",
  signer_unavailable:
    "The active signer was not usable. Check its funding and lease ownership through /ready before requeueing.",
  invalid_payload:
    "The job payload was rejected before any submission. Do not requeue it; enqueue a corrected job instead.",
  unsupported_job:
    "This job kind is not handled by the keeper. Do not requeue it; remove it from the queue after review.",
  unclassified:
    "No known category matched. Check the keeper logs for this job ID before deciding whether to requeue.",
};

const NOT_REQUEUEABLE: ReadonlySet<KeeperFailureCategory> = new Set([
  "invalid_payload",
  "unsupported_job",
]);

function publicKind(name: string): KeeperJobKind {
  return name === "ttl-bump" || name === "claim-settlement" ? name : "unsupported";
}

export function classifyKeeperFailure(
  kind: KeeperJobKind,
  failedReason: string | undefined,
): KeeperFailureCategory {
  if (kind === "unsupported") return "unsupported_job";
  const reason = failedReason ?? "";
  for (const [pattern, category] of CATEGORY_RULES) if (pattern.test(reason)) return category;
  return "unclassified";
}

export function validateKeeperJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed))
    throw new Error("Keeper queue job ID must contain 1 to 200 printable characters.");
  return trimmed;
}

/** Look up one job and describe it without changing the queue. */
export async function summarizeKeeperJob(
  reader: KeeperJobReader,
  jobId: string,
): Promise<KeeperJobSummary> {
  const id = validateKeeperJobId(jobId);
  const job = await reader.getJob(id);
  if (job === undefined)
    return {
      schemaVersion: KEEPER_JOB_SUMMARY_VERSION,
      status: "not_found",
      jobId: id,
      message:
        "No retained keeper job has this ID. Failed jobs are kept for 30 days (at most 5,000); check the ID or the keeper logs.",
    };

  const kind = publicKind(job.name);
  const state = await job.getState();
  if (state !== "failed")
    return {
      schemaVersion: KEEPER_JOB_SUMMARY_VERSION,
      status: "not_failed",
      jobId: id,
      kind,
      state,
      message: "This keeper job is not in the failed state, so there is no failure to summarize.",
    };

  const category = classifyKeeperFailure(kind, job.failedReason);
  return {
    schemaVersion: KEEPER_JOB_SUMMARY_VERSION,
    status: "failed",
    jobId: id,
    kind,
    state: "failed",
    category,
    nextAction: NEXT_ACTIONS[category],
    requeueEligible: !NOT_REQUEUEABLE.has(category),
    attemptsMade: job.attemptsMade,
    failedAt:
      typeof job.finishedOn === "number" && Number.isFinite(job.finishedOn)
        ? new Date(job.finishedOn).toISOString()
        : null,
  };
}

/** Parse `--job-id <id>`; returns null for `--help`. */
export function parseKeeperSummaryArguments(argv: readonly string[]): { jobId: string } | null {
  if (argv.length === 1 && argv[0] === "--help") return null;
  if (argv.length !== 2 || argv[0] !== "--job-id")
    throw new Error("Expected exactly --job-id <id>; use --help for usage.");
  const value = argv[1] ?? "";
  if (value.startsWith("--")) throw new Error("--job-id requires a value.");
  return { jobId: validateKeeperJobId(value) };
}
