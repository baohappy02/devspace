export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface TextBudget {
  label: string;
  truncated: boolean;
  originalBytes: number;
  returnedBytes: number;
  maxBytes: number;
}

export interface ResponseBudgetMeta {
  truncated: boolean;
  continuationRequired: boolean;
  budgets: TextBudget[];
  continuation: {
    instruction: string;
    stopCondition: string;
  };
}

export const DEVSPACE_MCP_TEXT_RESULT_MAX_BYTES = 24 * 1024;
export const DEVSPACE_MCP_STRUCTURED_RESULT_MAX_BYTES = 4 * 1024;
export const DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES = 8 * 1024;
export const DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES = 64 * 1024;

export function budgetText(value: string, maxBytes: number, label: string): {
  text: string;
  budget?: TextBudget;
} {
  const originalBytes = byteLength(value);
  if (originalBytes <= maxBytes) {
    return { text: value };
  }

  const notice = partialResultNotice(label, originalBytes, maxBytes);
  const noticeBytes = byteLength(notice);
  if (noticeBytes >= maxBytes) {
    const text = sliceUtf8(notice, maxBytes);
    return {
      text,
      budget: {
        label,
        truncated: true,
        originalBytes,
        returnedBytes: byteLength(text),
        maxBytes,
      },
    };
  }

  const availableBytes = maxBytes - noticeBytes;
  const prefix = sliceUtf8(value, availableBytes);
  const text = `${prefix}${notice}`;
  return {
    text,
    budget: {
      label,
      truncated: true,
      originalBytes,
      returnedBytes: byteLength(text),
      maxBytes,
    },
  };
}

export function budgetMcpContent(
  content: ToolContent[],
  maxBytes = DEVSPACE_MCP_TEXT_RESULT_MAX_BYTES,
  label = "content",
): {
  content: ToolContent[];
  responseBudget?: ResponseBudgetMeta;
} {
  const nextContent: ToolContent[] = [];
  const budgets: TextBudget[] = [];
  let remainingBytes = maxBytes;

  for (const item of content) {
    if (item.type === "image") {
      const imageBytes = byteLength(item.data);
      if (imageBytes <= DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES) {
        nextContent.push(item);
        continue;
      }

      const notice = partialResultNotice(
        `${label}.image`,
        imageBytes,
        DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES,
      );
      const budget: TextBudget = {
        label: `${label}.image`,
        truncated: true,
        originalBytes: imageBytes,
        returnedBytes: byteLength(notice),
        maxBytes: DEVSPACE_MCP_INLINE_IMAGE_MAX_BYTES,
      };
      nextContent.push({ type: "text", text: notice.trimStart() });
      budgets.push(budget);
      continue;
    }

    if (remainingBytes <= 0) {
      const budgeted = budgetText(item.text, 0, label);
      if (budgeted.budget) budgets.push(budgeted.budget);
      continue;
    }

    const budgeted = budgetText(item.text, remainingBytes, label);
    nextContent.push({ type: "text", text: budgeted.text });
    remainingBytes -= byteLength(budgeted.text);
    if (budgeted.budget) {
      budgets.push(budgeted.budget);
      remainingBytes = 0;
    }
  }

  return {
    content: nextContent,
    responseBudget: responseBudgetMeta(...budgets),
  };
}

export function responseBudgetMeta(...budgets: Array<TextBudget | undefined>): ResponseBudgetMeta | undefined {
  const truncatedBudgets = budgets.filter((budget): budget is TextBudget => Boolean(budget?.truncated));
  if (truncatedBudgets.length === 0) return undefined;

  return {
    truncated: true,
    continuationRequired: true,
    budgets: truncatedBudgets,
    continuation: {
      instruction:
        "This DevSpace tool response is partial. Continue with offset/limit, pagination, a narrower path, or a narrower query before relying on omitted content.",
      stopCondition:
        "Stop only after the relevant follow-up returns truncated=false or no responseBudget metadata.",
    },
  };
}

export function mergeResponseBudgets(
  ...metas: Array<ResponseBudgetMeta | undefined>
): ResponseBudgetMeta | undefined {
  return responseBudgetMeta(...metas.flatMap((meta) => meta?.budgets ?? []));
}

export function budgetCardPayload(
  payload: Record<string, unknown>,
  label: string,
): {
  payload: Record<string, unknown>;
  responseBudget?: ResponseBudgetMeta;
} {
  const nextPayload: Record<string, unknown> = {};
  const budgets: TextBudget[] = [];

  for (const [key, value] of Object.entries(payload)) {
    if (key === "content" && Array.isArray(value)) {
      const contentBudget = budgetMcpContent(
        value as ToolContent[],
        DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES,
        `${label}.content`,
      );
      nextPayload[key] = contentBudget.content;
      budgets.push(...(contentBudget.responseBudget?.budgets ?? []));
      continue;
    }

    if (typeof value === "string") {
      const budget = budgetText(value, DEVSPACE_MCP_CARD_PAYLOAD_MAX_BYTES, `${label}.${key}`);
      nextPayload[key] = budget.text;
      if (budget.budget) budgets.push(budget.budget);
      continue;
    }

    nextPayload[key] = value;
  }

  return {
    payload: nextPayload,
    responseBudget: responseBudgetMeta(...budgets),
  };
}

function partialResultNotice(label: string, originalBytes: number, maxBytes: number): string {
  return `\n\n[DevSpace partial result: ${label} truncated from ${originalBytes} bytes to ${maxBytes} bytes. Continue with offset/limit or a narrower query before relying on omitted content.]`;
}

function sliceUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let low = 0;
  let high = value.length;

  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(value.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  return value.slice(0, low);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
