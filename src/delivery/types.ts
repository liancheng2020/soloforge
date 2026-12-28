import type {
  DeliveryPolicyMode,
  DeliveryRecordView,
  GitDeliveryStatus,
} from "../../shared/contracts/delivery.js";

export interface GitDeliveryRecord {
  readonly deliveryId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly requirementVersion: number;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly candidateTreeSha: string;
  readonly evidenceFingerprint: string;
  readonly baselineSha: string;
  readonly remoteName: string;
  readonly remoteUrlDisplay: string;
  readonly remoteFingerprint: string;
  readonly targetBranch: string;
  readonly targetRef: string;
  readonly commitMessage: string;
  readonly commitMessageSha256: string;
  readonly snapshotDigest: string;
  readonly idempotencyKeyHash: string;
  readonly requestDigest: string;
  readonly approvalKey: string;
  readonly status: GitDeliveryStatus;
  readonly commitSha: string | null;
  readonly bundleRelPath: string | null;
  readonly remoteHeadSha: string | null;
  readonly remoteCheckAt: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pushedAt: string | null;
}

export class GitDeliveryError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "GitDeliveryError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface GitDelivererTestHooks {
  readonly afterIntentPersisted?: (record: GitDeliveryRecord) => Promise<void> | void;
  readonly afterCommitPersisted?: (record: GitDeliveryRecord) => Promise<void> | void;
  readonly beforePush?: (record: GitDeliveryRecord, tempRepoDir: string) => Promise<void> | void;
  readonly afterPushSucceededBeforePersist?: (record: GitDeliveryRecord) => Promise<void> | void;
  readonly overrideCommitTreeSha?: (actualTreeSha: string) => string;
}

export interface GitDelivererPolicyOptions {
  /**
   * Default is "disabled" (preview-only; pushing is blocked).
   * V05-A tests use "local_bare_test_remote" with temporary bare repositories in os.tmpdir().
   */
  readonly mode?: DeliveryPolicyMode;
  /** Optional directory root restricting local bare test remotes (e.g., os.tmpdir() test dir). */
  readonly allowedBareRemoteRoot?: string;
  /** Optional allowlist of exact remote fingerprints for authorized_remote mode. */
  readonly allowedRemoteFingerprints?: readonly string[];
  /** Default git remote name (default: "origin"). */
  readonly defaultRemoteName?: string;
  /** Git author name used for generated delivery commits. */
  readonly committerName?: string;
  /** Git author email used for generated delivery commits. */
  readonly committerEmail?: string;
  /** Timeout in milliseconds for read-only git checks (default: 15000). */
  readonly readTimeoutMs?: number;
  /** Timeout in milliseconds for git push operations (default: 30000). */
  readonly pushTimeoutMs?: number;
  /** Optional deterministic fault-injection hooks for automated tests. */
  readonly testHooks?: GitDelivererTestHooks;
}

export function canRetrySameCommitRecord(record: GitDeliveryRecord): boolean {
  return (
    record.status === "needs_inspection" &&
    record.commitSha !== null &&
    record.bundleRelPath !== null &&
    record.remoteCheckAt !== null &&
    record.remoteHeadSha === null
  );
}

export function toDeliveryRecordView(record: GitDeliveryRecord): DeliveryRecordView {
  return {
    deliveryId: record.deliveryId,
    taskId: record.taskId,
    projectId: record.projectId,
    requirementVersion: record.requirementVersion,
    candidateId: record.candidateId,
    candidateDigest: record.candidateDigest,
    candidateTreeSha: record.candidateTreeSha,
    baselineSha: record.baselineSha,
    remoteName: record.remoteName,
    remoteUrlDisplay: record.remoteUrlDisplay,
    remoteFingerprint: record.remoteFingerprint,
    targetBranch: record.targetBranch,
    targetRef: record.targetRef,
    commitMessage: record.commitMessage,
    commitMessageSha256: record.commitMessageSha256,
    commitSha: record.commitSha,
    bundleRelPath: record.bundleRelPath,
    status: record.status,
    remoteHeadSha: record.remoteHeadSha,
    remoteCheckAt: record.remoteCheckAt,
    failureCode: record.failureCode,
    failureMessage: record.failureMessage,
    canRetrySameCommit: canRetrySameCommitRecord(record),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    pushedAt: record.pushedAt,
  };
}
