import { screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { expect, test, vi } from "vitest";
import type { Schemas } from "@/shared/api/types";
import { errorBody, termRead } from "@/shared/testing/fixtures";
import { renderWithProviders } from "@/shared/testing/render";
import { http, server } from "@/shared/testing/server";
import { GlossarySuggestions, type SuggestedTerm } from "./GlossarySuggestions";

const SUGGESTIONS = [
  { heard: "Olama", corrected: "Ollama" },
  { heard: "Kuber Netis", corrected: "Kubernetes" },
];

function serveAdds(refuse: string | null = null) {
  const sent: Schemas["TermInput"][] = [];
  server.use(
    http.post("/api/v1/workspaces/{workspace_id}/glossary-terms", async ({ request, response }) => {
      const body = await request.json();
      if (body.term === refuse) return response(409).json(errorBody("TERM_EXISTS", "Exists"));
      sent.push(body);
      return response(201).json(termRead({ term: body.term }));
    }),
  );
  return sent;
}

function renderSuggestions(suggestions = SUGGESTIONS) {
  const onRemaining = vi.fn();
  const rendered = renderWithProviders(
    <GlossarySuggestions
      workspaceId="workspace"
      meetingId="meeting"
      suggestions={suggestions}
      onRemaining={onRemaining}
    />,
  );
  return { ...rendered, onRemaining };
}

async function review() {
  const rendered = renderSuggestions();
  await rendered.user.click(screen.getByRole("button", { name: "Review" }));
  return { ...rendered, dialog: await screen.findByRole("dialog") };
}

const addButton = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: /^Add \d+ terms?$/ });

test("the banner counts the corrections", () => {
  // Act
  renderSuggestions();

  // Assert
  expect(screen.getByRole("group", { name: "Glossary suggestions" })).toHaveTextContent(
    "You corrected 2 terms. Add them to the glossary?",
  );
});

test("Not now dismisses the suggestions", async () => {
  // Arrange
  const { user, onRemaining } = renderSuggestions();

  // Act
  await user.click(screen.getByRole("button", { name: "Not now" }));

  // Assert
  expect(onRemaining).toHaveBeenCalledWith([]);
});

test("each correction is added with the meeting as its source", async () => {
  // Arrange
  const sent = serveAdds();
  const { user, dialog } = await review();

  // Act
  await user.click(addButton(dialog));

  // Assert
  await screen.findByText("Added 2 terms to the glossary.");
  expect(sent).toEqual([
    { term: "Olama", preferred_form: "Ollama", description: "", source_meeting_id: "meeting" },
    {
      term: "Kuber Netis",
      preferred_form: "Kubernetes",
      description: "",
      source_meeting_id: "meeting",
    },
  ]);
});

test("adding every correction dismisses the suggestions", async () => {
  // Arrange
  serveAdds();
  const { user, dialog, onRemaining } = await review();

  // Act
  await user.click(addButton(dialog));
  await screen.findByText("Added 2 terms to the glossary.");

  // Assert
  expect(onRemaining).toHaveBeenCalledWith([]);
});

test("an unchecked correction is not added", async () => {
  // Arrange
  const sent = serveAdds();
  const { user, dialog } = await review();

  // Act
  await user.click(within(dialog).getByRole("checkbox", { name: "Add correction 2" }));
  await user.click(addButton(dialog));

  // Assert
  await screen.findByText("Added 1 term to the glossary.");
  expect(sent.map(({ term }) => term)).toEqual(["Olama"]);
});

test("an edited correction is added as edited", async () => {
  // Arrange
  const sent = serveAdds();
  const { user, dialog } = await review();
  const [term] = within(dialog).getAllByRole("textbox", { name: "Term" });
  if (!term) throw new Error("No term field");

  // Act
  await user.clear(term);
  await user.type(term, "O lama");
  await user.click(addButton(dialog));

  // Assert
  await screen.findByText("Added 2 terms to the glossary.");
  expect(sent[0]?.term).toBe("O lama");
});

test("a blank spelling is refused without a request", async () => {
  // Arrange
  const sent = serveAdds();
  const { user, dialog } = await review();
  const [spelling] = within(dialog).getAllByRole("textbox", { name: "Spelling" });
  if (!spelling) throw new Error("No spelling field");

  // Act
  await user.clear(spelling);
  await user.click(addButton(dialog));

  // Assert
  await within(dialog).findByText("Enter the spelling");
  expect(sent).toEqual([]);
});

