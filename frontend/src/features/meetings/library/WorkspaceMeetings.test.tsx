import { act, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Schemas } from "@/shared/api/types";
import { errorBody, meetingSummary, page } from "@/shared/testing/fixtures";
import { renderWithProviders } from "@/shared/testing/render";
import { http, server } from "@/shared/testing/server";
import { stubViewportWidth } from "@/shared/testing/viewport";
import { POLL_INTERVAL_MS } from "../api/meetings";
import { WorkspaceMeetings } from "./WorkspaceMeetings";

const FIRST = meetingSummary({ id: "first", name: "Newest sync" });
const SECOND = meetingSummary({ id: "second", name: "Oldest sync" });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  server.use(
    http.get("/api/v1/workspaces/{workspace_id}/folders", ({ response }) =>
      response(200).json(
        page([
          { id: "folder", name: "General", is_default: true, meeting_count: 1 },
          { id: "planning", name: "Planning", is_default: false, meeting_count: 2 },
        ]),
      ),
    ),
  );
});

type MeetingList = (search: URLSearchParams) => ReturnType<typeof page<Schemas["MeetingSummary"]>>;

function serveMeetings(list: MeetingList) {
  const searches: string[] = [];
  server.use(
    http.get("/api/v1/workspaces/{workspace_id}/meetings", ({ request, response }) => {
      const url = new URL(request.url);
      searches.push(url.search);
      return response(200).json(list(url.searchParams));
    }),
  );
  return searches;
}

const twoPages: MeetingList = (search) =>
  search.get("cursor") ? page([SECOND]) : page([FIRST], "next-page");

function Library({ onMeeting = () => {} }: { onMeeting?: (id: string) => void }) {
  const [name, setName] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [folderId, setFolderId] = useState<string | null>(null);
  return (
    <WorkspaceMeetings
      workspaceId="workspace"
      workspaceRole="owner"
      selectedMeetingId=""
      onMeeting={onMeeting}
      folderId={folderId}
      onFolder={setFolderId}
      name={name}
      stateFilter="all"
      from={from}
      to={to}
      onName={setName}
      onStateFilter={() => {}}
      onFrom={setFrom}
      onTo={setTo}
      onClear={() => {
        setName("");
        setFrom("");
        setTo("");
      }}
    />
  );
}

function renderMeetings() {
  return renderWithProviders(<Library />);
}

const rowTitles = () =>
  within(screen.getByRole("list", { name: "Meetings" }))
    .getAllByRole("listitem")
    .map((row) => row.querySelector(".MuiListItemText-primary"));

async function loadSecondPage() {
  const { user } = renderMeetings();
  await user.click(await screen.findByRole("button", { name: "Load more" }));
  await screen.findByText("Oldest sync");
}

async function filterPlanningFolder() {
  const searches = serveMeetings((search) =>
    search.get("folder_id") === "planning"
      ? page([
          meetingSummary({ id: "planning-sync", folder_id: "planning", name: "Planning sync" }),
        ])
      : page([FIRST]),
  );
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");
  await user.click(screen.getByRole("button", { name: /Planning 2 meetings/ }));
  await user.type(screen.getByPlaceholderText("Filter by name"), "sync");
  const row = await screen.findByRole("button", { name: /Planning sync/ });
  return { searches, row };
}

test("Load more appends the next page", async () => {
  // Arrange
  serveMeetings(twoPages);

  // Act
  await loadSecondPage();

  // Assert
  expect(rowTitles().map((title) => title?.textContent)).toEqual(["Newest sync", "Oldest sync"]);
});

test("Load more asks for the page after the cursor", async () => {
  // Arrange
  const searches = serveMeetings(twoPages);

  // Act
  await loadSecondPage();

  // Assert
  expect(searches).toEqual(["?limit=100", "?limit=100&cursor=next-page"]);
});

test("Load more disappears on the last page", async () => {
  // Arrange
  serveMeetings(twoPages);

  // Act
  await loadSecondPage();

  // Assert
  expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
});

test("a single page offers no Load more", async () => {
  // Arrange
  serveMeetings(() => page([FIRST]));

  // Act
  renderMeetings();
  await screen.findByText("Newest sync");

  // Assert
  expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
});

test("the name filter reaches the server once typing settles", async () => {
  // Arrange
  const searches = serveMeetings((search) => page(search.get("name") ? [SECOND] : [FIRST]));
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");

  // Act
  await user.type(screen.getByPlaceholderText("Filter by name"), " retro ");
  await screen.findByText("Oldest sync");

  // Assert
  expect(searches).toEqual(["?limit=100", "?limit=100&name=retro"]);
});

test("the old rows stay while a new filter loads", async () => {
  // Arrange
  serveMeetings((search) => page(search.get("name") ? [SECOND] : [FIRST]));
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");

  // Act
  await user.type(screen.getByPlaceholderText("Filter by name"), "r");

  // Assert
  expect(screen.getByText("Newest sync")).toBeInTheDocument();
});

