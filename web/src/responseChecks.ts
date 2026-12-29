export type Check = (value: unknown) => boolean;
export const text: Check = v => typeof v === "string";
export const flag: Check = v => typeof v === "boolean";
export const count: Check = v => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const disabled: Check = v => v === false;
export const nullable = (check: Check): Check => v => v === null || check(v);
export const array = (check: Check): Check => v => Array.isArray(v) && v.every(check);
export const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const shape = (fields: Record<string, Check>): Check => v =>
  record(v) && Object.entries(fields).every(([key, check]) => check(v[key]));
// Require a validator for each required field when a shared DTO changes.
export const fieldsOf = <T>(fields: { [K in keyof T]: Check }): Check => shape(fields);
export const digest: Check = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const nonempty: Check = v => typeof v === "string" && !!v.trim();
export const strings = array(text);
export const objects = array(record);
export const id: Check = v => typeof v === "string" && /^[\w.-]{1,120}$/.test(v);
export const positiveCount: Check = v => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
export const isoTimestamp: Check = v => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)) return false;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString() === v;
};
