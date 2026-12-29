import { readFileSync } from "node:fs";
import { localBareFingerprint } from "./localBareRemote.js";

// receive-pack invokes this once in the pinned bare directory and again with
// the actual, locked ref updates. Git can dereference a dangling symbolic ref.
const stage = process.argv[2];
const expected = process.env["SF_EXPECTED"];
if (!expected || localBareFingerprint(".") !== process.env["SF_FINGERPRINT"] ||
    (stage !== "verify" && stage !== "prepared") ||
    (stage === "prepared" && readFileSync(0, "utf8") !== expected + "\n")) {
  console.error("远端仓库身份或实际写入引用与批准不符，已阻止交付。");
  process.exitCode = 1;
}
