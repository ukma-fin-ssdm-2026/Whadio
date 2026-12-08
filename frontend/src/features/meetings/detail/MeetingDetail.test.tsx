import type { QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, StrictMode } from "react";
import { expect, test, vi } from "vitest";
import { ExportMenu } from "@/features/export/components/ExportMenu";
import type { NoteRead, Schemas } from "@/shared/api/types";
import { errorBody, meetingRead, noteRead, page, transcriptRead } from "@/shared/testing/fixtures";
import { createTestQueryClient, renderWithProviders } from "@/shared/testing/render";
import { http, server } from "@/shared/testing/server";
import { meetingQueries } from "../api/meetings";
import { mapMeeting } from "../model";
import { MeetingDetail } from "./MeetingDetail";

function meeting(changes: Partial<Schemas["MeetingRead"]> = {}) {
  return mapMeeting(meetingRead(changes));
}

function revision(revisionId: string): Schemas["TranscriptRead"] {
  return transcriptRead({
    revision: {
      ...transcriptRead().revision,
      id: revisionId,
      revision_type: revisionId === "original" ? "original" : "edited",
    },
    original_revision_id: "original",
    is_edited: true,
  });
}

function serveContent(notes: NoteRead[] = [noteRead()]) {
  const requests: string[] = [];
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/notes", ({ response }) => {
      requests.push("notes");
      return response(200).json(page(notes));
    }),
    http.get("/api/v1/meetings/{meeting_id}/transcript", ({ request, response }) => {
      const revisionId = new URL(request.url).searchParams.get("revision_id");
      requests.push(revisionId ? `transcript ${revisionId}` : "transcript");
      return response(200).json(revision(revisionId ?? "edited"));
    }),
    http.get("/api/v1/meetings/{meeting_id}/recording", ({ response }) => {
      requests.push("recording");
      return response(200).json({ url: "", expires_at: "2026-10-25T10:05:00Z" });
    }),
  );
  return requests;
}

function serveSpokenTranscript(startSeconds = 0, changes: Partial<Schemas["TranscriptRead"]> = {}) {
  const segment = { id: "one", speaker_id: null, start_seconds: startSeconds, end_seconds: 70 };
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/transcript", ({ response }) =>
      response(200).json(
        transcriptRead({ segments: [{ ...segment, text: "Budget agreed" }], ...changes }),
      ),
    ),
  );
}

function refuseTranscript() {
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/transcript", ({ response }) =>
      response(409).json(errorBody("NOT_TRANSCRIBED", "Not transcribed")),
    ),
  );
}

function detail(changes: Partial<ComponentProps<typeof MeetingDetail>> = {}) {
  const props = {
    meeting: meeting(),
    revisionId: null,
    tab: "notes" as const,
    transcriptQuery: "",
    onTab: () => {},
    onTranscriptQuery: () => {},
    onRevision: () => {},
    onUnsavedChange: () => {},
    renderPresetField: () => null,
    ...changes,
  };
  return (
    <MeetingDetail
      {...props}
      renderExport={({ transcript, notes }) => (
        <ExportMenu
          meetingId={props.meeting.id}
          tab={props.tab}
          transcript={transcript}
          notes={notes}
        />
      )}
    />
  );
}

function renderDetail(changes: Partial<ComponentProps<typeof MeetingDetail>> = {}) {
  return renderWithProviders(detail(changes), createTestQueryClient());
}

