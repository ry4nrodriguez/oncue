/**
 * The browser's `fetch` calls for `GET /api/repositories/:id/branches` (record
 * 07). Each answer is read by the parser in `@oncue/client`.
 */

import { type ListBranchesResult, parseListBranchesResponse } from "@oncue/client";

export async function listBranches(
  repositoryConnectionId: string,
  query: string,
): Promise<ListBranchesResult> {
  const search = query.trim().length === 0 ? "" : `?q=${encodeURIComponent(query.trim())}`;
  try {
    const response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryConnectionId)}/branches${search}`,
    );
    const body: unknown = await response.json().catch(() => null);
    return parseListBranchesResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}