test("a filter the server matches nothing for says so", async () => {
  // Arrange
  serveMeetings((search) => page(search.get("name") ? [] : [FIRST]));
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");

  // Act
  await user.type(screen.getByPlaceholderText("Filter by name"), "retro");

  // Assert
  expect(await screen.findByText("No meetings match these filters")).toBeInTheDocument();
});

test("the date range reaches the server in local time with the end day included", async () => {
  // Arrange
  const searches = serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");

  // Act
  await user.type(screen.getByLabelText("From"), "2026-10-05");
  await user.type(screen.getByLabelText("To"), "2026-10-31");

  // Assert
  await expect
    .poll(() => searches.at(-1))
    .toBe(
      `?${new URLSearchParams({
        limit: "100",
        recorded_from: new Date(2026, 9, 5).toISOString(),
        recorded_to: new Date(2026, 10, 1).toISOString(),
      })}`,
    );
});

test("an end before the start is refused and no further request is sent", async () => {
  // Arrange
  const searches = serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");
  await user.type(screen.getByLabelText("From"), "2026-10-05");
  await expect.poll(() => searches.length).toBe(2);

  // Act
  await user.type(screen.getByLabelText("To"), "2026-10-04");

  // Assert
  expect(await screen.findByText("End date is before the start date")).toBeInTheDocument();
  expect(searches).toHaveLength(2);
});

test("an end before the start hides the loaded meetings", async () => {
  // Arrange
  serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");
  await user.type(screen.getByLabelText("From"), "2026-10-05");

  // Act
  await user.type(screen.getByLabelText("To"), "2026-10-04");

  // Assert
  await waitFor(() => expect(screen.queryByText("Newest sync")).not.toBeInTheDocument());
});

test("an end before the start hides Load more", async () => {
  // Arrange
  serveMeetings(twoPages);
  const { user } = renderMeetings();
  await screen.findByRole("button", { name: "Load more" });
  await user.type(screen.getByLabelText("From"), "2026-10-05");

  // Act
  await user.type(screen.getByLabelText("To"), "2026-10-04");

  // Assert
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument(),
  );
});

test("a workspace with no meetings says so", async () => {
  // Arrange
  serveMeetings(() => page([]));

  // Act
  renderMeetings();

  // Assert
  expect(await screen.findByText("No meetings yet")).toBeInTheDocument();
});

test("a failed load shows the server's message", async () => {
  // Arrange
  server.use(
    http.get("/api/v1/workspaces/{workspace_id}/meetings", ({ response }) =>
      response(404).json(errorBody("NOT_FOUND", "No such workspace")),
    ),
  );

  // Act
  renderMeetings();

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("No such workspace");
});

function serveStatesInTurn(...states: Schemas["ProcessingState"][]) {
  return serveMeetings(() => {
    const processing_state = states.length > 1 ? states.shift() : states[0];
    return page([meetingSummary({ processing_state })]);
  });
}

async function advancePolls(count: number) {
  for (let poll = 0; poll < count; poll += 1) {
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
  }
}

test("meetings in progress are polled", async () => {
  // Arrange
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const searches = serveStatesInTurn("queued");
  renderMeetings();
  await waitFor(() => expect(searches).toHaveLength(1));

  // Act
  await advancePolls(2);

  // Assert
  expect(searches).toHaveLength(3);
});

test("polling stops once nothing is in progress", async () => {
  // Arrange
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const searches = serveStatesInTurn("processing", "processed");
  renderMeetings();
  await waitFor(() => expect(searches).toHaveLength(1));
  await advancePolls(1);

  // Act
  await advancePolls(3);

  // Assert
  expect(searches).toHaveLength(2);
});

test("settled meetings are not polled", async () => {
  // Arrange
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const searches = serveStatesInTurn("processed");
  renderMeetings();
  await waitFor(() => expect(searches).toHaveLength(1));

  // Act
  await advancePolls(2);

  // Assert
  expect(searches).toHaveLength(1);
});

test("choosing a row opens its meeting", async () => {
  // Arrange
  serveMeetings(() => page([FIRST]));
  const onMeeting = vi.fn();
  renderWithProviders(<Library onMeeting={onMeeting} />);

  // Act
  await userEvent.click(await screen.findByRole("button", { name: /Newest sync/ }));

  // Assert
  expect(onMeeting).toHaveBeenCalledExactlyOnceWith("first");
});

test("folders show their meeting counts", async () => {
  // Arrange
  serveMeetings(() => page([FIRST]));

  // Act
  renderMeetings();

  // Assert
  expect(await screen.findByRole("button", { name: /Planning 2 meetings/ })).toBeInTheDocument();
});

test("opening a folder lists only meetings in that folder", async () => {
  // Arrange
  serveMeetings((search) => page(search.get("folder_id") === "planning" ? [SECOND] : [FIRST]));
  const { user } = renderMeetings();
  await screen.findByText("Newest sync");

  // Act
  await user.click(screen.getByRole("button", { name: /Planning 2 meetings/ }));

  // Assert
  await waitFor(() =>
    expect(rowTitles().map((title) => title?.textContent)).toEqual(["Oldest sync"]),
  );
});

