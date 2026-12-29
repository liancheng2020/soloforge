import type { TaskExecutionMode } from "./task.js";

export type DeliveryPolicyMode = "disabled" | "local_bare_test_remote" | "authorized_remote";

export type DeliveryCredentialMode = "none" | "https_token_env" | "ssh_key_env";

export interface DeliveryCredentialStatusView {
  mode: DeliveryCredentialMode;
  configured: boolean;
  envVarName: string | null;
  diagnostic: string | null;
}

export interface DeliveryHostAuthorizationView {
  authorized: boolean;
  revoked: boolean;
  authorizedBy: string | null;
  reason: string | null;
}

export type GitDeliveryStatus =
  | "intent"
  | "committed"
  | "pushing"
  | "pushed"
  | "failed"
  | "needs_inspection";

export type DeliveryRemoteKind = "none" | "local_bare" | "local_non_bare" | "network" | "unknown";

export type DeliveryRemoteBranchState = "absent" | "exists" | "unknown" | "not_checked";

export interface DeliveryBlocker {
  code: string;
  message: string;
}

export interface DeliveryRecordView {
  deliveryId: string;
  taskId: string;
  projectId: string;
  requirementVersion: number;
  candidateId: string;
  candidateDigest: string;
  candidateTreeSha: string;
  baselineSha: string;
  remoteName: string;
  remoteUrlDisplay: string;
  remoteFingerprint: string;
  targetBranch: string;
  targetRef: string;
  commitMessage: string;
  commitMessageSha256: string;
  commitSha: string | null;
  bundleRelPath: string | null;
  status: GitDeliveryStatus;
  remoteHeadSha: string | null;
  remoteCheckAt: string | null;
  retryToken: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  canRetrySameCommit: boolean;
  createdAt: string;
  updatedAt: string;
  pushedAt: string | null;
}

export interface DeliveryPreviewView {
  schemaVersion: "v05a.delivery-preview.1";
  taskId: string;
  taskStatus: string;
  executionMode: TaskExecutionMode;
  policyMode: DeliveryPolicyMode;
  realDeliveryAuthorized: boolean;
  localProfileDrill?: true;
  hostAuthorization?: DeliveryHostAuthorizationView;
  credentialStatus?: DeliveryCredentialStatusView;
  canDeliver: boolean;
  sideEffectsPerformed: false;
  blockers: DeliveryBlocker[];
  repository: {
    projectId: string | null;
    projectName: string | null;
    rootPath: string | null;
    remoteName: string;
    remoteUrlDisplay: string | null;
    remoteFingerprint: string | null;
    remoteKind: DeliveryRemoteKind;
    remoteAllowedByPolicy: boolean;
    remoteDiagnostic: string | null;
    currentBranch: string | null;
    currentHeadSha: string | null;
    baselineRef: string;
    baselineSha: string | null;
    baselineResolved: boolean;
    workingTreeDirty: boolean | null;
    userRepoUntouchedNote: string;
  };
  candidate: {
    requirementVersion: number;
    requirementDigest: string | null;
    candidateId: string | null;
    candidateRound: number | null;
    candidateDigest: string | null;
    candidateTreeSha: string | null;
    candidateTreeVerified: boolean;
    candidateTreeError: string | null;
    authorizationPassed: boolean;
    authorizationFailureCode: string | null;
    authorizationReason: string;
    evidenceFingerprint: string | null;
    matchedEvidenceIds: string[];
    verificationPlanVersion: string | null;
  };
  diffSummary: {
    changedFiles: string[];
    additions: number;
    deletions: number;
  };
  verificationSummary: {
    status: string;
    passed: boolean | null;
    totalCases: number;
    passedCases: number;
    failedCases: number;
    hardChecksStatus: string;
    hardChecksPassed: number;
    hardChecksTotal: number;
  };
  reviewSummary: {
    status: string;
    verdict: string | null;
    independencePolicy: string;
    independencePassed: boolean | null;
  };
  remainingRisks: string[];
  unverifiedItems: string[];
  target: {
    defaultBranch: string;
    targetBranch: string;
    targetRef: string;
    branchValid: boolean;
    branchValidationError: string | null;
    remoteBranchState: DeliveryRemoteBranchState;
    remoteBranchSha: string | null;
    remoteBranchDiagnostic: string | null;
  };
  commit: {
    suggestedMessage: string;
    commitMessage: string;
    commitMessageSha256: string;
    messageValid: boolean;
    messageValidationError: string | null;
  };
  snapshotDigest: string;
  activeDelivery: DeliveryRecordView | null;
  latestDelivery: DeliveryRecordView | null;
  history: DeliveryRecordView[];
}

export interface DeliveryPreviewRequest {
  remoteName?: string;
  targetBranch?: string;
  commitMessage?: string;
}

export interface DeliveryExecuteRequest {
  humanConfirmed: true;
  expectedSnapshotDigest: string;
  expectedRequirementVersion: number;
  expectedCandidateId: string;
  expectedCandidateDigest: string;
  expectedCandidateTreeSha: string;
  expectedEvidenceFingerprint: string;
  expectedBaselineSha: string;
  expectedRemoteName: string;
  expectedRemoteFingerprint: string;
  targetBranch: string;
  commitMessage: string;
}

export interface DeliveryExecuteResponse {
  idempotentReplay: boolean;
  delivery: DeliveryRecordView;
  preview: DeliveryPreviewView;
}

export type DeliveryReconcileOutcome =
  | "no_delivery"
  | "already_pushed"
  | "reconciled_pushed"
  | "bundle_invalid"
  | "remote_absent_retryable"
  | "remote_conflict"
  | "remote_unreachable";

export interface DeliveryReconcileResponse {
  outcome: DeliveryReconcileOutcome;
  reason: string;
  delivery: DeliveryRecordView | null;
  preview: DeliveryPreviewView;
}

export interface DeliveryRetryPushRequest {
  humanConfirmed: true;
  deliveryId: string;
  expectedCommitSha: string;
  expectedRemoteFingerprint: string;
  expectedTargetBranch: string;
  expectedRetryToken: string;
}
