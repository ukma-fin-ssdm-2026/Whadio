import { Box, Chip, Stack, Tab, Tabs } from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import { Fragment, type ReactNode, useEffect, useId, useState } from "react";
import type { NoteRead, TranscriptRead } from "@/shared/api/types";
import { formatDate } from "@/shared/lib/format";
import { ErrorBanner } from "@/shared/ui/ErrorBanner";
import { PageHeader } from "@/shared/ui/PageHeader";
import {
  meetingQueries,
  TRANSCRIPT_PENDING,
  useForgetRecordingLink,
  useRefreshNotesWhenSettled,
} from "../api/meetings";
import { isInProgress, type Meeting, type MeetingTab } from "../model";
import type { Correction } from "./corrections";
import { NotesPanel } from "./NotesPanel";
import { RecordingPlayer, type RecordingSeekRequest } from "./RecordingPlayer";
import type { PresetFieldProps } from "./RegenerateNotesDialog";
import { TranscriptPanel } from "./TranscriptPanel";

interface MeetingContent {
  transcript: TranscriptRead | null;
  notes: NoteRead | null;
}

interface MeetingDetailProps {
  meeting: Meeting;
  revisionId: string | null;
  tab: MeetingTab;
  transcriptQuery: string;
  onTab: (tab: MeetingTab) => void;
  onTranscriptQuery: (query: string) => void;
  onRevision: (revisionId: string | null) => void;
  onUnsavedChange: (unsaved: boolean) => void;
  renderExport: (content: MeetingContent) => ReactNode;
  renderPresetField: (field: PresetFieldProps) => ReactNode;
  actions?: ReactNode;
  namePrompt?: ReactNode;
  glossaryPrompt?: ReactNode;
  onTranscriptCorrected?: (found: Correction[]) => void;
}

export function MeetingDetail({
  meeting,
  revisionId,
  tab,
  transcriptQuery,
  onTab,
  onTranscriptQuery,
  onRevision,
  onUnsavedChange,
  renderExport,
  renderPresetField,
  actions,
  namePrompt,
  glossaryPrompt,
  onTranscriptCorrected,
}: MeetingDetailProps) {
  const id = useId();
  const [seekRequest, setSeekRequest] = useState<RecordingSeekRequest | null>(null);
  const notesResult = useQuery(meetingQueries.notes(meeting));
  const transcriptResult = useQuery(meetingQueries.transcript(meeting, revisionId));
  const { data: transcriptAnswer, refetch: refetchTranscript } = transcriptResult;
  const notes = notesResult.data?.current ?? null;
  const transcriptPending = transcriptAnswer === TRANSCRIPT_PENDING;
  const transcript = transcriptPending ? null : (transcriptAnswer ?? null);
  const meetingEnded = !isInProgress(meeting.state);

  const seekFromTranscript = (seconds: number) => {
    setSeekRequest({ meetingId: meeting.id, seconds });
    onTab("recording");
  };

  // `enabled` stays on past `processing`, so nothing else would ask again until `staleTime`.
  useEffect(() => {
    if (transcriptPending && meetingEnded) refetchTranscript();
  }, [transcriptPending, meetingEnded, refetchTranscript]);

  useForgetRecordingLink(meeting);
  useRefreshNotesWhenSettled(meeting);

  const contentError = notesResult.error ?? transcriptResult.error;

  const tabProps = (value: MeetingTab) => ({
    value,
    id: `${id}-${value}-tab`,
    "aria-controls": `${id}-panel`,
  });

  return (
    <Stack sx={{ gap: 2 }}>
      {contentError && <ErrorBanner>{contentError.message}</ErrorBanner>}
      <PageHeader
        title={meeting.title}
        description={`${formatDate(meeting.date)} · ${meeting.source}`}
        actions={
          <>
            {meeting.isEdited && <Chip label="Edited" size="small" variant="outlined" />}
            {meeting.hasUnnamedSpeakers && (
              <Chip label="Unnamed speakers" size="small" variant="outlined" />
            )}
            <Fragment key={`${meeting.id}-${tab}-${transcript?.revision.id}`}>
              {renderExport({ transcript, notes })}
            </Fragment>
            {actions}
          </>
        }
      />
      {namePrompt}
      {glossaryPrompt}
      <Tabs
        value={tab}
        onChange={(_, value) => onTab(value)}
        sx={{
          position: "sticky",
          top: "0.75rem",
          zIndex: 5,
          width: "fit-content",
          m: "0 auto 0.25rem",
          border: 1,
          borderColor: "divider",
          borderRadius: "0.55rem",
          bgcolor: "rgb(var(--mui-palette-background-paperChannel) / 92%)",
          boxShadow:
            "0 8px 24px color-mix(in srgb, var(--mui-palette-common-black) 8%, transparent)",
          backdropFilter: "blur(10px)",
        }}
      >
        <Tab label="Notes" {...tabProps("notes")} />
        <Tab label="Transcript" {...tabProps("transcript")} />
        <Tab label="Recording" {...tabProps("recording")} />
      </Tabs>

      <Box role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}-tab`}>
        {tab === "notes" ? (
          <NotesPanel
            key={meeting.id}
            meeting={meeting}
            notes={notes}
            hasEarlierNotes={notesResult.data?.hasEarlier ?? false}
            loading={notesResult.isLoading}
            failed={notesResult.isError}
            canRegenerate={meetingEnded && transcript !== null}
            renderPresetField={renderPresetField}
          />
        ) : (
          <Box
            sx={{
              display: "grid",
              gap: 2,
              alignItems: "start",
              gridTemplateColumns: {
                md: tab === "recording" ? "minmax(0, 3fr) minmax(0, 2fr)" : "minmax(0, 1fr)",
              },
            }}
          >
            {tab === "recording" && (
              <RecordingPlayer
                key={meeting.id}
                meeting={meeting}
                seekRequest={seekRequest?.meetingId === meeting.id ? seekRequest : null}
                onSeekApplied={(request) =>
                  setSeekRequest((current) => (current === request ? null : current))
                }
              />
            )}
            <TranscriptPanel
              meeting={meeting}
              transcript={transcript}
              missing={transcriptAnswer === null}
              loading={transcriptResult.isLoading}
              failed={transcriptResult.isError}
              query={transcriptQuery}
              onQuery={onTranscriptQuery}
              onRevision={onRevision}
              onShowCurrent={() => {
                if (revisionId) onRevision(null);
              }}
              onUnsavedChange={onUnsavedChange}
              onCorrected={onTranscriptCorrected}
              onSeek={seekFromTranscript}
            />
          </Box>
        )}
      </Box>
    </Stack>
  );
}