function renderDetailWithRouter(changes: Partial<ComponentProps<typeof MeetingDetail>> = {}) {
  const rootRoute = createRootRoute();
  const anyPath = createRoute({
    getParentRoute: () => rootRoute,
    path: "$",
    component: () => detail(changes),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([anyPath]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return renderWithProviders(<RouterProvider router={router} />, createTestQueryClient());
}

async function openTranscriptDownloads() {
  const view = renderDetail({ tab: "transcript" });
  await view.user.click(await screen.findByRole("button", { name: "Download transcript" }));
  return view;
}

const failed = () => meeting({ processing_state: "failed", failure_reason: "notes_failed" });
const processing = () => meeting({ processing_state: "processing" });
const transcribing = (state: "failed" | "processing") =>
  state === "failed" ? failed() : processing();
const interactive = 'button, a[href], input, select, [role="button"], [tabindex="0"]';

test("meeting header has no workspace access control", () => {
  // Arrange
  serveContent();

  // Act
  renderDetail();

  // Assert
  expect(screen.queryByLabelText("Workspace access")).not.toBeInTheDocument();
});

test("meeting header names the source as text beside the date", () => {
  // Arrange
  serveContent();

  // Act
  renderDetail();

  // Assert
  expect(screen.getByText(/^\w{3} \d+, \d{4}.* · Google Meet$/)).toBeInTheDocument();
});

test.for(["notes", "transcript", "recording"] as const)(
  "%s tab has the meeting title as its only first-level heading",
  async (tab) => {
    // Arrange
    serveContent();

    // Act
    renderDetail({ tab });
    await screen.findByRole("tabpanel");

    // Assert
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([
      "Weekly sync",
    ]);
  },
);

test("tab panel is labelled by the selected tab", () => {
  // Arrange
  serveContent();

  // Act
  renderDetail({ tab: "transcript" });

  // Assert
  expect(screen.getByRole("tabpanel")).toHaveAccessibleName("Transcript");
});

test("meeting with unnamed speakers is marked on its page", () => {
  // Arrange
  refuseTranscript();
  renderDetail({ meeting: meeting({ has_unnamed_speakers: true }) });

  // Assert
  expect(screen.getByText("Unnamed speakers")).toBeInTheDocument();
});

test("the current meeting marker does not follow the original transcript revision", async () => {
  // Arrange
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/transcript", ({ response }) =>
      response(200).json(
        transcriptRead({
          has_unnamed_speakers: true,
          revision: { ...transcriptRead().revision, id: "original", revision_type: "original" },
        }),
      ),
    ),
  );

  // Act
  renderDetail({ revisionId: "original", tab: "transcript" });
  await screen.findByRole("heading", { name: "Original transcript" });

  // Assert
  expect(screen.queryByText("Unnamed speakers")).not.toBeInTheDocument();
});

test("meeting markers sit together in the page actions", () => {
  // Arrange
  refuseTranscript();
  renderDetail({ meeting: meeting({ is_edited: true, has_unnamed_speakers: true }) });

  // Act
  const edited = screen.getByText("Edited");
  const unnamed = screen.getByText("Unnamed speakers");

  // Assert
  expect(edited.parentElement?.parentElement).toBe(unnamed.parentElement?.parentElement);
});

test("selecting a transcript timestamp opens the recording tab", async () => {
  // Arrange
  serveContent();
  serveSpokenTranscript(65);
  const onTab = vi.fn();
  renderDetail({
    meeting: meeting({ recording_available: true }),
    tab: "transcript",
    onTab,
  });

  // Act
  fireEvent.click(await screen.findByRole("button", { name: "Play from 01:05" }));

  // Assert
  expect(onTab).toHaveBeenCalledWith("recording");
});

test("selecting a transcript timestamp seeks and plays in the recording tab", async () => {
  // Arrange
  serveContent();
  serveSpokenTranscript(65);
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/recording", ({ response }) =>
      response(200).json({
        url: "https://storage.example/recording",
        expires_at: "2026-10-25T10:05:00Z",
      }),
    ),
  );
  const props = {
    meeting: meeting({ recording_available: true }),
    tab: "transcript" as const,
  };
  const view = renderDetail(props);

  // Act
  fireEvent.click(await screen.findByRole("button", { name: "Play from 01:05" }));
  view.rerender(detail({ ...props, tab: "recording" }));
  const video = await screen.findByLabelText<HTMLVideoElement>("Weekly sync recording");
  const play = vi.fn().mockResolvedValue(undefined);
  video.scrollIntoView = vi.fn();
  video.play = play;
  fireEvent.loadedMetadata(video);

  // Assert
  await waitFor(() => expect(video.currentTime).toBe(65));
  expect(play).toHaveBeenCalledOnce();
  expect(video.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
});

test("a pending seek is not applied after switching to another meeting", async () => {
  // Arrange
  serveContent();
  serveSpokenTranscript(65);
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/recording", ({ response }) =>
      response(200).json({
        url: "https://storage.example/recording",
        expires_at: "2026-10-25T10:05:00Z",
      }),
    ),
  );
  const firstMeeting = meeting({ id: "first", recording_available: true });
  const secondMeeting = meeting({ id: "second", recording_available: true });
  const onTab = vi.fn();
  const view = renderDetail({ meeting: firstMeeting, tab: "transcript", onTab });
  fireEvent.click(await screen.findByRole("button", { name: "Play from 01:05" }));
  expect(onTab).toHaveBeenCalledWith("recording");
  view.rerender(detail({ meeting: firstMeeting, tab: "notes", onTab }));

  // Act
  view.rerender(detail({ meeting: secondMeeting, tab: "recording", onTab }));
  const video = await screen.findByLabelText<HTMLVideoElement>("Weekly sync recording");
  const play = vi.fn().mockResolvedValue(undefined);
  video.play = play;
  fireEvent.loadedMetadata(video);

  // Assert
  expect(video.currentTime).toBe(0);
  expect(play).not.toHaveBeenCalled();
});

