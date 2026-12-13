import { createTwoFilesPatch } from "diff";
import type { DiffRecord, Workspace } from "@gemini-mcp/shared";

const MAX_SNAPSHOT_BYTES = 256 * 1024;

export async function buildDiffPayload(params: {
  filePath: string;
  oldContent: string;
  newContent: string;
  operation: DiffRecord["operation"];
  workspace: Workspace | null;
  summary: string;
}): Promise<NonNullable<import("@gemini-mcp/shared").ToolResponsePayload["diff"]>> {
  const inputs = [
    `a/${params.filePath}`, `b/${params.filePath}`,
    params.oldContent, params.newContent, "", ""
  ] as const;
  // diff v7 supports timeout at runtime; its DefinitelyTyped options omit it.
  const boundedSync = { context: 3, timeout: 25 };
  const boundedAsync = { context: 3, timeout: 1_000 };
  const patch = params.oldContent.length + params.newContent.length <= 64 * 1024
    ? createTwoFilesPatch(...inputs, boundedSync)
    : await new Promise<string | undefined>((resolve) => {
        createTwoFilesPatch(...inputs, { ...boundedAsync, callback: resolve });
      });
  if (patch === undefined) {
    throw new Error("Diff calculation exceeded its time limit; no file written. Retry with a smaller change.");
  }

  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }

  const existedBefore = params.operation !== "create";
  const beforeContent =
    existedBefore && Buffer.byteLength(params.oldContent, "utf8") <= MAX_SNAPSHOT_BYTES
      ? params.oldContent
      : undefined;

  return {
    workspaceId: params.workspace?.id ?? null,
    workspaceName: params.workspace?.name ?? null,
    filePath: params.filePath,
    operation: params.operation,
    diffText: patch,
    additions,
    deletions,
    summary: params.summary,
    existedBefore,
    ...(beforeContent !== undefined ? { beforeContent } : {})
  };
}