test("a name filter stays scoped to the selected folder", async () => {
  // Arrange
  const expectedSearch = { limit: "100", folder_id: "planning", name: "sync" };

  // Act
  const { searches } = await filterPlanningFolder();

  // Assert
  await expect
    .poll(() => Object.fromEntries(new URLSearchParams(searches.at(-1))))
    .toEqual(expectedSearch);
});

test("a folder-scoped meeting row does not repeat the folder name", async () => {
  // Arrange
  const folderName = "Planning";

  // Act
  const { row } = await filterPlanningFolder();

  // Assert
  expect(row.querySelector(".MuiListItemText-secondary")).not.toHaveTextContent(folderName);
});

test("global name-filter results include their folder name", async () => {
  // Arrange
  serveMeetings(() =>
    page([meetingSummary({ id: "planning-sync", folder_id: "planning", name: "Planning sync" })]),
  );
  const { user } = renderMeetings();

  // Act
  await user.type(await screen.findByPlaceholderText("Filter by name"), "sync");
  const row = await screen.findByRole("button", { name: /Planning sync/ });

  // Assert
  expect(row.querySelector(".MuiListItemText-secondary")).toHaveTextContent("Planning");
});

test("the phone folder trigger opens the folder picker", async () => {
  // Arrange
  stubViewportWidth(390);
  serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();

  // Act
  await user.click(
    await screen.findByRole("button", {
      name: "Change folder (current: All meetings, 3 meetings)",
    }),
  );

  // Assert
  expect(await screen.findByRole("dialog", { name: "Choose a folder" })).toBeVisible();
});

test("the phone folder picker filters folders by the search text", async () => {
  // Arrange
  stubViewportWidth(390);
  serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();
  await user.click(
    await screen.findByRole("button", {
      name: "Change folder (current: All meetings, 3 meetings)",
    }),
  );
  const dialog = await screen.findByRole("dialog", { name: "Choose a folder" });

  // Act
  await user.type(within(dialog).getByRole("textbox", { name: "Filter folders" }), "plan");

  // Assert
  const folderNames = within(dialog)
    .getByRole("list", { name: "Workspace folders" })
    .querySelectorAll(".MuiListItemText-primary");
  expect(Array.from(folderNames, (item) => item.textContent)).toEqual(["All meetings", "Planning"]);
});

test("the phone folder picker explains when its search matches nothing", async () => {
  // Arrange
  stubViewportWidth(390);
  serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();
  await user.click(
    await screen.findByRole("button", {
      name: "Change folder (current: All meetings, 3 meetings)",
    }),
  );
  const dialog = await screen.findByRole("dialog", { name: "Choose a folder" });

  // Act
  await user.type(within(dialog).getByRole("textbox", { name: "Filter folders" }), "missing");

  // Assert
  expect(within(dialog).getByText("No folders match")).toBeVisible();
});

test("the phone folder picker closes after choosing a folder", async () => {
  // Arrange
  stubViewportWidth(390);
  serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();
  await user.click(
    await screen.findByRole("button", {
      name: "Change folder (current: All meetings, 3 meetings)",
    }),
  );
  await screen.findByRole("dialog", { name: "Choose a folder" });

  // Act
  await user.click(await screen.findByRole("button", { name: /Planning 2 meetings/ }));

  // Assert
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Choose a folder" })).not.toBeInTheDocument(),
  );
});

test("choosing a phone folder keeps the active name filter", async () => {
  // Arrange
  stubViewportWidth(390);
  const searches = serveMeetings((search) =>
    page([
      meetingSummary({
        id: search.get("folder_id") === "planning" ? "planning-retro" : "general-retro",
        folder_id: search.get("folder_id") ?? "folder",
        name: "Retro sync",
      }),
    ]),
  );
  const { user } = renderMeetings();
  await user.type(await screen.findByPlaceholderText("Filter by name"), "retro");
  await screen.findByText("Retro sync");

  // Act
  await user.click(
    screen.getByRole("button", { name: "Change folder (current: All folders (filtered))" }),
  );
  await user.click(await screen.findByRole("button", { name: /Planning 2 meetings/ }));

  // Assert
  await expect
    .poll(() => Object.fromEntries(new URLSearchParams(searches.at(-1))))
    .toEqual({ limit: "100", folder_id: "planning", name: "retro" });
});

test("a phone folder trigger hides the unfiltered total while filtering", async () => {
  // Arrange
  stubViewportWidth(390);
  serveMeetings(() => page([FIRST]));
  const { user } = renderMeetings();
  await user.type(await screen.findByPlaceholderText("Filter by name"), "retro");

  // Act
  const trigger = await screen.findByRole("button", {
    name: "Change folder (current: All folders (filtered))",
  });

  // Assert
  expect(trigger).not.toHaveTextContent("3 meetings");
});
