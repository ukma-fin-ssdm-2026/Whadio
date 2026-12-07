import { render, screen, waitFor, within } from "@testing-library/react";
import { type UserEvent, userEvent } from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { expect, test } from "vitest";
import { App } from "@/app/App";
import { serveApi } from "@/app/testing";
import { termRead, transcriptRead } from "@/shared/testing/fixtures";
import { http as api, server } from "@/shared/testing/server";

const SPOKEN = transcriptRead({
  segments: [
    {
      id: "one",
      speaker_id: null,
      start_seconds: 0,
      end_seconds: 5,
      text: "We ship what audio on Friday",
    },
  ],
});

const SAVED = transcriptRead({
  ...SPOKEN,
  revision: { ...SPOKEN.revision, id: "edited", revision_type: "edited" },
  is_edited: true,
});

const leaveDialog = () => screen.queryByRole("dialog", { name: "Discard unsaved changes?" });
const currentPath = () => window.location.pathname + window.location.search;

async function startEditing(path = "/meetings/meeting?tab=transcript") {
  window.history.replaceState(null, "", path);
  serveApi(true);
  let current = SPOKEN;
  server.use(
    http.get("/api/v1/meetings/meeting/transcript", () => HttpResponse.json(current)),
    api.post(
      "/api/v1/meetings/{meeting_id}/transcript/revisions",
      async ({ request, response }) => {
        const { segments: changed = [] } = await request.json();
        current = {
          ...SAVED,
          segments: current.segments.map((segment) => ({
            ...segment,
            text: changed.find(({ id }) => id === segment.id)?.text ?? segment.text,
          })),
        };
        return response(201).json(current);
      },
    ),
  );
  render(<App />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Edit transcript" }));
  return user;
}

async function correct(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: /^Edit text at 00:00/ }));
  await user.type(screen.getByLabelText("Text at 00:00"), " in full");
  await user.tab();
}

async function saveCorrection(path?: string) {
  const user = await startEditing(path);
  await correct(user);
  await user.click(screen.getByRole("button", { name: "Save" }));
  return user;
}

async function replaceText(user: UserEvent, text: string) {
  await user.click(screen.getByRole("button", { name: /^Edit text at 00:00/ }));
  const field = screen.getByLabelText("Text at 00:00");
  await user.clear(field);
  await user.type(field, text);
  await user.tab();
  await user.click(screen.getByRole("button", { name: "Save" }));
}

async function saveReplacement() {
  const user = await startEditing();
  await replaceText(user, "We ship Whadio on Friday");
  return user;
}

async function saveTwice(first: string, second: string) {
  const user = await startEditing();
  await replaceText(user, first);
  await screen.findByRole("group", { name: "Glossary suggestions" });
  await user.click(await screen.findByRole("button", { name: "Edit transcript" }));
  await replaceText(user, second);
  await screen.findByText(second);
  return user;
}

const glossarySuggestions = () => screen.queryByRole("group", { name: "Glossary suggestions" });

test("the notes tab asks before unsaved changes are lost", async () => {
  // Arrange
  const user = await startEditing();
  await correct(user);

  // Act
  await user.click(screen.getByRole("tab", { name: "Notes" }));

  // Assert
  expect(await screen.findByRole("dialog")).toHaveAccessibleName("Discard unsaved changes?");
});

test("leaving the meeting asks before unsaved changes are lost", async () => {
  // Arrange
  const user = await startEditing();
  await correct(user);
  const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });

  // Act
  await user.click(within(breadcrumb).getByRole("link", { name: "Home" }));

  // Assert
  expect(await screen.findByRole("dialog")).toHaveAccessibleName("Discard unsaved changes?");
});

test("keeping the changes stays in the editor", async () => {
  // Arrange
  const user = await startEditing();
  await correct(user);
  await user.click(screen.getByRole("tab", { name: "Notes" }));

  // Act
  await user.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }),
  );

  // Assert
  expect(screen.getByText("Changed")).toBeInTheDocument();
});

test("discarding the changes opens the notes", async () => {
  // Arrange
  const user = await startEditing();
  await correct(user);
  await user.click(screen.getByRole("tab", { name: "Notes" }));
  const dialog = await screen.findByRole("dialog");

  // Act
  await user.click(within(dialog).getByRole("button", { name: "Discard changes" }));

  // Assert
  await waitFor(() => expect(currentPath()).toBe("/meetings/meeting"));
});