test.for([
  ["recording", /^Recording$/],
  ["queued", /^Queued$/],
  ["processing", /^Processing$/],
] as const)("a %s meeting's notes panel is headed by its real state", ([state, label]) => {
  // Arrange
  serveContent([]);
  renderDetail({ meeting: meeting({ processing_state: state }) });
  const panel = screen.getByRole("tabpanel");

  // Act
  const heading = within(panel).queryByText(label);

  // Assert
  expect(heading).toBeInTheDocument();
});

test.for(["recording", "queued", "processing"] as const)(
  "a %s meeting has no pause or resume button",
  (state) => {
    // Arrange
    serveContent();

    // Act
    renderDetail({ meeting: meeting({ processing_state: state }) });

    // Assert
    expect(screen.queryByRole("button", { name: /pause|resume/i })).not.toBeInTheDocument();
  },
);

test("a queued meeting's notes panel offers no control", () => {
  // Arrange
  renderDetail({ meeting: meeting({ processing_state: "queued" }) });

  // Act
  const controls = screen.getByRole("tabpanel").querySelectorAll(interactive);

  // Assert
  expect(controls).toHaveLength(0);
});

test("in-progress notes panel says the transcript comes first, on its own tab", () => {
  // Act
  renderDetail({ meeting: meeting({ processing_state: "queued" }) });

  // Assert
  expect(
    screen.getByText(
      "Notes appear here when processing finishes. The transcript appears in its tab as soon as it is ready.",
    ),
  ).toBeInTheDocument();
});

test("a processed meeting loads its notes", async () => {
  // Arrange
  serveContent();

  // Act
  renderDetail();

  // Assert
  expect(await screen.findByText("Saved notes")).toBeInTheDocument();
});

test("notes show linked context chips and mark deleted meetings", async () => {
  // Arrange
  serveContent([
    noteRead({
      context_meetings: [
        { meeting_id: "context-one", name: "Planning" },
        { meeting_id: "context-two", name: "Research" },
        { meeting_id: null, name: "Removed meeting" },
      ],
    }),
  ]);

  // Act
  renderDetailWithRouter();

  // Assert
  expect(await screen.findByRole("link", { name: "Planning" })).toHaveAttribute(
    "href",
    "/meetings/context-one",
  );
  expect(screen.getByRole("link", { name: "Research" })).toHaveAttribute(
    "href",
    "/meetings/context-two",
  );
  expect(screen.getByText("Removed meeting · deleted").closest("a")).toBeNull();
  expect(screen.getByText("Also based on 3 other meetings")).toBeInTheDocument();
});

test("notes explain when no context meetings were used", async () => {
  // Arrange
  serveContent([noteRead({ context_meetings: [] })]);

  // Act
  renderDetail();

  // Assert
  expect(await screen.findByText("Based on this meeting only.")).toBeInTheDocument();
});

test("notes use singular wording for one context meeting", async () => {
  // Arrange
  serveContent([
    noteRead({
      context_meetings: [{ meeting_id: "context-one", name: "Planning" }],
    }),
  ]);

  // Act
  renderDetailWithRouter();

  // Assert
  expect(await screen.findByText("Also based on 1 other meeting")).toBeInTheDocument();
});

test("notes render as Markdown, without their markup characters", async () => {
  // Arrange
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/notes", ({ response }) =>
      response(200).json(page([noteRead({ content: "## Decisions\n\n- Ship it" })])),
    ),
  );

  // Act
  renderDetail();

  // Assert
  expect(await screen.findByRole("heading", { name: "Decisions" })).toHaveTextContent(
    /^Decisions$/,
  );
});

test("a failed meeting explains its failure on the notes tab", () => {
  // Arrange
  serveContent([]);

  // Act
  renderDetail({ meeting: failed() });

  // Assert
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^Notes could not be written for this meeting\.$/,
  );
});

test("a failed meeting with an unknown reason never shows the code", () => {
  // Arrange
  serveContent([]);

  // Act
  renderDetail({
    meeting: meeting({ processing_state: "failed", failure_reason: "disk_full" }),
  });

  // Assert
  expect(screen.getByRole("alert")).toHaveTextContent("Processing failed for this meeting.");
});

const WITHOUT_NOTES = ["failed", "processing"] as const;

test.for(WITHOUT_NOTES)("a %s meeting with a transcript shows it", async (state) => {
  // Arrange
  serveContent();
  serveSpokenTranscript();

  // Act
  renderDetail({ meeting: transcribing(state), tab: "transcript" });

  // Assert
  expect(await screen.findByText("Budget agreed")).toBeInTheDocument();
});

