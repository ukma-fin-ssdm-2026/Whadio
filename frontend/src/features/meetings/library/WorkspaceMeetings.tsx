import CloseRoundedIcon from "@mui/icons-material/CloseRounded";
import {
  Box,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  TextField,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { Schemas } from "@/shared/api/types";
import { countOf } from "@/shared/lib/plural";
import { folderQueries } from "../api/folders";
import { meetingQueries } from "../api/meetings";
import { recordedRange } from "../dateRange";
import { WorkspaceFolders } from "../folders/WorkspaceFolders";
import type { StateFilter } from "../model";
import { MeetingLibrary } from "./MeetingLibrary";
import { useNameDraft } from "./useNameDraft";

interface WorkspaceMeetingsProps {
  workspaceId: string;
  workspaceRole: Schemas["Role"];
  selectedMeetingId: string;
  onMeeting: (id: string) => void;
  folderId: string | null;
  onFolder: (folderId: string | null) => void;
  name: string;
  stateFilter: StateFilter;
  from: string;
  to: string;
  onName: (name: string) => void;
  onStateFilter: (filter: StateFilter) => void;
  onFrom: (day: string) => void;
  onTo: (day: string) => void;
  onClear: () => void;
}

export function WorkspaceMeetings({
  workspaceId,
  workspaceRole,
  selectedMeetingId,
  onMeeting,
  folderId,
  onFolder,
  name,
  stateFilter,
  from,
  to,
  onName,
  onStateFilter,
  onFrom,
  onTo,
  onClear,
}: WorkspaceMeetingsProps) {
  const { draft, type } = useNameDraft(name, onName);
  const theme = useTheme();
  const isPhone = useMediaQuery(theme.breakpoints.down("sm"), { noSsr: true });
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [folderSearch, setFolderSearch] = useState("");
  const range = recordedRange(from, to);
  const rangeUnordered = range === "unordered";
  const folders = useQuery(folderQueries.list(workspaceId));
  // A link can name a deleted or malformed folder; it waits for the list and then falls back to all.
  const knownFolder = folders.data?.some((folder) => folder.id === folderId) === true;
  const shownFolderId = knownFolder ? folderId : null;
  const hasFilters = draft.trim() !== "" || stateFilter !== "all" || from !== "" || to !== "";
  const selectedFolderId = shownFolderId;
  const hasGlobalFilters = selectedFolderId === null && hasFilters;
  const visibleFolders = useMemo(
    () =>
      folders.data?.filter((folder) =>
        folder.name.toLocaleLowerCase().includes(folderSearch.trim().toLocaleLowerCase()),
      ),
    [folders.data, folderSearch],
  );
  const meetings = useInfiniteQuery({
    ...meetingQueries.list(workspaceId, name, selectedFolderId, rangeUnordered ? {} : range),
    enabled: !rangeUnordered && (folderId === null || !folders.isPending),
    placeholderData: keepPreviousData,
  });
  useEffect(() => {
    if (folders.isSuccess && folderId !== null && !knownFolder) {
      onFolder(null);
    }
  }, [folders.isSuccess, folderId, knownFolder, onFolder]);

  const selectFolder = (nextFolderId: string | null) => {
    onFolder(nextFolderId);
    setFolderPickerOpen(false);
    setFolderSearch("");
  };

  const selectedFolder = folders.data?.find((folder) => folder.id === selectedFolderId);
  const folderPickerLabel = hasGlobalFilters
    ? "All folders (filtered)"
    : (selectedFolder?.name ?? "All meetings");
  const selectedFolderCount =
    selectedFolder?.meeting_count ??
    folders.data?.reduce((total, folder) => total + folder.meeting_count, 0) ??
    0;
  const folderPickerAccessibleName = hasFilters
    ? `Change folder (current: ${folderPickerLabel})`
    : `Change folder (current: ${folderPickerLabel}, ${countOf(selectedFolderCount, "meeting")})`;
  const folderNames = useMemo(
    () => new Map(folders.data?.map((folder) => [folder.id, folder.name]) ?? []),
    [folders.data],
  );

  return (
    <>
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "minmax(0, 1fr)", sm: "240px minmax(0, 1fr)" },
          alignItems: "start",
          gap: { xs: 1.5, sm: 3 },
        }}
      >
        <Box
          sx={{
            display: { xs: "none", sm: "block" },
            position: "sticky",
            top: 2,
            maxHeight: "calc(100vh - 104px)",
            overflowY: "auto",
          }}
        >
          <WorkspaceFolders
            workspaceId={workspaceId}
            role={workspaceRole}
            folders={folders.data ?? []}
            selectedFolderId={selectedFolderId}
            loading={folders.isPending}
            error={folders.error?.message}
            onSelect={selectFolder}
          />
        </Box>

        <Button
          variant="outlined"
          onClick={() => setFolderPickerOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={folderPickerOpen}
          aria-label={folderPickerAccessibleName}
          sx={{
            display: { xs: "flex", sm: "none" },
            justifyContent: "space-between",
            textAlign: "left",
          }}
        >
          <Stack>
            <span>{folderPickerLabel}</span>
            {!hasFilters && <span>{countOf(selectedFolderCount, "meeting")}</span>}
          </Stack>
          <span aria-hidden="true">Change</span>
        </Button>

        <Box sx={{ minWidth: 0, gridColumn: { xs: "1", sm: "2" } }}>
          <MeetingLibrary
            title={hasGlobalFilters ? "All folders" : (selectedFolder?.name ?? "All meetings")}
            meetings={rangeUnordered ? [] : (meetings.data ?? [])}
            folderName={hasGlobalFilters ? (id) => folderNames.get(id) : undefined}
            loading={!rangeUnordered && meetings.isPending}
            error={rangeUnordered ? undefined : meetings.error?.message}
            selectedMeetingId={selectedMeetingId}
            onMeeting={onMeeting}
            footer={
              !rangeUnordered &&
              meetings.hasNextPage && (
                <Button
                  disabled={meetings.isFetchingNextPage}
                  onClick={() => meetings.fetchNextPage()}
                  sx={{ alignSelf: "center" }}
                >
                  {meetings.isFetchingNextPage ? "Loading..." : "Load more"}
                </Button>
              )
            }
            query={draft}
            stateFilter={stateFilter}
            from={from}
            to={to}
            rangeUnordered={rangeUnordered}
            filtersBelowTitle
            onQuery={type}
            onStateFilter={onStateFilter}
            onFrom={onFrom}
            onTo={onTo}
            onClear={onClear}
          />
        </Box>
      </Box>

      <Dialog
        open={isPhone && folderPickerOpen}
        onClose={() => setFolderPickerOpen(false)}
        fullWidth
        maxWidth="xs"
        aria-labelledby="workspace-folder-picker-title"
      >
        <DialogTitle id="workspace-folder-picker-title" sx={{ pr: 7 }}>
          Choose a folder
          <IconButton
            aria-label="Close folder picker"
            onClick={() => setFolderPickerOpen(false)}
            sx={{ position: "absolute", right: 8, top: 8 }}
          >
            <CloseRoundedIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers sx={{ maxHeight: "min(70vh, 36rem)" }}>
          <TextField
            fullWidth
            autoFocus
            label="Filter folders"
            value={folderSearch}
            onChange={(event) => setFolderSearch(event.target.value)}
            sx={{ mb: 1 }}
          />
          <WorkspaceFolders
            workspaceId={workspaceId}
            role={workspaceRole}
            folders={folders.data ?? []}
            visibleFolders={visibleFolders}
            selectedFolderId={selectedFolderId}
            loading={folders.isPending}
            error={folders.error?.message}
            onSelect={selectFolder}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
