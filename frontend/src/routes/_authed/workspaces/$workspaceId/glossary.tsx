import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceGlossaryPage } from "@/app/pages/WorkspaceGlossaryPage";

export const Route = createFileRoute("/_authed/workspaces/$workspaceId/glossary")({
  component: WorkspaceGlossaryRoute,
});

function WorkspaceGlossaryRoute() {
  const { workspaceId } = Route.useParams();
  return <WorkspaceGlossaryPage workspaceId={workspaceId} />;
}
