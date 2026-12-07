import { screen, waitFor, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { expect, test } from "vitest";
import type { Schemas } from "@/shared/api/types";
import { errorBody, page, termRead } from "@/shared/testing/fixtures";
import { renderWithProviders } from "@/shared/testing/render";
import { http, server } from "@/shared/testing/server";
import { GlossaryPanel } from "./GlossaryPanel";

const OWN = termRead({
  id: "own",
  description: "Local LLM runtime",
  source_meeting_id: "meeting",
});
const OTHERS = termRead({
  id: "others",
  term: "Whadio",
  preferred_form: "Whadio",
  created_by_user_id: "someone-else",
});
const SECOND_PAGE = termRead({ id: "second", term: "Kubernetes", preferred_form: "Kubernetes" });
const TERMS_PATH = "/api/v1/workspaces/{workspace_id}/glossary-terms";
const TERM_PATH = "/api/v1/workspaces/{workspace_id}/glossary-terms/{term_id}";

type TermPage = ReturnType<typeof page<Schemas["TermRead"]>>;

function serveGlossary(answer?: (cursor: string | null) => TermPage) {
  let stored = [OWN, OTHERS];
  const sent: unknown[] = [];
  server.use(
    http.get(TERMS_PATH, ({ request, response }) =>
      response(200).json(
        answer ? answer(new URL(request.url).searchParams.get("cursor")) : page(stored),
      ),
    ),
    http.post(TERMS_PATH, async ({ request, response }) => {
      const body = await request.json();
      sent.push(body);
      const added = termRead({ ...body, id: "new", source_meeting_id: null });
      stored = [...stored, added];
      return response(201).json(added);
    }),
    http.patch(TERM_PATH, async ({ params, request, response }) => {
      const changes = await request.json();
      sent.push({ term: params.term_id, changes });
      stored = stored.map((item) =>
        item.id === params.term_id
          ? {
              ...item,
              term: changes.term ?? item.term,
              preferred_form: changes.preferred_form ?? item.preferred_form,
              description: changes.description ?? item.description,
            }
          : item,
      );
      return response(200).json(termRead({ id: params.term_id }));
    }),
    http.delete(TERM_PATH, ({ params, response }) => {
      sent.push({ removed: params.term_id });
      stored = stored.filter(({ id }) => id !== params.term_id);
      return response(204).empty();
    }),
  );
  return sent;
}

const renderPanel = (myRole: Schemas["Role"] = "member") =>
  renderWithProviders(
    <GlossaryPanel
      workspaceId="workspace"
      myRole={myRole}
      currentUserId="member"
      sourceLink={(meetingId) => <a href={`/meetings/${meetingId}`}>Source meeting</a>}
    />,
  );

const listed = async () => screen.findByRole("list", { name: "Glossary terms" });

const rowText = (row: HTMLElement) =>
  [".MuiListItemText-primary", ".MuiListItemText-secondary"].map(
    (part) => row.querySelector(part)?.textContent,
  );

const actionsIn = async () =>
  within(await listed())
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));

interface TermEntry {
  term?: string;
  spelling?: string;
  description?: string;
}

async function enter(user: UserEvent, { term, spelling, description }: TermEntry) {
  const dialog = await screen.findByRole("dialog");
  const fields = [
    ["Term", term],
    ["Spelling", spelling],
    ["Description", description],
  ] as const;
  for (const [name, value] of fields) {
    if (value === undefined) continue;
    const field = within(dialog).getByRole("textbox", { name });
    await user.clear(field);
    if (value) await user.type(field, value);
  }
  await user.click(within(dialog).getByRole("button", { name: /^(Add term|Save)$/ }));
}

async function addTerm(entry: TermEntry) {
  const { user } = renderPanel();
  await user.click(await screen.findByRole("button", { name: "Add term" }));
  await enter(user, entry);
}

async function editTerm(label: string, entry: TermEntry) {
  const { user } = renderPanel("owner");
  await user.click(await screen.findByRole("button", { name: `Edit ${label}` }));
  await enter(user, entry);
}

test("lists each term's spelling, what it is heard as and its description", async () => {
  // Arrange
  serveGlossary();

  // Act
  renderPanel();

  // Assert
  expect(
    within(await listed())
      .getAllByRole("listitem")
      .map(rowText),
  ).toEqual([
    ["Ollama", "Heard as Olama · Local LLM runtime · Source meeting"],
    ["Whadio", ""],
  ]);
});

test("a term from a transcript links to its meeting", async () => {
  // Arrange
  serveGlossary();

  // Act
  renderPanel();

  // Assert
  expect(await screen.findByRole("link", { name: "Source meeting" })).toHaveAttribute(
    "href",
    "/meetings/meeting",
  );
});

test("an empty glossary invites adding a term", async () => {
  // Arrange
  serveGlossary(() => page([]));

  // Act
  renderPanel();

  // Assert
  expect(await screen.findByText("No terms yet")).toBeInTheDocument();
});

