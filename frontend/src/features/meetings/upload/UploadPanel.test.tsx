import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { afterEach, expect, test, vi } from "vitest";
import { errorBody, meetingRead } from "@/shared/testing/fixtures";
import { renderWithProviders } from "@/shared/testing/render";
import { http, server } from "@/shared/testing/server";
import { UploadPanel } from "./UploadPanel";

const RECORDING = new File(["RIFF"], "standup.wav", { type: "audio/wav" });

afterEach(() => {
  vi.restoreAllMocks();
});

async function openDialog(onUploaded: (id: string) => void = () => {}) {
  const view = renderWithProviders(
    <UploadPanel
      workspaceId="workspace"
      renderPresetField={() => <p>Preset slot</p>}
      onUploaded={onUploaded}
    />,
  );
  await view.user.click(screen.getByRole("button", { name: "Upload" }));
  return view;
}

async function submitRecording(onUploaded?: (id: string) => void) {
  const { user } = await openDialog(onUploaded);
  const input = document.querySelector("input[type=file]");
  if (!(input instanceof HTMLInputElement)) throw new Error("The dialog has no file input.");
  await user.upload(input, RECORDING);
  await user.click(screen.getByRole("button", { name: "Queue processing" }));
  return { user };
}

function serveCreated() {
  server.use(
    http.post("/api/v1/workspaces/{workspace_id}/meetings", ({ response }) =>
      response(201).json(meetingRead({ id: "created" })),
    ),
  );
}

function controlUploadEvents(
  progress: ProgressEventInit = { lengthComputable: true, loaded: 55, total: 220 },
) {
  let request: XMLHttpRequest | undefined;
  vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
    request = this;
    setTimeout(() => {
      this.upload.dispatchEvent(new ProgressEvent("progress", progress));
    }, 0);
  });
  return {
    bodySent() {
      if (!request) throw new Error("The upload request was not sent.");
      request.upload.dispatchEvent(new ProgressEvent("load"));
    },
    finish() {
      if (!request) throw new Error("The upload request was not sent.");
      Object.defineProperties(request, {
        status: { configurable: true, value: 201 },
        response: { configurable: true, value: { id: "created" } },
      });
      request.dispatchEvent(new ProgressEvent("load"));
    },
  };
}

test("the dialog shows the preset the app supplies", async () => {
  // Act
  await openDialog();

  // Assert
  expect(screen.getByText("Preset slot")).toBeInTheDocument();
});

test("submitting without a file asks for one", async () => {
  // Arrange
  const { user } = await openDialog();

  // Act
  await user.click(screen.getByRole("button", { name: "Queue processing" }));

  // Assert
  expect(screen.getByRole("alert")).toHaveTextContent("Select an audio or video file.");
});

test("a finished upload opens the new meeting", async () => {
  // Arrange
  serveCreated();
  const onUploaded = vi.fn();

  // Act
  await submitRecording(onUploaded);

  // Assert
  await waitFor(() => expect(onUploaded).toHaveBeenCalledExactlyOnceWith("created"));
});

test("a finished upload closes the dialog", async () => {
  // Arrange
  serveCreated();

  // Act
  await submitRecording();

  // Assert
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

test("an upload reports its percentage and waits for the server after sending the file", async () => {
  // Arrange
  const request = controlUploadEvents();
  const { user } = await openDialog();
  const input = document.querySelector("input[type=file]");
  if (!(input instanceof HTMLInputElement)) throw new Error("The dialog has no file input.");
  await user.upload(input, RECORDING);

  // Act
  await user.click(screen.getByRole("button", { name: "Queue processing" }));

  // Assert
  expect(await screen.findByText("25%")).toBeInTheDocument();
  expect(screen.getByRole("progressbar", { name: "Upload progress" })).toHaveAttribute(
    "aria-valuenow",
    "25",
  );

  // Act
  request.bodySent();

  // Assert
  expect(await screen.findByText("Upload sent; waiting for the server...")).toBeInTheDocument();

  // Act
  request.finish();

  // Assert
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

test("an upload with an unknown size uses indeterminate progress", async () => {
  // Arrange
  const request = controlUploadEvents({ lengthComputable: false, loaded: 55, total: 220 });
  const { user } = await openDialog();
  const input = document.querySelector("input[type=file]");
  if (!(input instanceof HTMLInputElement)) throw new Error("The dialog has no file input.");
  await user.upload(input, RECORDING);

  // Act
  await user.click(screen.getByRole("button", { name: "Queue processing" }));

  // Assert
  const progress = await screen.findByRole("progressbar", { name: "Upload progress" });
  expect(progress).not.toHaveAttribute("aria-valuenow");
  expect(screen.queryByText(/%/)).not.toBeInTheDocument();

  // Act
  request.finish();

  // Assert
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

test("a network error shows its message and allows another upload", async () => {
  // Arrange
  let attempts = 0;
  server.use(
    http.post("/api/v1/workspaces/{workspace_id}/meetings", ({ response }) => {
      attempts += 1;
      return attempts === 1
        ? HttpResponse.error()
        : response(201).json(meetingRead({ id: "created" }));
    }),
  );
  const { user } = await openDialog();
  const input = document.querySelector("input[type=file]");
  if (!(input instanceof HTMLInputElement)) throw new Error("The dialog has no file input.");
  await user.upload(input, RECORDING);

  // Act
  await user.click(screen.getByRole("button", { name: "Queue processing" }));

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not reach the server");

  // Act
  await user.click(screen.getByRole("button", { name: "Queue processing" }));

  // Assert
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

test.for(["Close", "Escape"] as const)(
  "closing with %s keeps the upload running",
  async (close) => {
    // Arrange
    const request = controlUploadEvents();
    const onUploaded = vi.fn();
    const { user } = await openDialog(onUploaded);
    const input = document.querySelector("input[type=file]");
    if (!(input instanceof HTMLInputElement)) throw new Error("The dialog has no file input.");
    await user.upload(input, RECORDING);
    await user.click(screen.getByRole("button", { name: "Queue processing" }));
    await screen.findByRole("progressbar", { name: "Upload progress" });

    // Act
    if (close === "Close") {
      await user.click(screen.getByRole("button", { name: "Close" }));
    } else {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    }

    // Assert
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    request.bodySent();
    request.finish();
    await waitFor(() => expect(onUploaded).toHaveBeenCalledExactlyOnceWith("created"));
  },
);

test("a refused upload shows the server's message", async () => {
  // Arrange
  server.use(
    http.post("/api/v1/workspaces/{workspace_id}/meetings", ({ response }) =>
      response(415).json(errorBody("UNSUPPORTED_MEDIA_TYPE", "Not a recording")),
    ),
  );

  // Act
  await submitRecording();

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("Not a recording");
});

test("a refused upload keeps the dialog open", async () => {
  // Arrange
  server.use(
    http.post("/api/v1/workspaces/{workspace_id}/meetings", ({ response }) =>
      response(415).json(errorBody("UNSUPPORTED_MEDIA_TYPE", "Not a recording")),
    ),
  );
  await submitRecording();

  // Act
  await screen.findByRole("alert");

  // Assert
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});
