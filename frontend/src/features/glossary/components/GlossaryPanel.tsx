import AddOutlinedIcon from "@mui/icons-material/AddOutlined";
import DeleteOutlineOutlinedIcon from "@mui/icons-material/DeleteOutlineOutlined";
import EditOutlinedIcon from "@mui/icons-material/EditOutlined";
import {
  Alert,
  Button,
  CircularProgress,
  IconButton,
  ListItem,
  ListItemText,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import { useInfiniteQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import type { Schemas } from "@/shared/api/types";
import { canManage } from "@/shared/lib/roles";
import { ConfirmDialog } from "@/shared/ui/ConfirmDialog";
import { EmptyState } from "@/shared/ui/EmptyState";
import { ListPanel } from "@/shared/ui/ListPanel";
import { useNotify } from "@/shared/ui/NotifyProvider";
import { SectionHeader } from "@/shared/ui/SectionHeader";
import { type GlossaryTerm, glossaryQueries, useRemoveTerm } from "../api/glossary";
import { TermDialog } from "./TermDialog";

function RemoveTerm({
  workspaceId,
  term,
  onClose,
}: {
  workspaceId: string;
  term: GlossaryTerm;
  onClose: () => void;
}) {
  const notify = useNotify();
  const remove = useRemoveTerm(workspaceId);
  return (
    <ConfirmDialog
      open
      title={`Remove ${term.preferred_form}?`}
      confirmLabel="Remove"
      destructive
      pending={remove.isPending}
      onConfirm={() =>
        remove.mutate(term.id, {
          onSuccess: () => {
            notify("Term removed.");
            onClose();
          },
        })
      }
      onCancel={onClose}
    >
      Later transcriptions will no longer use it. Existing transcripts stay as they are.
      {remove.error && (
        <Typography component="span" color="error" role="alert" sx={{ display: "block", mt: 1 }}>
          {remove.error.message}
        </Typography>
      )}
    </ConfirmDialog>
  );
}

interface TermRowProps {
  term: GlossaryTerm;
  editable: boolean;
  sourceLink: (meetingId: string) => ReactNode;
  onEdit: () => void;
  onRemove: () => void;
}

function TermRow({ term, editable, sourceLink, onEdit, onRemove }: TermRowProps) {
  const heardAs = term.term === term.preferred_form ? null : `Heard as ${term.term}`;
  const details = [heardAs, term.description].filter(Boolean).join(" · ");
  return (
    <ListItem sx={{ gap: 2, py: 1.5 }}>
      <ListItemText
        primary={term.preferred_form}
        secondary={
          <>
            {details}
            {term.source_meeting_id && (
              <>
                {details && " · "}
                {sourceLink(term.source_meeting_id)}
              </>
            )}
          </>
        }
        slotProps={{ primary: { variant: "subtitle1" } }}
        sx={{ overflowWrap: "anywhere" }}
      />
      {editable && (
        <Stack direction="row" sx={{ ml: "auto" }}>
          <Tooltip title="Edit" arrow>
            <IconButton aria-label={`Edit ${term.preferred_form}`} onClick={onEdit}>
              <EditOutlinedIcon />
            </IconButton>
          </Tooltip>
          <Tooltip title="Remove" arrow>
            <IconButton aria-label={`Remove ${term.preferred_form}`} onClick={onRemove}>
              <DeleteOutlineOutlinedIcon />
            </IconButton>
          </Tooltip>
        </Stack>
      )}
    </ListItem>
  );
}

type Open = { dialog: "add" } | { dialog: "edit" | "remove"; term: GlossaryTerm };

interface GlossaryPanelProps {
  workspaceId: string;
  myRole: Schemas["Role"];
  currentUserId: string;
  sourceLink: (meetingId: string) => ReactNode;
}

export function GlossaryPanel({
  workspaceId,
  myRole,
  currentUserId,
  sourceLink,
}: GlossaryPanelProps) {
  const terms = useInfiniteQuery(glossaryQueries.list(workspaceId));
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const editable = (term: GlossaryTerm) =>
    canManage(myRole) || term.created_by_user_id === currentUserId;

  return (
    <Stack sx={{ gap: 1.5 }}>
      <SectionHeader
        title="Glossary"
        description="Names and terms your meetings use. Changes apply to later transcriptions only."
        actions={
          <Button
            variant="contained"
            startIcon={<AddOutlinedIcon />}
            onClick={() => setOpen({ dialog: "add" })}
          >
            Add term
          </Button>
        }
      />
      {terms.error && <Alert severity="error">{terms.error.message}</Alert>}
      {terms.isPending ? (
        <CircularProgress size={24} aria-label="Loading the glossary" />
      ) : terms.isLoadingError ? null : terms.data.length === 0 ? (
        <EmptyState
          title="No terms yet"
          hint="Add the names and terms your team uses, so later transcriptions spell them right."
        />
      ) : (
        <ListPanel label="Glossary terms">
          {terms.data.map((term) => (
            <TermRow
              key={term.id}
              term={term}
              editable={editable(term)}
              sourceLink={sourceLink}
              onEdit={() => setOpen({ dialog: "edit", term })}
              onRemove={() => setOpen({ dialog: "remove", term })}
            />
          ))}
        </ListPanel>
      )}
      {terms.hasNextPage && (
        <Button disabled={terms.isFetchingNextPage} onClick={() => void terms.fetchNextPage()}>
          {terms.isFetchingNextPage ? "Loading..." : "Load more terms"}
        </Button>
      )}
      {open?.dialog === "add" && <TermDialog workspaceId={workspaceId} onClose={close} />}
      {open?.dialog === "edit" && (
        <TermDialog workspaceId={workspaceId} term={open.term} onClose={close} />
      )}
      {open?.dialog === "remove" && (
        <RemoveTerm workspaceId={workspaceId} term={open.term} onClose={close} />
      )}
    </Stack>
  );
}
