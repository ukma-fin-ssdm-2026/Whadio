import { ThemeProvider } from "@mui/material/styles";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, test } from "vitest";
import { stubViewportWidth } from "../testing";
import { theme } from "../theme";
import { ThemeToggle } from "./ThemeToggle";

function renderToggle() {
  stubViewportWidth(1440);
  return render(
    <ThemeProvider theme={theme} defaultMode="system">
      <ThemeToggle />
    </ThemeProvider>,
  );
}

afterEach(() => {
  localStorage.clear();
});

test("offers the light theme first", async () => {
  // Arrange
  renderToggle();

  // Assert
  expect(await screen.findByRole("button", { name: "Switch to light theme" })).toBeVisible();
});

test("cycles from the system theme through light and dark back to system", async () => {
  // Arrange
  renderToggle();

  // Act
  await userEvent.click(await screen.findByRole("button", { name: "Switch to light theme" }));
  await userEvent.click(await screen.findByRole("button", { name: "Switch to dark theme" }));
  await userEvent.click(await screen.findByRole("button", { name: "Use system theme" }));

  // Assert
  expect(localStorage.getItem("mui-mode")).toBe("system");
});

test("cycles from dark mode through system back to light", async () => {
  // Arrange
  localStorage.setItem("mui-mode", "dark");
  renderToggle();

  // Act
  await userEvent.click(await screen.findByRole("button", { name: "Use system theme" }));
  await userEvent.click(await screen.findByRole("button", { name: "Switch to light theme" }));

  // Assert
  expect(localStorage.getItem("mui-mode")).toBe("light");
});
