import type {
  DeliveryPolicyMode,
  DeliveryRecordView,
  GitDeliveryStatus,
} from "../../shared/contracts/delivery.js";
import type {
  DeliveryCredentialRef,
  SupervisedDeliveryExecutionConfig,
  SupervisedDeliveryHostOptions,
} from "./deliveryAuth.js";

export type {
  DeliveryCredentialRef,
  SupervisedDeliveryExecutionConfig,
  SupervisedDeliveryHostOptions,
};

export interface DeliveryExecutionLease {
  readonly deliveryId: string;
  readonly ownerInstanceId: string;
  readonly ownerPid: number;
  readonly ownerHostname: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
}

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
  readonly retryToken: string | null;
  readonly ownerInstanceId: string | null;
  readonly ownerPid: number | null;
  readonly ownerHostname: string | null;
  readonly leaseToken: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: string | null;
  readonly heartbeatAt: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pushedAt: string | null;
}

export class GitDeliveryError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown> | undefined;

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
  readonly afterPushPreCheck?: (context: {
    readonly targetRef: string;
    readonly commitSha: string;
    readonly remoteTarget: string;
  }) => Promise<void> | void;
  readonly afterPushBeforePostCheck?: (context: {
    readonly timedOut: boolean;
    readonly targetRef: string;
    readonly commitSha: string;
    readonly remoteTarget: string;
  }) => Promise<void> | void;
  readonly afterPushSucceededBeforePersist?: (record: GitDeliveryRecord) => Promise<void> | void;
  readonly overrideCommitTreeSha?: (actualTreeSha: string) => string;
  readonly overrideCommitParentSha?: (actualParentSha: string) => string | readonly string[];
}

export interface GitDelivererPolicyOptions {
  /**
   * Default is "disabled" (preview-only; pushing is blocked).
   * V05-A tests use "local_bare_test_remote" with temporary bare repositories in os.tmpdir().
   */
  readonly mode?: DeliveryPolicyMode;
  /** Optional directory root restricting local bare test remotes (e.g., os.tmpdir() test dir). */
  readonly allowedBareRemoteRoot?: string;
  /** Host-only opt-in for an offline profile drill. Pins each task to one disposable bare repo. */
  readonly localProfileDrills?: ReadonlyMap<string, string>;
  /** Optional allowlist of exact remote fingerprints for authorized_remote mode. */
  readonly allowedRemoteFingerprints?: readonly string[];
  /** Safe credential reference (env var only; plaintext secrets strictly rejected). */
  readonly credential?: DeliveryCredentialRef;
  /** Optional environment map used to resolve credential env vars (defaults to process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Trusted host authorization scope for supervised_delivery (supports live revocation). */
  readonly hostAuthorization?: SupervisedDeliveryHostOptions;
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
  /** Stable instance identifier for cross-instance execution lease fencing. */
  readonly instanceId?: string;
  /** Lease duration in milliseconds for active delivery execution ownership (default: 30000). */
  readonly leaseTtlMs?: number;
  /** Heartbeat renewal interval in milliseconds (0 disables automatic heartbeat renewal, for fencing tests). */
  readonly leaseHeartbeatIntervalMs?: number;
  /** Optional deterministic fault-injection hooks for automated tests. */
  readonly testHooks?: GitDelivererTestHooks;
}

export function canRetrySameCommitRecord(record: GitDeliveryRecord): boolean {
  return (
    record.status === "needs_inspection" &&
    record.commitSha !== null &&
    record.bundleRelPath !== null &&
    record.remoteCheckAt !== null &&
    record.remoteHeadSha === null &&
    record.retryToken !== null &&
    record.retryToken.length > 0 &&
    record.failureCode === "delivery_remote_absent_verified" &&
    record.targetRef === `refs/heads/${record.targetBranch}`
  );
}

export function toDeliveryRecordView(record: GitDeliveryRecord): DeliveryRecordView {
  const retryable = canRetrySameCommitRecord(record);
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
    retryToken: retryable ? record.retryToken : null,
    failureCode: record.failureCode,
    failureMessage: record.failureMessage,
    canRetrySameCommit: retryable,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    pushedAt: record.pushedAt,
  };
}
