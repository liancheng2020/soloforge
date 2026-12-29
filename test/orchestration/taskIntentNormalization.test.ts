import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeTaskOptionalText, normalizeTaskRequiredText } from "../../shared/taskIntent.js";

describe("shared V03-B1 task intent normalization", () => {
  it("normalizes outer whitespace and CRLF/CR line endings for title and requirement", () => {
    assert.equal(normalizeTaskRequiredText("  \r\n第一行\r\n第二行\r  "), "第一行\n第二行");
    assert.equal(normalizeTaskRequiredText("  单行标题  "), "单行标题");
    assert.equal(normalizeTaskRequiredText("a\rb\r\nc\n"), "a\nb\nc");
  });

  it("maps null, omitted and whitespace-only constraints to the same canonical null value", () => {
    assert.equal(normalizeTaskOptionalText(null), null);
    assert.equal(normalizeTaskOptionalText(undefined), null);
    assert.equal(normalizeTaskOptionalText(" \r\n\t "), null);
    assert.equal(normalizeTaskOptionalText("  约束一\r\n约束二  "), "约束一\n约束二");
  });
});