test("the recording tab keeps the editor without asking", async () => {
  // Arrange
  const user = await startEditing();
  await correct(user);

  // Act
  await user.click(screen.getByRole("tab", { name: "Recording" }));
  await waitFor(() => expect(currentPath()).toBe("/meetings/meeting?tab=recording"));

  // Assert
  expect(leaveDialog()).not.toBeInTheDocument();
});

test("an editor without changes is left without asking", async () => {
  // Arrange
  const user = await startEditing();

  // Act
  await user.click(screen.getByRole("tab", { name: "Notes" }));
  await waitFor(() => expect(currentPath()).toBe("/meetings/meeting"));

  // Assert
  expect(leaveDialog()).not.toBeInTheDocument();
});

test("a saved correction is left without asking", async () => {
  // Arrange
  const user = await saveCorrection();
  await screen.findByRole("button", { name: "View original transcript" });

  // Act
  await user.click(screen.getByRole("tab", { name: "Notes" }));
  await waitFor(() => expect(currentPath()).toBe("/meetings/meeting"));

  // Assert
  expect(leaveDialog()).not.toBeInTheDocument();
});

test("a correction saved from a revision link opens the current transcript without asking", async () => {
  // Act
  await saveCorrection("/meetings/meeting?revision_id=revision");

  // Assert
  await waitFor(() => expect(currentPath()).toBe("/meetings/meeting?tab=transcript"));
});

test("closing the page with unsaved changes asks first", async () => {
  // Arrange
  const user = await startEditing();
  await correct(user);
  const closing = new Event("beforeunload", { cancelable: true });

  // Act
  window.dispatchEvent(closing);

  // Assert
  expect(closing.defaultPrevented).toBe(true);
});

test("closing the page without changes asks nothing", async () => {
  // Arrange
  await startEditing();
  const closing = new Event("beforeunload", { cancelable: true });

  // Act
  window.dispatchEvent(closing);

  // Assert
  expect(closing.defaultPrevented).toBe(false);
});

test("a saved replacement is offered for the glossary", async () => {
  // Act
  await saveReplacement();

  // Assert
  expect(await screen.findByRole("group", { name: "Glossary suggestions" })).toHaveTextContent(
    "You corrected 1 term.",
  );
});

test("a saved correction that only adds words offers nothing for the glossary", async () => {
  // Act
  await saveCorrection();
  await screen.findByRole("button", { name: "View original transcript" });

  // Assert
  expect(glossarySuggestions()).not.toBeInTheDocument();
});

test("Not now dismisses the glossary suggestions", async () => {
  // Arrange
  const user = await saveReplacement();

  // Act
  await user.click(await screen.findByRole("button", { name: "Not now" }));

  // Assert
  expect(glossarySuggestions()).not.toBeInTheDocument();
});

test("a reviewed replacement is added to the meeting's workspace with the meeting as its source", async () => {
  // Arrange
  const sent: unknown[] = [];
  server.use(
    http.post("/api/v1/workspaces/:workspaceId/glossary-terms", async ({ params, request }) => {
      sent.push({ workspace: params.workspaceId, body: await request.json() });
      return HttpResponse.json(termRead(), { status: 201 });
    }),
  );
  const user = await saveReplacement();

  // Act
  await user.click(await screen.findByRole("button", { name: "Review" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Add 1 term" }));

  // Assert
  await screen.findByText("Added 1 term to the glossary.");
  expect(sent).toEqual([
    {
      workspace: "workspace",
      body: {
        term: "what audio",
        preferred_form: "Whadio",
        description: "",
        source_meeting_id: "meeting",
      },
    },
  ]);
});

test("a later save without corrections keeps the waiting suggestions", async () => {
  // Act
  await saveTwice("We ship Whadio on Friday", "We ship Whadio on Friday in full");

  // Assert
  await waitFor(() => expect(glossarySuggestions()).toHaveTextContent("You corrected 1 term."));
});

test("corrections from two saves are suggested together", async () => {
  // Act
  await saveTwice("We ship Whadio on Friday", "We ship Whadio on Monday");

  // Assert
  await waitFor(() => expect(glossarySuggestions()).toHaveTextContent("You corrected 2 terms."));
});

test("a second correction of the same words is suggested from the words first heard", async () => {
  // Arrange
  const user = await saveTwice("We ship Whadoi on Friday", "We ship Whadio on Friday");

  // Act
  await user.click(screen.getByRole("button", { name: "Review" }));

  // Assert
  const dialog = await screen.findByRole("dialog");
  expect(
    within(dialog)
      .getAllByRole("textbox")
      .map((field) => field.getAttribute("value")),
  ).toEqual(["what audio", "Whadio"]);
});