test.for(WITHOUT_NOTES)(
  "a %s meeting offers the original of its edited transcript",
  async (state) => {
    // Arrange
    serveContent();

    // Act
    renderDetail({ meeting: transcribing(state), tab: "transcript" });

    // Assert
    expect(
      await screen.findByRole("button", { name: "View original transcript" }),
    ).toBeInTheDocument();
  },
);

test.for(WITHOUT_NOTES)("searching the transcript of a %s meeting filters it", async (state) => {
  // Arrange
  serveContent();
  serveSpokenTranscript();

  // Act
  renderDetail({ meeting: transcribing(state), tab: "transcript", transcriptQuery: "absent" });

  // Assert
  expect(await screen.findByText("No transcript matches your search.")).toBeInTheDocument();
});

test.for(WITHOUT_NOTES)("a %s meeting offers its transcript for download", async (state) => {
  // Arrange
  serveContent();

  // Act
  renderDetail({ meeting: transcribing(state), tab: "transcript" });

  // Assert
  expect(await screen.findByRole("button", { name: "Download transcript" })).toBeInTheDocument();
});

test.for([
  ["a meeting regenerating its notes", "processing"],
  ["a failed regeneration", "failed"],
] as const)("%s keeps showing the previous notes", async ([, state]) => {
  // Arrange
  serveContent();

  // Act
  renderDetail({ meeting: transcribing(state) });

  // Assert
  expect(await screen.findByText("Saved notes")).toBeInTheDocument();
});

test("a meeting regenerating its notes says so", async () => {
  // Arrange
  serveContent();

  // Act
  renderDetail({ meeting: processing() });

  // Assert
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Regenerating notes. The current notes stay until the new ones are ready.",
  );
});

test("a failed regeneration says the previous notes are still current", async () => {
  // Arrange
  serveContent();

  // Act
  renderDetail({ meeting: failed() });
  await screen.findByText("Saved notes");

  // Assert
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^Notes could not be written for this meeting\. The previous notes are still current\.$/,
  );
});

test("notes regenerated while the meeting is open replace the earlier ones", async () => {
  // Arrange
  serveContent();
  const { rerender } = renderDetail({ meeting: processing() });
  await screen.findByText("Saved notes");
  serveContent([noteRead({ content: "Regenerated notes" })]);

  // Act
  rerender(detail());

  // Assert
  expect(await screen.findByText("Regenerated notes")).toBeInTheDocument();
});

function seedNotes(queryClient: QueryClient, id: string) {
  queryClient.setQueryData(
    meetingQueries.notes({ id, state: "processed" }).queryKey,
    page([noteRead()]),
  );
}

async function waitUntilIdle(queryClient: QueryClient) {
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
}

test("reopening a processed meeting asks for its notes once", async () => {
  // Arrange
  const requests = serveContent();
  const queryClient = createTestQueryClient();
  seedNotes(queryClient, "meeting");

  // Act
  renderWithProviders(<StrictMode>{detail()}</StrictMode>, queryClient);
  await waitUntilIdle(queryClient);

  // Assert
  expect(requests.filter((request) => request === "notes")).toHaveLength(1);
});

test("a processed meeting opened after one in progress asks for its notes once", async () => {
  // Arrange
  const requests = serveContent();
  const { rerender, queryClient } = renderDetail({
    meeting: meeting({ processing_state: "queued" }),
  });
  seedNotes(queryClient, "other");

  // Act
  rerender(detail({ meeting: meeting({ id: "other" }) }));
  await waitUntilIdle(queryClient);

  // Assert
  expect(requests.filter((request) => request === "notes")).toHaveLength(1);
});

test("a meeting that starts regenerating does not ask for its notes again", async () => {
  // Arrange
  serveContent();
  const { rerender, queryClient } = renderDetail();
  await screen.findByText("Saved notes");

  // Act
  rerender(detail({ meeting: processing() }));

  // Assert
  expect(queryClient.isFetching({ queryKey: meetingQueries.notes(processing()).queryKey })).toBe(0);
});

const regenerateButton = () => screen.queryByRole("button", { name: "Regenerate notes" });

async function renderSettledDetail(changes: Partial<ComponentProps<typeof MeetingDetail>>) {
  const view = renderDetail(changes);
  await waitUntilIdle(view.queryClient);
  return view;
}

test.for([
  { name: "a processed meeting with a transcript", ended: meeting(), notes: [noteRead()] },
  { name: "a meeting whose first notes failed", ended: failed(), notes: [] },
])("$name is offered regeneration", async ({ ended, notes }) => {
  // Arrange
  serveContent(notes);

  // Act
  renderDetail({ meeting: ended });

  // Assert
  expect(await screen.findByRole("button", { name: "Regenerate notes" })).toBeInTheDocument();
});