test("a correction already in the glossary stays in the dialog with a note", async () => {
  // Arrange
  serveAdds("Olama");
  const { user, dialog } = await review();

  // Act
  await user.click(addButton(dialog));

  // Assert
  expect(await within(dialog).findByText("Already in the glossary")).toBeInTheDocument();
});

test("editing a refused term clears its note", async () => {
  // Arrange
  serveAdds("Olama");
  const { user, dialog } = await review();
  await user.click(addButton(dialog));
  await within(dialog).findByText("Already in the glossary");

  // Act
  await user.type(within(dialog).getByRole("textbox", { name: "Term" }), "s");

  // Assert
  expect(within(dialog).queryByText("Already in the glossary")).not.toBeInTheDocument();
});

test("the other corrections are added when one is already in the glossary", async () => {
  // Arrange
  const sent = serveAdds("Olama");
  const { user, dialog } = await review();

  // Act
  await user.click(addButton(dialog));

  // Assert
  await screen.findByText("Added 1 term to the glossary.");
  expect(sent.map(({ term }) => term)).toEqual(["Kuber Netis"]);
});

test("only the refused corrections stay in the dialog", async () => {
  // Arrange
  serveAdds("Kuber Netis");
  const { user, dialog } = await review();

  // Act
  await user.click(addButton(dialog));
  await within(dialog).findByText("Already in the glossary");

  // Assert
  expect(
    within(dialog)
      .getAllByRole("textbox", { name: "Term" })
      .map((field) => field.getAttribute("value")),
  ).toEqual(["Kuber Netis"]);
});

test("a refused correction is all that stays suggested", async () => {
  // Arrange
  serveAdds("Olama");
  const { user, dialog, onRemaining } = await review();

  // Act
  await user.click(addButton(dialog));
  await within(dialog).findByText("Already in the glossary");

  // Assert
  expect(onRemaining).toHaveBeenLastCalledWith([{ heard: "Olama", corrected: "Ollama" }]);
});

test("an unchecked correction too long to add does not stop the others", async () => {
  // Arrange
  const sent = serveAdds();
  const { user, dialog } = await review();
  const spelling = within(dialog).getAllByRole("textbox", { name: "Spelling" })[1];
  if (!spelling) throw new Error("No second spelling field");
  await user.clear(spelling);
  await user.click(spelling);
  await user.paste("x".repeat(201));

  // Act
  await user.click(within(dialog).getByRole("checkbox", { name: "Add correction 2" }));
  await user.click(addButton(dialog));

  // Assert
  await screen.findByText("Added 1 term to the glossary.");
  expect(sent.map(({ term }) => term)).toEqual(["Olama"]);
});

test("a refused correction stays suggested as edited, with the rest of its suggestion", async () => {
  // Arrange
  serveAdds("O lama");
  const onRemaining = vi.fn();
  const { user } = renderWithProviders(
    <GlossarySuggestions
      workspaceId="workspace"
      meetingId="meeting"
      suggestions={[{ segmentId: "one", heard: "Olama", corrected: "Ollama" }]}
      onRemaining={onRemaining}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Review" }));
  const dialog = await screen.findByRole("dialog");
  const term = within(dialog).getByRole("textbox", { name: "Term" });

  // Act
  await user.clear(term);
  await user.type(term, "O lama");
  await user.click(addButton(dialog));
  await within(dialog).findByText("Already in the glossary");

  // Assert
  expect(onRemaining).toHaveBeenLastCalledWith([
    { segmentId: "one", heard: "O lama", corrected: "Ollama" },
  ]);
});

function PageWithSuggestions({ onRemaining }: { onRemaining: (left: SuggestedTerm[]) => void }) {
  const [waiting, setWaiting] = useState(SUGGESTIONS);
  return (
    <GlossarySuggestions
      workspaceId="workspace"
      meetingId="meeting"
      suggestions={waiting}
      onRemaining={(left) => {
        setWaiting(left);
        onRemaining(left);
      }}
    />
  );
}

test("a correction refused twice stays suggested", async () => {
  // Arrange
  serveAdds("Kuber Netis");
  const onRemaining = vi.fn();
  const { user } = renderWithProviders(<PageWithSuggestions onRemaining={onRemaining} />);
  await user.click(screen.getByRole("button", { name: "Review" }));
  const dialog = await screen.findByRole("dialog");
  await user.click(addButton(dialog));
  await within(dialog).findByText("Already in the glossary");

  // Act
  await user.click(addButton(dialog));
  await waitFor(() => expect(onRemaining).toHaveBeenCalledTimes(2));

  // Assert
  expect(onRemaining).toHaveBeenLastCalledWith([{ heard: "Kuber Netis", corrected: "Kubernetes" }]);
});
