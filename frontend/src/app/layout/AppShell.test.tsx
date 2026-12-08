import { ThemeProvider } from "@mui/material/styles";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { stubViewportWidth } from "../testing";
import { theme } from "../theme";
import { AppShell } from "./AppShell";
import { ThemeToggle } from "./ThemeToggle";

function renderShell(width: number) {
  stubViewportWidth(width);
  render(
    <ThemeProvider theme={theme} defaultMode="system">
      <AppShell
        renderSidebar={(onNavigate) => (
          <>
            <ThemeToggle />
            <button type="button" onClick={onNavigate}>
              Meetings
            </button>
          </>
        )}
      >
        Page content
      </AppShell>
    </ThemeProvider>,
  );
}

async function openDrawer() {
  renderShell(390);
  await userEvent.click(screen.getByRole("button", { name: "Open navigation" }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test("small viewport hides the navigation until the menu button is pressed", () => {
  // Act
  renderShell(390);

  // Assert
  expect(screen.queryByRole("button", { name: "Meetings" })).not.toBeInTheDocument();
});

test("small viewport opens the navigation from the menu button", async () => {
  // Act
  await openDrawer();

  // Assert
  expect(screen.getByRole("button", { name: "Meetings" })).toBeVisible();
});

test("small viewport closes the navigation after navigating", async () => {
  // Arrange
  await openDrawer();

  // Act
  await userEvent.click(screen.getByRole("button", { name: "Meetings" }));

  // Assert
  await waitFor(() => expect(screen.queryByRole("button", { name: "Meetings" })).toBeNull());
});

test("small viewport closes the navigation on Escape", async () => {
  // Arrange
  await openDrawer();

  // Act
  await userEvent.keyboard("{Escape}");

  // Assert
  await waitFor(() => expect(screen.queryByRole("button", { name: "Meetings" })).toBeNull());
});

test("wide viewport shows the navigation without a menu button", () => {
  // Act
  renderShell(1440);

  // Assert
  expect(screen.queryByRole("button", { name: "Open navigation" })).not.toBeInTheDocument();
});

test("wide viewport keeps the navigation open", () => {
  // Act
  renderShell(1440);

  // Assert
  expect(screen.getByRole("button", { name: "Meetings" })).toBeVisible();
});

test("renders the page inside the main landmark", () => {
  // Act
  renderShell(1440);

  // Assert
  expect(screen.getByRole("main")).toHaveTextContent("Page content");
});

test("offers the light theme when the system theme is dark", async () => {
  // Arrange
  renderShell(1440);

  // Assert
  expect(await screen.findByRole("button", { name: "Switch to light theme" })).toBeVisible();
});

test("switches from the system theme to light and then dark", async () => {
  // Arrange
  renderShell(1440);

  // Act
  await userEvent.click(await screen.findByRole("button", { name: "Switch to light theme" }));
  await userEvent.click(await screen.findByRole("button", { name: "Switch to dark theme" }));

  // Assert
  expect(await screen.findByRole("button", { name: "Use system theme" })).toBeVisible();
});

test("returns to the system theme from dark mode", async () => {
  // Arrange
  localStorage.setItem("mui-mode", "dark");
  renderShell(1440);

  // Act
  await userEvent.click(await screen.findByRole("button", { name: "Use system theme" }));

  // Assert
  expect(localStorage.getItem("mui-mode")).toBe("system");
});
