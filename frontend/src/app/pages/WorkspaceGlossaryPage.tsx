import { Alert, CircularProgress, Paper } from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import { sessionQueries } from "@/features/accounts/api/session";
import { GlossaryPanel } from "@/features/glossary/components/GlossaryPanel";
import { workspaceQueries } from "@/features/workspaces/api/workspaces";
import { TextLink } from "../navigation/links";

export function WorkspaceGlossaryPage({ workspaceId }: { workspaceId: string }) {
  const { data: workspace, error } = useQuery(workspaceQueries.detail(workspaceId));
  const { data: user } = useQuery(sessionQueries.me());
  if (!workspace || !user) {
    return error ? (
      <Alert severity="error">{error.message}</Alert>
    ) : (
      <CircularProgress aria-label="Loading the glossary" />
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: { xs: 2, md: 3 } }}>
      <GlossaryPanel
        workspaceId={workspaceId}
        myRole={workspace.my_role}
        currentUserId={user.id}
        sourceLink={(meetingId) => (
          <TextLink to="/meetings/$meetingId" params={{ meetingId }}>
            Source meeting
          </TextLink>
        )}
      />
    </Paper>
  );
}
