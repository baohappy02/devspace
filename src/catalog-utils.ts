export const DEVSPACE_MCP_DEFAULT_TEXT_LINES = 220;
export const DEVSPACE_MCP_MAX_TEXT_LINES = 400;
export const DEVSPACE_MCP_DEFAULT_CATALOG_LIMIT = 60;
export const DEVSPACE_MCP_MAX_CATALOG_LIMIT = 120;

export interface CatalogPageInput {
  offset?: number;
  limit?: number;
}

export interface CatalogPageBase {
  offset: number;
  limit: number;
}

export interface CatalogPage<T> extends CatalogPageBase {
  total: number;
  returnedCount: number;
  truncated: boolean;
  nextOffset?: number;
  items: T[];
}

export interface ContinuationMeta {
  required: boolean;
  instruction: string;
  stopCondition: string;
  tool?: string;
  nextOffset?: number;
}

export interface LineSlice {
  text: string;
  totalLines: number;
  offset: number;
  returnedLines: number;
  truncated: boolean;
  nextOffset?: number;
}

export function normalizeCatalogPageInput(input: CatalogPageInput = {}): CatalogPageBase {
  const offset = Math.max(1, Math.floor(input.offset ?? 1));
  const limit = Math.max(
    1,
    Math.min(
      Math.floor(input.limit ?? DEVSPACE_MCP_DEFAULT_CATALOG_LIMIT),
      DEVSPACE_MCP_MAX_CATALOG_LIMIT,
    ),
  );
  return { offset, limit };
}

export function catalogPage<T>(items: T[], pageBase: CatalogPageBase): CatalogPage<T> {
  const start = pageBase.offset - 1;
  const pageItems = items.slice(start, start + pageBase.limit);
  const nextOffset = start + pageItems.length < items.length
    ? start + pageItems.length + 1
    : undefined;

  return {
    ...pageBase,
    total: items.length,
    returnedCount: pageItems.length,
    truncated: nextOffset !== undefined,
    nextOffset,
    items: pageItems,
  };
}

export function continuationMeta(
  tool: string,
  nextOffset: number | undefined,
): ContinuationMeta | undefined {
  if (nextOffset === undefined) return undefined;
  return {
    required: true,
    instruction:
      "This DevSpace result is partial. Call the same tool again with nextOffset/offset and the same query/limit until truncated=false and no nextOffset before relying on omitted content.",
    stopCondition:
      "Stop only when truncated=false, nextOffset is absent, and no more-results signal remains.",
    tool,
    nextOffset,
  };
}

export function catalogContinuationNotice(
  tool: string,
  page: { truncated: boolean; nextOffset?: number },
  label: string,
): string {
  if (!page.truncated || page.nextOffset === undefined) return "";
  return `\n[DevSpace partial ${label}: call ${tool} again with offset=${page.nextOffset} and repeat until truncated=false with no nextOffset.]`;
}

export function sliceTextLines(
  content: string,
  offset: number | undefined,
  limit: number | undefined,
): LineSlice {
  const lines = content.split("\n");
  const start = Math.max((offset ?? 1) - 1, 0);
  const effectiveLimit = Math.max(
    1,
    Math.min(limit ?? DEVSPACE_MCP_DEFAULT_TEXT_LINES, DEVSPACE_MCP_MAX_TEXT_LINES),
  );
  const end = Math.min(start + effectiveLimit, lines.length);
  const nextOffset = end < lines.length ? end + 1 : undefined;

  return {
    text: lines.slice(start, end).join("\n"),
    totalLines: lines.length,
    offset: start + 1,
    returnedLines: Math.max(end - start, 0),
    truncated: nextOffset !== undefined,
    nextOffset,
  };
}