test("a meeting that could not be transcribed is not offered regeneration", async () => {
  // Arrange
  refuseTranscript();

  // Act
  await renderSettledDetail({
    meeting: meeting({ processing_state: "failed", failure_reason: "transcription_failed" }),
  });

  // Assert
  expect(regenerateButton()).not.toBeInTheDocument();
});

test.for(["recording", "queued", "processing"] as const)(
  "a %s meeting is not offered regeneration",
  async (state) => {
    // Arrange
    serveContent();

    // Act
    await renderSettledDetail({ meeting: meeting({ processing_state: state }) });

    // Assert
    expect(regenerateButton()).not.toBeInTheDocument();
  },
);

test("a refusal as already running stays on screen once the meeting shows its run", async () => {
  // Arrange
  serveContent();
  server.use(
    http.post("/api/v1/meetings/{meeting_id}/notes", ({ response }) =>
      response(409).json(errorBody("NOTES_IN_PROGRESS", "Notes are already being written")),
    ),
  );
  const { user, rerender } = renderDetail();
  await user.click(await screen.findByRole("button", { name: "Regenerate notes" }));
  await user.click(screen.getByRole("button", { name: "Regenerate" }));
  await screen.findByRole("alert");

  // Act
  rerender(detail({ meeting: processing() }));

  // Assert
  expect(screen.getByRole("alert")).toHaveTextContent("Notes are already being written");
});

const CURRENT_NOTES = noteRead({
  context_meetings: [
    { meeting_id: null, name: "Weekly sync" },
    { meeting_id: null, name: "Weekly sync" },
  ],
});
const EARLIER_NOTES = noteRead({
  id: "earlier",
  preset: "detailed",
  content: "Notes of the first run",
  is_current: false,
  context_meetings: [{ meeting_id: "earlier-context", name: "Earlier context" }],
});
const OLDEST_NOTES = noteRead({ id: "oldest", preset: "interview", is_current: false });

function serveNoteVersions(pages: NoteRead[][] | null = [[CURRENT_NOTES, EARLIER_NOTES]]) {
  const requests = serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/notes", ({ request, response }) => {
      const query = new URL(request.url).searchParams;
      if (query.get("limit") === "1") return response(200).json(page([CURRENT_NOTES], "more"));
      requests.push("versions");
      if (!pages) return response(404).json(errorBody("NOT_FOUND", "Meeting not found"));
      const index = Number(query.get("cursor") ?? "0");
      const next = index + 1 < pages.length ? String(index + 1) : null;
      return response(200).json(page(pages[index] ?? [], next));
    }),
  );
  return requests;
}

async function openNoteVersions() {
  const view = renderDetail();
  await view.user.click(await screen.findByRole("button", { name: "Notes versions" }));
  return view;
}

async function loadSecondVersionsPage() {
  serveNoteVersions([[CURRENT_NOTES, EARLIER_NOTES], [OLDEST_NOTES]]);
  const view = await openNoteVersions();
  await view.user.click(await screen.findByRole("menuitem", { name: "Load more versions" }));
  await screen.findByRole("menuitem", { name: /^Interview · / });
  return view;
}

async function showEarlierNotes() {
  serveNoteVersions();
  const view = renderDetailWithRouter();
  await view.user.click(await screen.findByRole("button", { name: "Notes versions" }));
  await view.user.click(await screen.findByRole("menuitem", { name: /^Detailed · / }));
  return view;
}

test("a meeting with a single version of notes offers no version list", async () => {
  // Arrange
  serveContent();

  // Act
  renderDetail();
  await screen.findByText("Saved notes");

  // Assert
  expect(screen.queryByRole("button", { name: "Notes versions" })).not.toBeInTheDocument();
});

test.for(["processed", "processing", "failed"] as const)(
  "a %s meeting with earlier notes offers the version list",
  async (state) => {
    // Arrange
    serveNoteVersions();

    // Act
    renderDetail({ meeting: meeting({ processing_state: state }) });

    // Assert
    expect(await screen.findByRole("button", { name: "Notes versions" })).toBeInTheDocument();
  },
);

test("the notes versions are not asked for before their list is opened", async () => {
  // Arrange
  const requests = serveNoteVersions();

  // Act
  renderDetail();
  await screen.findByRole("button", { name: "Notes versions" });

  // Assert
  expect(requests).not.toContain("versions");
});

test("opening the version list shows the versions of its first page", async () => {
  // Arrange
  serveNoteVersions();

  // Act
  await openNoteVersions();
  await screen.findByRole("menuitem", { name: /^Detailed · / });

  // Assert
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    expect.stringMatching(/^Summary · .+ \(current\)$/),
    expect.stringMatching(/^Detailed · /),
  ]);
});

test("the version list loads the next page on request", async () => {
  // Act
  await loadSecondVersionsPage();

  // Assert
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    expect.stringMatching(/^Summary · /),
    expect.stringMatching(/^Detailed · /),
    expect.stringMatching(/^Interview · /),
  ]);
});