test("a failed load shows the server's message", async () => {
  // Arrange
  server.use(
    http.get(TERMS_PATH, ({ response }) =>
      response(404).json(errorBody("NOT_FOUND", "Workspace not found")),
    ),
  );

  // Act
  renderPanel();

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("Workspace not found");
});

test("a Member can edit and remove only the terms they added", async () => {
  // Arrange
  serveGlossary();

  // Act
  renderPanel("member");

  // Assert
  expect(await actionsIn()).toEqual(["Edit Ollama", "Remove Ollama"]);
});

test.each(["owner", "moderator"] as const)("a %s can edit and remove every term", async (role) => {
  // Arrange
  serveGlossary();

  // Act
  renderPanel(role);

  // Assert
  expect(await actionsIn()).toEqual([
    "Edit Ollama",
    "Remove Ollama",
    "Edit Whadio",
    "Remove Whadio",
  ]);
});

test.for([
  [{ term: "Kubernetes" }, { term: "Kubernetes", preferred_form: "Kubernetes", description: "" }],
  [
    { term: "Kuber Netis", spelling: "Kubernetes", description: "Container platform" },
    { term: "Kuber Netis", preferred_form: "Kubernetes", description: "Container platform" },
  ],
] as const)("adding %o sends %o", async ([entry, body]) => {
  // Arrange
  const sent = serveGlossary();

  // Act
  await addTerm(entry);

  // Assert
  await screen.findByText("Term added.");
  expect(sent).toEqual([body]);
});

test("a blank term is refused without a request", async () => {
  // Arrange
  const sent = serveGlossary();

  // Act
  await addTerm({ term: "   " });

  // Assert
  await screen.findByText("Enter the term");
  expect(sent).toEqual([]);
});

test("a term already in the glossary is refused on its field", async () => {
  // Arrange
  serveGlossary();
  server.use(
    http.post(TERMS_PATH, ({ response }) =>
      response(409).json(errorBody("TERM_EXISTS", "Term exists")),
    ),
  );

  // Act
  await addTerm({ term: "ollama" });

  // Assert
  expect(await screen.findByText("This term is already in the glossary")).toBeInTheDocument();
});

test("renaming a term spelled as it is heard sends its new spelling too", async () => {
  // Arrange
  const sent = serveGlossary();

  // Act
  await editTerm("Whadio", { term: "Whadio app" });

  // Assert
  await screen.findByText("Term updated.");
  expect(sent).toEqual([
    {
      term: "others",
      changes: { term: "Whadio app", preferred_form: "Whadio app" },
    },
  ]);
});

test("an edit sends only the fields it changed", async () => {
  // Arrange
  const sent = serveGlossary();

  // Act
  await editTerm("Ollama", { description: "LLM runtime" });

  // Assert
  await screen.findByText("Term updated.");
  expect(sent).toEqual([{ term: "own", changes: { description: "LLM runtime" } }]);
});

test("an edit that changes nothing sends no request", async () => {
  // Arrange
  const sent = serveGlossary();

  // Act
  await editTerm("Ollama", {});
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  // Assert
  expect(sent).toEqual([]);
});

const spellings = async () =>
  within(await listed())
    .getAllByRole("listitem")
    .map((row) => rowText(row)[0]);

test("an added term appears in the list", async () => {
  // Arrange
  serveGlossary();

  // Act
  await addTerm({ term: "Kubernetes" });
  await screen.findByText("Kubernetes");

  // Assert
  expect(await spellings()).toEqual(["Ollama", "Whadio", "Kubernetes"]);
});

test("an edited term shows its new spelling in the list", async () => {
  // Arrange
  serveGlossary();

  // Act
  await editTerm("Whadio", { spelling: "Whadio app" });
  await screen.findByText("Whadio app");

  // Assert
  expect(await spellings()).toEqual(["Ollama", "Whadio app"]);
});

test("a removed term leaves the list", async () => {
  // Arrange
  serveGlossary();
  const { user } = renderPanel();

  // Act
  await user.click(await screen.findByRole("button", { name: "Remove Ollama" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(screen.queryByText("Heard as Olama", { exact: false })).toBeNull());

  // Assert
  expect(await spellings()).toEqual(["Whadio"]);
});

test("a term from the second page can be removed once confirmed", async () => {
  // Arrange
  const sent = serveGlossary((cursor) => (cursor ? page([SECOND_PAGE]) : page([OWN], "next")));
  const { user } = renderPanel("owner");

  // Act
  await user.click(await screen.findByRole("button", { name: "Load more terms" }));
  await user.click(await screen.findByRole("button", { name: "Remove Kubernetes" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));

  // Assert
  await screen.findByText("Term removed.");
  expect(sent).toEqual([{ removed: "second" }]);
});

test("a refused removal shows the server's message", async () => {
  // Arrange
  serveGlossary();
  server.use(
    http.delete(TERM_PATH, ({ response }) =>
      response(403).json(errorBody("INSUFFICIENT_ROLE", "Only its author can remove it")),
    ),
  );
  const { user } = renderPanel();

  // Act
  await user.click(await screen.findByRole("button", { name: "Remove Ollama" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("Only its author can remove it");
});
