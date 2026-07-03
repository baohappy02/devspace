import assert from "node:assert/strict";
import {
  budgetCardPayload,
  budgetMcpContent,
  budgetText,
  DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES,
  DEVSPACE_MCP_STRUCTURED_RESULT_MAX_BYTES,
  DEVSPACE_MCP_TEXT_RESULT_MAX_BYTES,
} from "./response-budget.js";

testUtf8SafeTextBudget();
testMcpContentBudgetMetadata();
testCardPayloadBudget();

function testUtf8SafeTextBudget(): void {
  const source = "á".repeat(DEVSPACE_MCP_STRUCTURED_RESULT_MAX_BYTES);
  const budgeted = budgetText(source, 101, "utf8-test");

  assert.equal(budgeted.budget?.truncated, true);
  assert.ok(Buffer.byteLength(budgeted.text, "utf8") <= 101);
  assert.equal(budgeted.text.includes("\uFFFD"), false);
  assert.match(budgeted.text, /DevSpace partial result/);
}

function testMcpContentBudgetMetadata(): void {
  const content = [{ type: "text" as const, text: "x".repeat(DEVSPACE_MCP_TEXT_RESULT_MAX_BYTES + 100) }];
  const budgeted = budgetMcpContent(content, undefined, "tool.content");

  assert.equal(budgeted.responseBudget?.truncated, true);
  assert.equal(budgeted.responseBudget?.continuationRequired, true);
  assert.match(budgeted.responseBudget?.continuation.stopCondition ?? "", /truncated=false/);
  assert.ok(Buffer.byteLength(budgeted.content[0]?.type === "text" ? budgeted.content[0].text : "", "utf8") <= DEVSPACE_MCP_TEXT_RESULT_MAX_BYTES);
}

function testCardPayloadBudget(): void {
  const budgeted = budgetCardPayload(
    {
      patch: "p".repeat(DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES + 500),
      content: [{ type: "text", text: "c".repeat(DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES + 500) }],
      summary: { files: 1 },
    },
    "card.payload",
  );

  assert.equal(budgeted.responseBudget?.truncated, true);
  assert.ok(typeof budgeted.payload.patch === "string");
  assert.ok(Buffer.byteLength(budgeted.payload.patch, "utf8") <= DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES);
  assert.deepEqual(budgeted.payload.summary, { files: 1 });

  const content = budgeted.payload.content;
  assert.ok(Array.isArray(content));
  const first = content[0];
  assert.equal(first.type, "text");
  assert.ok(Buffer.byteLength(first.text, "utf8") <= DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES);
}