test("the version list offers no more once the last page is loaded", async () => {
  // Act
  await loadSecondVersionsPage();

  // Assert
  expect(screen.queryByRole("menuitem", { name: "Load more versions" })).not.toBeInTheDocument();
});

test("a failed version list shows the server's message", async () => {
  // Arrange
  serveNoteVersions(null);

  // Act
  await openNoteVersions();

  // Assert
  expect(await within(screen.getByRole("menu")).findByRole("alert")).toHaveTextContent(
    "Meeting not found",
  );
});

test("choosing an earlier version shows only that version's context", async () => {
  // Act
  await showEarlierNotes();

  // Assert
  expect(await screen.findByText("Notes of the first run")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Earlier context" })).toHaveAttribute(
    "href",
    "/meetings/earlier-context",
  );
  expect(screen.queryByText("Weekly sync · deleted")).not.toBeInTheDocument();
});

test("an earlier version is one action away from the current notes", async () => {
  // Arrange
  const { user } = await showEarlierNotes();

  // Act
  await user.click(await screen.findByRole("button", { name: "View current notes" }));

  // Assert
  expect(await screen.findByText("Saved notes")).toBeInTheDocument();
});

test("a revision is requested by its identifier", async () => {
  // Arrange
  const requests = serveContent();

  // Act
  renderDetail({ tab: "transcript", revisionId: "original" });

  // Assert
  await waitFor(() => expect(requests).toContain("transcript original"));
});

test("the recording link waits for the recording tab", async () => {
  // Arrange
  const requests = serveContent();

  // Act
  renderDetail({ meeting: meeting({ recording_available: true }) });
  await screen.findByText("Saved notes");

  // Assert
  expect(requests).not.toContain("recording");
});

test("the recording tab requests the link of an available recording", async () => {
  // Arrange
  const requests = serveContent();

  // Act
  renderDetail({ meeting: meeting({ recording_available: true }), tab: "recording" });

  // Assert
  await waitFor(() => expect(requests).toContain("recording"));
});

async function watchRecordingLink(afterLoad: "recording" | "notes") {
  const requests = serveContent();
  const available = meeting({ recording_available: true });
  const view = renderDetail({ meeting: available, tab: "recording" });
  await waitFor(() => expect(requests).toContain("recording"));
  await waitFor(() =>
    expect(
      view.queryClient.getQueryData(meetingQueries.recording(available).queryKey),
    ).toBeDefined(),
  );
  view.rerender(detail({ meeting: available, tab: afterLoad }));
  return { ...view, requests, available };
}

test.for(["recording", "notes"] as const)(
  "a recording that goes away while the %s tab is open leaves no link in the cache",
  async (tab) => {
    // Arrange
    const { rerender, queryClient, available } = await watchRecordingLink(tab);

    // Act
    rerender(detail({ meeting: meeting({ recording_available: false }), tab }));

    // Assert
    expect(queryClient.getQueryData(meetingQueries.recording(available).queryKey)).toBeUndefined();
  },
);

test("reopening a meeting keeps the link of its available recording", async () => {
  // Arrange
  const { unmount, queryClient, available } = await watchRecordingLink("recording");
  unmount();

  // Act
  renderWithProviders(detail({ meeting: available, tab: "recording" }), queryClient);

  // Assert
  expect(queryClient.getQueryData(meetingQueries.recording(available).queryKey)).toBeDefined();
});

test("another meeting does not inherit the position of a failed recording", async () => {
  // Arrange
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/recording", ({ params, response }) =>
      response(200).json({
        url: `https://storage.example/${params.meeting_id}`,
        expires_at: "2026-10-25T10:05:00Z",
      }),
    ),
  );
  const { rerender } = renderDetail({
    meeting: meeting({ recording_available: true }),
    tab: "recording",
  });
  const failing = await screen.findByLabelText<HTMLVideoElement>("Weekly sync recording");
  failing.currentTime = 1800;
  fireEvent.error(failing);
  rerender(
    detail({ meeting: meeting({ id: "other", recording_available: true }), tab: "recording" }),
  );
  const next = await screen.findByLabelText<HTMLVideoElement>("Weekly sync recording");

  // Act
  fireEvent.loadedMetadata(next);

  // Assert
  expect(next.currentTime).toBe(0);
});

test("a recording that comes back asks for a new link", async () => {
  // Arrange
  const { rerender, requests, available } = await watchRecordingLink("recording");
  rerender(detail({ meeting: meeting({ recording_available: false }), tab: "recording" }));

  // Act
  rerender(detail({ meeting: available, tab: "recording" }));

  // Assert
  await waitFor(() => expect(requests.filter((item) => item === "recording")).toHaveLength(2));
});

