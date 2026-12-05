import { infiniteQueryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/shared/api/client";
import type { Schemas } from "@/shared/api/types";
import { expectNoContent, unwrap } from "@/shared/api/unwrap";

export type GlossaryTerm = Schemas["TermRead"];
export type TermFields = Pick<Schemas["TermInput"], "term" | "preferred_form" | "description">;

const glossaryKey = (workspaceId: string) => ["workspaces", workspaceId, "glossary"] as const;

export const glossaryQueries = {
  list: (workspaceId: string) =>
    infiniteQueryOptions({
      queryKey: glossaryKey(workspaceId),
      queryFn: ({ pageParam, signal }) =>
        unwrap(
          apiClient.GET("/api/v1/workspaces/{workspace_id}/glossary-terms", {
            params: {
              path: { workspace_id: workspaceId },
              query: { limit: 100, cursor: pageParam || null },
            },
            signal,
          }),
        ),
      initialPageParam: "",
      getNextPageParam: ({ pagination }) => pagination.next_cursor,
      select: ({ pages }) => pages.flatMap((page) => page.items),
    }),
};

function useRefreshGlossary(workspaceId: string) {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: glossaryKey(workspaceId) });
}

export function useAddTerm(workspaceId: string) {
  const refresh = useRefreshGlossary(workspaceId);
  return useMutation({
    mutationFn: (term: Schemas["TermInput"]) =>
      unwrap(
        apiClient.POST("/api/v1/workspaces/{workspace_id}/glossary-terms", {
          params: { path: { workspace_id: workspaceId } },
          body: term,
        }),
      ),
    onSuccess: refresh,
  });
}

export function useUpdateTerm(workspaceId: string) {
  const refresh = useRefreshGlossary(workspaceId);
  return useMutation({
    mutationFn: ({ termId, changes }: { termId: string; changes: TermFields }) =>
      unwrap(
        apiClient.PATCH("/api/v1/workspaces/{workspace_id}/glossary-terms/{term_id}", {
          params: { path: { workspace_id: workspaceId, term_id: termId } },
          body: changes,
        }),
      ),
    onSuccess: refresh,
  });
}

export function useRemoveTerm(workspaceId: string) {
  const refresh = useRefreshGlossary(workspaceId);
  return useMutation({
    mutationFn: (termId: string) =>
      expectNoContent(
        apiClient.DELETE("/api/v1/workspaces/{workspace_id}/glossary-terms/{term_id}", {
          params: { path: { workspace_id: workspaceId, term_id: termId } },
        }),
      ),
    onSuccess: refresh,
  });
}
