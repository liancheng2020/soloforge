export const V02C_LIMIT_DEFAULTS = {
  maxStageMs: 15 * 60 * 1000,
  maxTaskMs: 45 * 60 * 1000,
  maxReworkRounds: 2,
  maxRoleStarts: 12,
  maxSafeRetries: 2,
  decisionTtlMs: 24 * 60 * 60 * 1000,
} as const;

export interface V02CLimits {
  readonly maxStageMs: number;
  readonly maxTaskMs: number;
  readonly maxReworkRounds: number;
  readonly maxRoleStarts: number;
  readonly maxSafeRetries: number;
  readonly decisionTtlMs: number;
}