test("a meeting with no transcript says so without an alert", async () => {
  // Arrange
  refuseTranscript();

  // Act
  renderDetail({ meeting: failed(), tab: "transcript" });
  await screen.findByText("This meeting has no transcript.");

  // Assert
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

async function watchUntranscribedMeeting() {
  refuseTranscript();
  const view = renderDetail({ meeting: processing(), tab: "transcript" });
  await screen.findByText("Transcript is not available yet.");
  return view;
}

test("a processing meeting with no transcript yet shows no alert", async () => {
  // Act
  await watchUntranscribedMeeting();

  // Assert
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

test("a processing meeting with no transcript yet hides search and the zero count", async () => {
  // Act
  await watchUntranscribedMeeting();

  // Assert
  expect(screen.queryByPlaceholderText("Search transcript")).not.toBeInTheDocument();
  expect(screen.queryByText("0")).not.toBeInTheDocument();
});

test("leaving processing never claims there is no transcript while it is asked for", async () => {
  // Arrange
  const { rerender } = await watchUntranscribedMeeting();

  // Act
  rerender(detail({ meeting: meeting(), tab: "transcript" }));

  // Assert
  expect(screen.getByText("Transcript is not available yet.")).toBeInTheDocument();
});

test.for([
  ["processed", meeting],
  ["failed", failed],
] as const)("a meeting that becomes %s shows its transcript at once", async ([, ended]) => {
  // Arrange
  const { rerender } = await watchUntranscribedMeeting();
  serveSpokenTranscript();

  // Act
  rerender(detail({ meeting: ended(), tab: "transcript" }));

  // Assert
  expect(await screen.findByText("Budget agreed")).toBeInTheDocument();
});

test("a meeting that fails in transcription ends up with no transcript", async () => {
  // Arrange
  const { rerender } = await watchUntranscribedMeeting();

  // Act
  rerender(detail({ meeting: failed(), tab: "transcript" }));

  // Assert
  expect(await screen.findByText("This meeting has no transcript.")).toBeInTheDocument();
});

test("a meeting sent back to the queue does not ask for its transcript", async () => {
  // Arrange
  const { rerender, queryClient } = await watchUntranscribedMeeting();

  // Act
  rerender(detail({ meeting: meeting({ processing_state: "queued" }), tab: "transcript" }));

  // Assert
  expect(
    queryClient.isFetching({ queryKey: meetingQueries.transcript(processing(), null).queryKey }),
  ).toBe(0);
});

test("a revision link to a meeting with no transcript reports the error", async () => {
  // Arrange
  refuseTranscript();

  // Act
  renderDetail({ meeting: failed(), tab: "transcript", revisionId: "original" });

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("Not transcribed");
});

test("a transcript failure shows its message", async () => {
  // Arrange
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/transcript", ({ response }) =>
      response(404).json(errorBody("NOT_FOUND", "No such revision")),
    ),
  );

  // Act
  renderDetail({ tab: "transcript", revisionId: "absent" });

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("No such revision");
});

test("a notes failure shows its message", async () => {
  // Arrange
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/notes", ({ response }) =>
      response(404).json(errorBody("NOT_FOUND", "Meeting not found")),
    ),
  );

  // Act
  renderDetail();

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("Meeting not found");
});

function failTranscript() {
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/transcript", ({ response }) =>
      response(422).json(errorBody("VALIDATION_ERROR", "Invalid revision")),
    ),
  );
}

test("a failed transcript request does not promise a transcript", async () => {
  // Arrange
  failTranscript();

  // Act
  renderDetail({ tab: "transcript" });
  await screen.findByRole("alert");

  // Assert
  expect(screen.queryByText("Transcript is not available yet.")).not.toBeInTheDocument();
});

test("a refused revision link does not promise a transcript", async () => {
  // Arrange
  refuseTranscript();

  // Act
  renderDetail({ tab: "transcript", revisionId: "original" });
  await screen.findByRole("alert");

  // Assert
  expect(screen.queryByText("Transcript is not available yet.")).not.toBeInTheDocument();
});

function failNotes() {
  serveContent();
  server.use(
    http.get("/api/v1/meetings/{meeting_id}/notes", ({ response }) =>
      response(422).json(errorBody("VALIDATION_ERROR", "Invalid meeting")),
    ),
  );
}

test("a failed notes request does not promise notes", async () => {
  // Arrange
  failNotes();

  // Act
  renderDetail();
  await screen.findByRole("alert");

  // Assert
  expect(screen.queryByText("No generated notes are available yet.")).not.toBeInTheDocument();
});

test("a meeting sent back to the queue shows its progress despite failed notes", async () => {
  // Arrange
  failNotes();
  const { rerender } = renderDetail();
  await screen.findByRole("alert");

  // Act
  rerender(detail({ meeting: meeting({ processing_state: "queued" }) }));

  // Assert
  expect(screen.getByText(/^Queued$/)).toBeInTheDocument();
});

test("transcript download menu closes when another revision is shown", async () => {
  // Arrange
  serveContent();
  const { rerender } = await openTranscriptDownloads();

  // Act
  rerender(detail({ tab: "transcript", revisionId: "original" }));

  // Assert
  await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
});

test("transcript download menu stays open when the same revision reloads", async () => {
  // Arrange
  serveContent();
  const { queryClient } = await openTranscriptDownloads();

  // Act
  await queryClient.invalidateQueries();

  // Assert
  expect(screen.getByRole("menu")).toBeInTheDocument();
});

test("an edited meeting is marked in its header", () => {
  // Arrange
  serveContent();

  // Act
  renderDetail({ meeting: meeting({ is_edited: true }) });

  // Assert
  expect(screen.getByText("Edited")).toBeInTheDocument();
});

test("a meeting never edited carries no edited mark", () => {
  // Arrange
  serveContent();

  // Act
  renderDetail();

  // Assert
  expect(screen.queryByText("Edited")).not.toBeInTheDocument();
});

function serveSavedCorrection() {
  serveContent();
  serveSpokenTranscript();
  server.use(
    http.post("/api/v1/meetings/{meeting_id}/transcript/revisions", ({ response }) =>
      response(201).json(revision("edited")),
    ),
  );
}

async function correct(changes: Partial<ComponentProps<typeof MeetingDetail>> = {}) {
  const view = renderDetail({ tab: "transcript", ...changes });
  await view.user.click(await screen.findByRole("button", { name: "Edit transcript" }));
  await view.user.click(screen.getByRole("button", { name: /^Edit text at 00:00/ }));
  await view.user.type(screen.getByLabelText("Text at 00:00"), " in full");
  return view;
}

async function saveCorrection(changes: Partial<ComponentProps<typeof MeetingDetail>> = {}) {
  const view = await correct(changes);
  await view.user.click(screen.getByRole("button", { name: "Save" }));
  return view;
}

async function correctWhileSomeoneElseSaves(
  changes: Partial<ComponentProps<typeof MeetingDetail>> = {},
) {
  serveContent();
  serveSpokenTranscript();
  const view = await correct({ revisionId: "revision", ...changes });
  serveSpokenTranscript(0, {
    revision: { ...transcriptRead().revision, is_current: false },
    is_edited: true,
  });
  server.use(
    http.post("/api/v1/meetings/{meeting_id}/transcript/revisions", ({ response }) =>
      response(409).json(errorBody("STALE_REVISION", "Edited since")),
    ),
  );
  await act(async () => {
    await view.queryClient.invalidateQueries();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return view;
}

test("a refetch that finds the edited revision replaced keeps the draft", async () => {
  // Act
  await correctWhileSomeoneElseSaves();

  // Assert
  expect(screen.getByText("Changed")).toBeInTheDocument();
});

test("saving a draft of a replaced revision says that someone else edited the transcript", async () => {
  // Arrange
  const { user } = await correctWhileSomeoneElseSaves();

  // Act
  await user.click(screen.getByRole("button", { name: "Save" }));

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Someone else edited this transcript, so it was reloaded.",
  );
});

test("a stale revision opened from a revision link shows the current transcript", async () => {
  // Arrange
  const onRevision = vi.fn();
  const { user } = await correctWhileSomeoneElseSaves({ onRevision });

  // Act
  await user.click(screen.getByRole("button", { name: "Save" }));

  // Assert
  await waitFor(() => expect(onRevision).toHaveBeenCalledWith(null));
});

test("a saved correction leaves the original one action away", async () => {
  // Arrange
  serveSavedCorrection();

  // Act
  await saveCorrection();

  // Assert
  expect(
    await screen.findByRole("button", { name: "View original transcript" }),
  ).toBeInTheDocument();
});

test("a correction saved from a revision link shows the current transcript", async () => {
  // Arrange
  serveSavedCorrection();
  const onRevision = vi.fn();

  // Act
  await saveCorrection({ revisionId: "revision", onRevision });

  // Assert
  await waitFor(() => expect(onRevision).toHaveBeenCalledWith(null));
});

test("a correction saved on the current transcript stays where it is", async () => {
  // Arrange
  serveSavedCorrection();
  const onRevision = vi.fn();
  await saveCorrection({ onRevision });

  // Act
  await screen.findByRole("button", { name: "View original transcript" });

  // Assert
  expect(onRevision).not.toHaveBeenCalled();
});
