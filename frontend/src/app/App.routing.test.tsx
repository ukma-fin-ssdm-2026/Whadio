import { createLazyFileRoute, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, test, vi } from "vitest";
import { POLL_INTERVAL_MS } from "@/features/meetings/api/meetings";
import { workspaceQueries } from "@/features/workspaces/api/workspaces";
import { Route as HomeRoute } from "@/routes/_authed/index";
import { deferred } from "@/shared/testing/deferred";
import {
  errorBody,
  meetingRead,
  meetingSummary,
  memberRead,
  page,
  termRead,
  workspaceRead,
  workspaceSummary,
} from "@/shared/testing/fixtures";
import { server } from "@/shared/testing/server";
import { App } from "./App";
import { createApp } from "./create-app";
import { AppProviders } from "./providers";
import {
  CURRENT_WORDING,
  LINKED_TITLE,
  ORIGINAL_WORDING,
  serveApi,
  signIn,
  stubViewportWidth,
} from "./testing";

const SIGN_IN_FORM = /^Email/;
const MEETING_LINK = "/meetings/meeting";
const REVISION_LINK = `${MEETING_LINK}?revision_id=original`;
const RETRIES_MS = 4_000;
const SESSION_REFUSED = /did not accept the session/;
const SIGN_IN_REQUIRED = errorBody("UNAUTHENTICATED", "Sign in required");
const LIST_ROW = /Weekly sync/;
const HOME_LAZY = HomeRoute.lazyFn;
let resetHomeRoute: () => void = () => undefined;

const expired = () => HttpResponse.json(SIGN_IN_REQUIRED, { status: 401 });

const currentPath = () => window.location.pathname + window.location.search;
const returnTarget = () => new URLSearchParams(window.location.search).get("redirect");

function open(path: string, signedIn = true, basepath?: string) {
  window.history.replaceState(null, "", path);
  const traffic = serveApi(signedIn);
  render(<App basepath={basepath} />);
  return { traffic, user: userEvent.setup() };
}

function openWithInternals(
  path: string,
  serve: () => void,
  configure: (app: ReturnType<typeof createApp>) => void = () => undefined,
) {
  window.history.replaceState(null, "", path);
  serveApi(true);
  serve();
  const app = createApp();
  configure(app);
  render(
    <AppProviders queryClient={app.queryClient}>
      <RouterProvider router={app.router} />
    </AppProviders>,
  );
  return { ...app, user: userEvent.setup() };
}

function serveWorkspaceMeetings() {
  server.use(
    http.get("/api/v1/workspaces/workspace/meetings", () =>
      HttpResponse.json(page([meetingSummary()])),
    ),
  );
}

afterEach(() => {
  resetHomeRoute();
  resetHomeRoute = () => undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a signed-out visit", () => {
  test("asks who is signed in only once", async () => {
    // Act
    const { traffic } = open(MEETING_LINK, false);
    await screen.findByLabelText(SIGN_IN_FORM);

    // Assert
    expect(traffic.requests.filter((request) => request.includes("/users/me"))).toHaveLength(1);
  });

  test("leaves no entry for Back to bounce on", async () => {
    // Arrange
    const entries = window.history.length;

    // Act
    open(MEETING_LINK, false);
    await screen.findByLabelText(SIGN_IN_FORM);

    // Assert
    expect(window.history.length).toBe(entries);
  });

  test("shows no error on the form", async () => {
    // Act
    open(MEETING_LINK, false);
    await screen.findByLabelText(SIGN_IN_FORM);

    // Assert
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("to Home needs no way back", async () => {
    // Act
    open("/", false);
    await screen.findByLabelText(SIGN_IN_FORM);

    // Assert
    expect(currentPath()).toBe("/sign-in");
  });
});

describe("the sign-in page", () => {
  test("sends a signed-in visitor to the target", async () => {
    // Act
    open(`/sign-in?redirect=${encodeURIComponent(MEETING_LINK)}`);

    // Assert
    await waitFor(() => expect(currentPath()).toBe(MEETING_LINK));
  });

  test("sends a signed-in visitor without a target Home", async () => {
    // Act
    open("/sign-in");

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/"));
  });

  test.for([
    ["an absolute URL", "https://evil.example/"],
    ["a protocol-relative URL", "//evil.example/"],
    ["a backslash trick", "/\\evil.example"],
    ["a script URL", "javascript:alert(1)"],
  ])("sends a signed-in visitor Home instead of to %s", async ([, target]) => {
    // Act
    open(`/sign-in?redirect=${encodeURIComponent(target ?? "")}`);

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/"));
  });

  test.for([
    ["an absolute URL", "https://evil.example/"],
    ["a protocol-relative URL", "//evil.example/"],
    ["a backslash trick", "/\\evil.example"],
    ["a script URL", "javascript:alert(1)"],
  ])("goes Home after signing in instead of to %s", async ([, target]) => {
    // Arrange
    const { user } = open(`/sign-in?redirect=${encodeURIComponent(target ?? "")}`, false);

    // Act
    await signIn(user);

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/"));
  });

  test("shows a spinner while the session is being checked", async () => {
    // Arrange
    window.history.replaceState(null, "", "/");
    serveApi(true);
    server.use(http.get("/api/v1/users/me", () => new Promise<Response>(() => {})));

    // Act
    render(<App />);

    // Assert
    expect(await screen.findByRole("progressbar", { name: "Loading" })).toBeInTheDocument();
  });

  test("still opens when the check of the session fails", async () => {
    // Arrange
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", "/sign-in");
    serveApi(false);
    server.use(
      http.get("/api/v1/users/me", () =>
        HttpResponse.json(errorBody("INTERNAL_ERROR", "Unexpected"), { status: 500 }),
      ),
    );

    // Act
    render(<App />);
    await act(() => vi.advanceTimersByTimeAsync(RETRIES_MS));

    // Assert
    expect(await screen.findByLabelText(SIGN_IN_FORM)).toBeInTheDocument();
  });
});

describe("a session that ends", () => {
  async function expireWhilePolling() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", REVISION_LINK);
    serveApi(true);
    const live = { ended: false, reads: 0 };
    server.use(
      http.get("/api/v1/meetings/meeting", () => {
        live.reads += 1;
        return live.ended
          ? expired()
          : HttpResponse.json(meetingRead({ processing_state: "processing" }));
      }),
    );
    render(<App />);
    await screen.findByRole("tab", { selected: true });
    live.ended = true;
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    await screen.findByLabelText(SIGN_IN_FORM);
    return live;
  }

  test("returns to sign-in carrying the page", async () => {
    // Act
    await expireWhilePolling();

    // Assert
    expect(returnTarget()).toBe(REVISION_LINK);
  });

  test("shows no error on the form", async () => {
    // Act
    await expireWhilePolling();

    // Assert
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("reads the page no more after the refused poll", async () => {
    // Act
    const { reads } = await expireWhilePolling();

    // Assert
    expect(reads).toBe(2);
  });

  test("keeps no way back to the page in the history", async () => {
    // Arrange
    const entries = window.history.length;

    // Act
    await expireWhilePolling();

    // Assert
    expect(window.history.length).toBe(entries);
  });
});

describe("a 401 straight after signing in", () => {
  async function signInToRefusedSession() {
    const { user } = open("/", false);
    server.use(http.get("/api/v1/workspaces", expired));
    await signIn(user);
  }

  test("says so on the form", async () => {
    // Act
    await signInToRefusedSession();

    // Assert
    expect(await screen.findByRole("alert")).toHaveTextContent(SESSION_REFUSED);
  });

  test("does not outlive the next good sign-in", async () => {
    // Arrange
    await signInToRefusedSession();
    await screen.findByRole("alert");
    const user = userEvent.setup();
    server.resetHandlers();
    serveApi(true);

    // Act
    await signIn(user);

    // Assert
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});

test("a 401 after the first data loaded says nothing on the form", async () => {
  // Arrange
  const { user } = open("/", false);
  server.use(http.get("/api/v1/workspaces/workspace/meetings", expired));

  // Act
  await signIn(user);
  await screen.findByLabelText(SIGN_IN_FORM);

  // Assert
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

describe("signing out", () => {
  async function signOut(status: number) {
    stubViewportWidth(1440);
    const { traffic, user } = open(MEETING_LINK);
    server.use(http.delete("/api/v1/sessions/current", () => new HttpResponse(null, { status })));
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByLabelText(SIGN_IN_FORM);
    return traffic;
  }

  test("carries no way back", async () => {
    // Act
    await signOut(204);

    // Assert
    expect(currentPath()).toBe("/sign-in");
  });

  test("reaches the form even when the server refuses", async () => {
    // Act
    await signOut(503);

    // Assert
    expect(currentPath()).toBe("/sign-in");
  });

  test("shows no error on the form", async () => {
    // Act
    await signOut(204);

    // Assert
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("a first load that fails without a 401", () => {
  function failSession() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", REVISION_LINK);
    serveApi(true);
    server.use(
      http.get("/api/v1/users/me", () =>
        HttpResponse.json(errorBody("INTERNAL_ERROR", "Unexpected server error"), {
          status: 500,
        }),
      ),
    );
    render(<App />);
  }

  test("says why", async () => {
    // Act
    failSession();
    await act(() => vi.advanceTimersByTimeAsync(RETRIES_MS));

    // Assert
    expect(await screen.findByRole("alert")).toHaveTextContent("Unexpected server error");
  });

  test("keeps the address", async () => {
    // Act
    failSession();
    await act(() => vi.advanceTimersByTimeAsync(RETRIES_MS));
    await screen.findByRole("alert");

    // Assert
    expect(currentPath()).toBe(REVISION_LINK);
  });

  test("does not read as signed out", async () => {
    // Act
    failSession();
    await act(() => vi.advanceTimersByTimeAsync(RETRIES_MS));
    await screen.findByRole("alert");

    // Assert
    expect(screen.queryByLabelText(SIGN_IN_FORM)).not.toBeInTheDocument();
  });
});

test("a failed workspace list keeps the address", async () => {
  // Arrange
  window.history.replaceState(null, "", MEETING_LINK);
  serveApi(true);
  server.use(
    http.get("/api/v1/workspaces", () =>
      HttpResponse.json(errorBody("INSUFFICIENT_ROLE", "Not allowed here"), { status: 403 }),
    ),
  );

  // Act
  render(<App />);
  await screen.findByRole("alert");

  // Assert
  expect(currentPath()).toBe(MEETING_LINK);
});

describe("share links", () => {
  const SHARE_ID = "11111111-1111-4111-8111-111111111111";
  const SHARE_LINK = `/shares/${SHARE_ID}#token=shared-secret`;

  test("a signed-out recipient is asked to sign in", async () => {
    // Act
    open(SHARE_LINK, false);

    // Assert
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });

  test("a recipient signs in on the share page and requests access", async () => {
    // Arrange
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/v1/shares/:shareId/access-requests", async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(
          {
            id: "request",
            requester_user_id: "member",
            name: "Demo Member",
            email: "member@example.com",
            status: "pending",
          },
          { status: 201 },
        );
      }),
    );
    const { user } = open(SHARE_LINK, false);
    await user.click(await screen.findByRole("button", { name: "Sign in" }));
    await signIn(user);

    // Act
    await user.click(await screen.findByRole("button", { name: "Request access" }));

    // Assert
    await waitFor(() => expect(bodies).toEqual([{ token: "shared-secret" }]));
  });

  test("the sign-in form on a share link offers no registration", async () => {
    // Arrange
    const { user } = open(SHARE_LINK, false);

    // Act
    await user.click(await screen.findByRole("button", { name: "Sign in" }));
    await screen.findByLabelText(SIGN_IN_FORM);

    // Assert
    expect(screen.queryByText(/create account|register|sign up/i)).not.toBeInTheDocument();
  });

  test("a refused request brings the sign-in form back", async () => {
    // Arrange
    server.use(http.post("/api/v1/shares/:shareId/access-requests", expired));
    const { user } = open(SHARE_LINK);

    // Act
    await user.click(await screen.findByRole("button", { name: "Request access" }));

    // Assert
    expect(await screen.findByLabelText(SIGN_IN_FORM)).toBeInTheDocument();
  });

  test("switching account signs the current one out", async () => {
    // Arrange
    let signedOut = false;
    server.use(
      http.delete("/api/v1/sessions/current", () => {
        signedOut = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = open(SHARE_LINK);

    // Act
    await user.click(await screen.findByRole("button", { name: "Use a different account" }));
    await screen.findByLabelText(SIGN_IN_FORM);

    // Assert
    expect(signedOut).toBe(true);
  });

  test("switching account shows the sign-in form", async () => {
    // Arrange
    server.use(
      http.delete("/api/v1/sessions/current", () => new HttpResponse(null, { status: 204 })),
    );
    const { user } = open(SHARE_LINK);

    // Act
    await user.click(await screen.findByRole("button", { name: "Use a different account" }));

    // Assert
    expect(await screen.findByLabelText(SIGN_IN_FORM)).toBeInTheDocument();
  });

  test("a bound recipient opens the shared meeting", async () => {
    // Arrange
    server.use(
      http.post("/api/v1/shares/:shareId/access-requests", () =>
        HttpResponse.json(errorBody("ALREADY_HAS_ACCESS", "You already have access"), {
          status: 409,
        }),
      ),
      http.get("/api/v1/users/me/shares", () =>
        HttpResponse.json(
          page([
            {
              id: SHARE_ID,
              redact_speaker_names: false,
              recipient_user_id: "member",
              revoked_at: null,
              created_at: "2026-11-10T09:00:00Z",
            },
          ]),
        ),
      ),
    );
    const { user } = open(SHARE_LINK);
    await user.click(await screen.findByRole("button", { name: "Request access" }));

    // Act
    await user.click(await screen.findByRole("button", { name: "Open the shared meeting" }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe(`/shared/${SHARE_ID}`));
  });

  test("Requests in the share dialog opens that share's requests page", async () => {
    // Arrange
    server.use(
      http.get("/api/v1/meetings/meeting/shares", () =>
        HttpResponse.json(
          page([
            {
              id: SHARE_ID,
              redact_speaker_names: false,
              recipient_user_id: null,
              revoked_at: null,
              created_at: "2026-11-10T09:00:00Z",
            },
          ]),
        ),
      ),
      http.get(`/api/v1/shares/${SHARE_ID}/access-requests`, () => HttpResponse.json(page([]))),
    );
    const { user } = open(MEETING_LINK);
    await user.click(await screen.findByRole("button", { name: "Meeting actions" }));
    await user.click(screen.getByRole("menuitem", { name: /Share/ }));

    // Act
    await user.click(await screen.findByRole("button", { name: /^Requests for share/ }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe(`/shares/${SHARE_ID}/access-requests`));
  });

  test("a share link shows no token", async () => {
    // Act
    open(SHARE_LINK, false);
    await screen.findByRole("heading", { name: "A meeting was shared with you" });

    // Assert
    expect(document.body).not.toHaveTextContent("shared-secret");
  });

  test("the emailed requests link opens the requests page when signed in", async () => {
    // Arrange
    server.use(http.get("/api/v1/shares/share/access-requests", () => HttpResponse.json(page([]))));

    // Act
    open("/shares/share/access-requests");

    // Assert
    expect(await screen.findByRole("heading", { name: "Access requests" })).toBeInTheDocument();
  });

  test("the emailed requests link asks a signed-out creator to sign in", async () => {
    // Act
    open("/shares/share/access-requests", false);

    // Assert
    await waitFor(() =>
      expect(currentPath()).toBe("/sign-in?redirect=%2Fshares%2Fshare%2Faccess-requests"),
    );
  });
});

describe("the not-found page", () => {
  test("shows no token from the link", async () => {
    // Act
    open("/invitations/invitation#token=emailed-secret", false);
    await screen.findByRole("heading", { name: "Invitation unavailable" });

    // Assert
    expect(document.body).not.toHaveTextContent("emailed-secret");
  });

  test("offers a way Home", async () => {
    // Act
    open("/nowhere");

    // Assert
    expect(await screen.findByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
  });

  test.for([
    "/workspaces/not-mine",
    "/workspaces/not-mine/settings",
    "/workspaces/not-mine/members",
    "/workspaces/not-mine/glossary",
  ])("answers %s, a workspace the user is not in", async (path) => {
    // Act
    open(path);

    // Assert
    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeInTheDocument();
  });
});

test("the library has its own address", async () => {
  // Act
  open("/meetings");

  // Assert
  expect(await screen.findByRole("heading", { name: "Meetings" })).toBeInTheDocument();
});

test("a visit with a session names the user from the server", async () => {
  // Arrange
  stubViewportWidth(1440);

  // Act
  const { traffic } = open("/");

  // Assert
  expect(await screen.findByText("Demo Member")).toBeInTheDocument();
  expect(traffic.signIns).toHaveLength(0);
});

test("Home with no workspaces opens", async () => {
  // Arrange
  window.history.replaceState(null, "", "/");
  serveApi(true);
  server.use(http.get("/api/v1/workspaces", () => HttpResponse.json(page([]))));

  // Act
  render(<App />);

  // Assert
  expect(await screen.findByRole("heading", { name: "Workspaces" })).toBeInTheDocument();
});

test("a created workspace appears and opens with an empty meeting list", async () => {
  // Arrange
  const created = workspaceRead({ id: "research", name: "Research Team", member_count: 1 });
  server.use(
    http.post("/api/v1/workspaces", () => HttpResponse.json(created, { status: 201 })),
    http.get("/api/v1/workspaces/research/meetings", () => HttpResponse.json(page([]))),
    http.get("/api/v1/workspaces/research/folders", () => HttpResponse.json(page([]))),
  );
  const { user } = open("/");
  await user.click(await screen.findByRole("button", { name: "Create workspace" }));
  await user.type(screen.getByLabelText(/^Workspace name/), "Research Team");

  // Act
  await user.click(screen.getByRole("button", { name: /^Create$/ }));

  // Assert
  await waitFor(() => expect(currentPath()).toBe("/workspaces/research"));
  expect(await screen.findByRole("heading", { name: "Research Team" })).toBeInTheDocument();
  expect(await screen.findByText("No meetings yet")).toBeInTheDocument();
});

describe("a workspace page", () => {
  test("names the role above the title", async () => {
    // Act
    open("/workspaces/workspace");

    // Assert
    expect(await screen.findByText("Owner workspace")).toBeInTheDocument();
  });

  test.for([
    ["Workspace settings", "/workspaces/workspace", "false"],
    ["Workspace settings", "/workspaces/workspace/settings", "true"],
    ["Workspace members", "/workspaces/workspace", "false"],
    ["Workspace members", "/workspaces/workspace/members", "true"],
    ["Workspace glossary", "/workspaces/workspace", "false"],
    ["Workspace glossary", "/workspaces/workspace/glossary", "true"],
  ])("has the %s button at %s pressed: %s", async ([name, path, pressed]) => {
    // Act
    open(path ?? "");

    // Assert
    expect(await screen.findByRole("button", { name })).toHaveAttribute("aria-pressed", pressed);
  });

  const PAGE_BUTTONS = [
    ["Workspace settings", "/workspaces/workspace/settings"],
    ["Workspace members", "/workspaces/workspace/members"],
    ["Workspace glossary", "/workspaces/workspace/glossary"],
  ] as const;

  test.for(PAGE_BUTTONS)("the %s button opens %s", async ([name, target]) => {
    // Arrange
    const { user } = open("/workspaces/workspace");

    // Act
    await user.click(await screen.findByRole("button", { name }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe(target));
  });

  test.for(PAGE_BUTTONS)("the %s button closes %s", async ([name, target]) => {
    // Arrange
    const { user } = open(target);

    // Act
    await user.click(await screen.findByRole("button", { name }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/workspaces/workspace"));
  });

  test("a personal workspace has no members button", async () => {
    // Arrange
    open("/workspaces/workspace");
    server.use(
      http.get("/api/v1/workspaces", () =>
        HttpResponse.json(page([workspaceSummary({ is_personal: true })])),
      ),
    );

    // Act
    await screen.findByRole("button", { name: "Workspace settings" });

    // Assert
    expect(screen.queryByRole("button", { name: "Workspace members" })).not.toBeInTheDocument();
  });

  test("a personal workspace has a glossary button", async () => {
    // Arrange
    open("/workspaces/workspace");
    server.use(
      http.get("/api/v1/workspaces", () =>
        HttpResponse.json(page([workspaceSummary({ is_personal: true })])),
      ),
    );

    // Act
    await screen.findByRole("button", { name: "Workspace settings" });

    // Assert
    expect(screen.getByRole("button", { name: "Workspace glossary" })).toBeInTheDocument();
  });

  test("the glossary page links a term to the meeting it came from", async () => {
    // Arrange
    open("/workspaces/workspace/glossary");
    server.use(
      http.get("/api/v1/workspaces/workspace", () => HttpResponse.json(workspaceRead())),
      http.get("/api/v1/workspaces/workspace/glossary-terms", () =>
        HttpResponse.json(page([termRead({ source_meeting_id: "meeting" })])),
      ),
    );

    // Act
    const link = await screen.findByRole("link", { name: "Source meeting" });

    // Assert
    expect(link).toHaveAttribute("href", "/meetings/meeting");
  });

  test("the settings show an Owner no invitations", async () => {
    // Arrange
    open("/workspaces/workspace/settings");
    server.use(http.get("/api/v1/workspaces/workspace", () => HttpResponse.json(workspaceRead())));

    // Act
    await screen.findByRole("heading", { name: "Workspace settings" });

    // Assert
    expect(screen.queryByRole("heading", { name: "Invitations" })).not.toBeInTheDocument();
  });

  test("deleting a workspace opens the workspace list", async () => {
    // Arrange
    const { user } = openWithInternals("/workspaces/workspace/settings", () =>
      server.use(
        http.get("/api/v1/workspaces", () => HttpResponse.json(page([workspaceSummary()]))),
        http.get("/api/v1/workspaces/workspace", () => HttpResponse.json(workspaceRead())),
        http.delete("/api/v1/workspaces/workspace", () => new HttpResponse(null, { status: 204 })),
      ),
    );
    await user.click(await screen.findByRole("button", { name: "Delete workspace" }));

    // Act
    await user.click(screen.getByRole("button", { name: "Delete workspace" }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/"));
  });

  test("workspace detail is cleared after Home mounts", async () => {
    // Arrange
    const { queryClient, user } = openWithInternals("/workspaces/workspace/settings", () =>
      server.use(
        http.get("/api/v1/workspaces", () => HttpResponse.json(page([workspaceSummary()]))),
        http.get("/api/v1/workspaces/workspace", () => HttpResponse.json(workspaceRead())),
        http.delete("/api/v1/workspaces/workspace", () => new HttpResponse(null, { status: 204 })),
      ),
    );
    await user.click(await screen.findByRole("button", { name: "Delete workspace" }));

    // Act
    await user.click(screen.getByRole("button", { name: "Delete workspace" }));
    await waitFor(() => expect(currentPath()).toBe("/"));

    // Assert
    expect(queryClient.getQueryData(workspaceQueries.detail("workspace").queryKey)).toBeUndefined();
  });

  test("Back during deletion clears the deleted workspace after settings unmounts", async () => {
    // Arrange
    const deletionStarted = deferred();
    const finishDeletion = deferred();
    window.history.replaceState(null, "", "/");
    window.history.pushState(null, "", "/workspaces/workspace/settings");
    const { queryClient, user } = openWithInternals("/workspaces/workspace/settings", () =>
      server.use(
        http.get("/api/v1/workspaces", () => HttpResponse.json(page([workspaceSummary()]))),
        http.get("/api/v1/workspaces/workspace", () => HttpResponse.json(workspaceRead())),
        http.delete("/api/v1/workspaces/workspace", async () => {
          deletionStarted.resolve();
          await finishDeletion.promise;
          return new HttpResponse(null, { status: 204 });
        }),
      ),
    );
    await user.click(await screen.findByRole("button", { name: "Delete workspace" }));
    await user.click(screen.getByRole("button", { name: "Delete workspace" }));
    await deletionStarted.promise;

    // Act
    window.history.back();
    await screen.findByRole("heading", { name: "Workspaces" });
    finishDeletion.resolve();

    // Assert
    await waitFor(() =>
      expect({
        path: currentPath(),
        list: queryClient.getQueryData(workspaceQueries.list().queryKey),
        detail: queryClient.getQueryData(workspaceQueries.detail("workspace").queryKey),
      }).toEqual({ path: "/", list: page([]), detail: undefined }),
    );
  });

  test("settings stay mounted while Home is still loading", async () => {
    // Arrange
    const homeReady = deferred();
    const { router, user } = openWithInternals(
      "/workspaces/workspace/settings",
      () =>
        server.use(
          http.get("/api/v1/workspaces", () => HttpResponse.json(page([workspaceSummary()]))),
          http.get("/api/v1/workspaces/workspace", () => HttpResponse.json(workspaceRead())),
          http.delete(
            "/api/v1/workspaces/workspace",
            () => new HttpResponse(null, { status: 204 }),
          ),
        ),
      ({ router: appRouter }) => {
        const replace = appRouter._replaceRouteChunk;
        if (!replace) throw new Error("Route chunk replacement is unavailable");
        replace(HomeRoute, () =>
          homeReady.promise.then(() => createLazyFileRoute("/_authed/")({})),
        );
        resetHomeRoute = () => replace(HomeRoute, HOME_LAZY);
      },
    );
    await user.click(await screen.findByRole("button", { name: "Delete workspace" }));

    // Act
    await user.click(screen.getByRole("button", { name: "Delete workspace" }));
    await waitFor(() => expect(router.state.status).toBe("pending"));

    // Assert
    expect({
      settings: screen.queryByText("Workspace settings") !== null,
      notFound: screen.queryByText("Page not found") !== null,
    }).toEqual({ settings: true, notFound: false });
    homeReady.resolve();
    await screen.findByRole("heading", { name: "Workspaces" });
  });

  test("an older workspace list response cannot restore the deleted workspace", async () => {
    // Arrange
    const staleStarted = deferred();
    const releaseStale = deferred();
    const { queryClient, user } = openWithInternals("/workspaces/workspace/settings", () =>
      server.use(
        http.get("/api/v1/workspaces", () => HttpResponse.json(page([workspaceSummary()]))),
        http.get("/api/v1/workspaces/workspace", () => HttpResponse.json(workspaceRead())),
        http.delete("/api/v1/workspaces/workspace", () => new HttpResponse(null, { status: 204 })),
      ),
    );
    await screen.findByRole("heading", { name: "Workspace settings" });
    server.use(
      http.get("/api/v1/workspaces", async () => {
        staleStarted.resolve();
        await releaseStale.promise;
        return HttpResponse.json(page([workspaceSummary()]));
      }),
    );
    const staleRequest = queryClient.refetchQueries({
      queryKey: workspaceQueries.list().queryKey,
      exact: true,
    });
    await staleStarted.promise;
    await user.click(screen.getByRole("button", { name: "Delete workspace" }));

    // Act
    await user.click(screen.getByRole("button", { name: "Delete workspace" }));
    await waitFor(() => expect(currentPath()).toBe("/"));
    releaseStale.resolve();
    await staleRequest;

    // Assert
    expect(queryClient.getQueryData(workspaceQueries.list().queryKey)).toEqual(page([]));
  });
});

describe("leaving a workspace", () => {
  const WORKSPACE_API = "/api/v1/workspaces/workspace";

  async function leave() {
    const { user } = open("/workspaces/workspace/members");
    server.use(
      http.get(WORKSPACE_API, () => HttpResponse.json(workspaceRead({ my_role: "moderator" }))),
      http.get(`${WORKSPACE_API}/members`, () =>
        HttpResponse.json(page([memberRead({ role: "moderator" })])),
      ),
      http.get(`${WORKSPACE_API}/invitations`, () => HttpResponse.json(page([]))),
      http.delete(`${WORKSPACE_API}/members/member`, () => new HttpResponse(null, { status: 204 })),
    );
    await user.click(await screen.findByRole("button", { name: "Leave workspace" }));
    const requests: string[] = [];
    server.use(
      http.all("*", ({ request }) => {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
      }),
    );
    await user.click(screen.getByRole("button", { name: "Leave" }));
    await screen.findByRole("heading", { name: "Workspaces" });
    return requests;
  }

  test("goes Home", async () => {
    // Act
    await leave();

    // Assert
    expect(currentPath()).toBe("/");
  });

  test("asks nothing more of the workspace left", async () => {
    // Act
    const requests = await leave();

    // Assert
    expect(requests.filter((request) => request.includes(WORKSPACE_API))).toEqual([
      `DELETE ${WORKSPACE_API}/members/member`,
    ]);
  });
});

describe("a meeting left with Back", () => {
  async function leaveMeeting(path: string) {
    const { user } = open(path);
    serveWorkspaceMeetings();
    await user.click(await screen.findByRole("button", { name: LIST_ROW }));
    await screen.findByRole("tab", { selected: true });
    window.history.back();
    return screen.findByRole("button", { name: LIST_ROW });
  }

  test.for(["/meetings", "/workspaces/workspace"])(
    "stays marked in the list at %s",
    async (path) => {
      // Act
      const row = await leaveMeeting(path);

      // Assert
      expect(row).toHaveClass("Mui-selected");
    },
  );

  test("returns to the page it was opened from", async () => {
    // Act
    await leaveMeeting("/workspaces/workspace");

    // Assert
    expect(currentPath()).toBe("/workspaces/workspace");
  });

  test("is not marked after arriving at the list by a link", async () => {
    // Arrange
    const row = await leaveMeeting("/workspaces/workspace");
    await waitFor(() => expect(row).toHaveClass("Mui-selected"));
    const user = userEvent.setup();

    // Act
    await user.click(row);
    await screen.findByRole("tab", { selected: true });
    await user.click(await screen.findByRole("link", { name: "Demo Workspace" }));

    // Assert
    expect(await screen.findByRole("button", { name: LIST_ROW })).not.toHaveClass("Mui-selected");
  });
});

describe("a meeting's link", () => {
  test("opens the notes by default", async () => {
    // Act
    open(MEETING_LINK);

    // Assert
    expect(await screen.findByRole("tab", { selected: true })).toHaveTextContent(/^Notes$/);
  });

  test("with an empty revision opens the notes", async () => {
    // Act
    open(`${MEETING_LINK}?revision_id=`);

    // Assert
    expect(await screen.findByRole("tab", { selected: true })).toHaveTextContent(/^Notes$/);
  });

  test("keeps a revision with reserved characters intact", async () => {
    // Arrange
    const encoded = encodeURIComponent("bad&other=value");

    // Act
    const { traffic } = open(`${MEETING_LINK}?revision_id=${encoded}`);
    await screen.findByRole("tab", { selected: true });

    // Assert
    await waitFor(() =>
      expect(traffic.requests).toContain(
        `GET /api/v1/meetings/meeting/transcript?revision_id=${encoded}`,
      ),
    );
  });
});

describe("a meeting's tab in the URL", () => {
  const selectedTab = () => screen.findByRole("tab", { selected: true });

  async function clickThroughTabs() {
    const { user } = open(MEETING_LINK);
    await user.click(await screen.findByRole("tab", { name: "Transcript" }));
    await user.click(screen.getByRole("tab", { name: "Recording" }));
    await waitFor(() => expect(window.location.search).toBe("?tab=recording"));
  }

  test("a deep link opens that tab", async () => {
    // Act
    open(`${MEETING_LINK}?tab=recording`);

    // Assert
    expect(await selectedTab()).toHaveTextContent(/^Recording$/);
  });

  test("a bad value falls back to the notes", async () => {
    // Act
    open(`${MEETING_LINK}?tab=settings`);

    // Assert
    expect(await selectedTab()).toHaveTextContent(/^Notes$/);
  });

  test("a bad value falls back to the transcript for a revision", async () => {
    // Act
    open(`${REVISION_LINK}&tab=settings`);

    // Assert
    expect(await selectedTab()).toHaveTextContent(/^Transcript$/);
  });

  test("opening a meeting adds no entry for the default tab", async () => {
    // Arrange
    const entries = window.history.length;

    // Act
    open(MEETING_LINK);
    await selectedTab();

    // Assert
    expect(window.history.length).toBe(entries);
  });

  test("the default tab stays out of the URL", async () => {
    // Arrange
    const { user } = open(`${MEETING_LINK}?tab=transcript`);

    // Act
    await user.click(await screen.findByRole("tab", { name: "Notes" }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe(MEETING_LINK));
  });

  test("choosing a tab keeps the scroll position", async () => {
    // Arrange
    const { user } = open(MEETING_LINK);
    const tab = await screen.findByRole("tab", { name: "Transcript" });
    vi.mocked(window.scrollTo).mockClear();

    // Act
    await user.click(tab);
    await waitFor(() => expect(window.location.search).toBe("?tab=transcript"));
    await screen.findByPlaceholderText("Search transcript");

    // Assert
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  test("Back restores the previous tab", async () => {
    // Arrange
    await clickThroughTabs();

    // Act
    window.history.back();

    // Assert
    await waitFor(() =>
      expect(screen.getByRole("tab", { selected: true })).toHaveTextContent(/^Transcript$/),
    );
  });

  test("a chosen revision keeps its place in the URL beside the tab", async () => {
    // Arrange
    const { user } = open(REVISION_LINK);

    // Act
    await user.click(await screen.findByRole("tab", { name: "Notes" }));

    // Assert
    await waitFor(() =>
      expect(currentPath()).toBe(`${MEETING_LINK}?tab=notes&revision_id=original`),
    );
  });
});

describe.for(["/meetings", "/workspaces/workspace"])("the filters of %s", (path) => {
  const FILTER = "Filter by name";

  function serveFailedMeeting() {
    const names: (string | null)[] = [];
    server.use(
      http.get("/api/v1/workspaces/workspace/meetings", ({ request }) => {
        names.push(new URL(request.url).searchParams.get("name"));
        return HttpResponse.json(
          page([
            meetingSummary({ id: "lost", name: "Lost call", processing_state: "failed" }),
            meetingSummary({ id: "done", name: "Finished call" }),
          ]),
        );
      }),
    );
    return names;
  }

  test("a deep link fills in the name", async () => {
    // Act
    open(`${path}?q=retro`);

    // Assert
    expect(await screen.findByPlaceholderText(FILTER)).toHaveValue("retro");
  });

  test("a deep link asks the server for the name", async () => {
    // Arrange
    window.history.replaceState(null, "", `${path}?q=retro`);
    serveApi(true);
    const names = serveFailedMeeting();

    // Act
    render(<App />);
    await screen.findByText("Lost call");

    // Assert
    expect(names).toEqual(["retro"]);
  });

  test("a numeric name survives the URL", async () => {
    // Act
    open(`${path}?q=2026`);

    // Assert
    expect(await screen.findByPlaceholderText(FILTER)).toHaveValue("2026");
  });

  test("a deep link applies the state", async () => {
    // Arrange
    window.history.replaceState(null, "", `${path}?state=failed`);
    serveApi(true);
    serveFailedMeeting();

    // Act
    render(<App />);
    await screen.findByText("Lost call");

    // Assert
    expect(screen.queryByText("Finished call")).not.toBeInTheDocument();
  });

  test("a bad state shows everything", async () => {
    // Act
    open(`${path}?state=lost`);

    // Assert
    expect(await screen.findByRole("combobox")).toHaveTextContent("All states");
  });

  test.for(["From", "To"])("a malformed %s date in the link is left empty", async (label) => {
    // Act
    open(`${path}?${label.toLowerCase()}=garbage`);

    // Assert
    expect(await screen.findByLabelText(label)).toHaveValue("");
  });

  test("a deep link fills in the dates", async () => {
    // Act
    open(`${path}?from=2026-10-05&to=2026-10-31`);

    // Assert
    expect(await screen.findByLabelText("From")).toHaveValue("2026-10-05");
    expect(screen.getByLabelText("To")).toHaveValue("2026-10-31");
  });

  test("a deep link asks the server for the range", async () => {
    // Arrange
    window.history.replaceState(null, "", `${path}?from=2026-10-05&to=2026-10-31`);
    serveApi(true);
    const ranges: (string | null)[][] = [];
    server.use(
      http.get("/api/v1/workspaces/workspace/meetings", ({ request }) => {
        const { searchParams } = new URL(request.url);
        ranges.push([searchParams.get("recorded_from"), searchParams.get("recorded_to")]);
        return HttpResponse.json(page([meetingSummary({ name: "Lost call" })]));
      }),
    );

    // Act
    render(<App />);
    await screen.findByText("Lost call");

    // Assert
    expect(ranges).toEqual([
      [new Date(2026, 9, 5).toISOString(), new Date(2026, 10, 1).toISOString()],
    ]);
  });

  test("choosing dates reaches the URL", async () => {
    // Arrange
    const { user } = open(path);

    // Act
    await user.type(await screen.findByLabelText("From"), "2026-10-05");
    await user.type(screen.getByLabelText("To"), "2026-10-31");

    // Assert
    await waitFor(() => expect(currentPath()).toBe(`${path}?from=2026-10-05&to=2026-10-31`));
  });

  test("typing reaches the URL once it settles", async () => {
    // Arrange
    const { user } = open(path);

    // Act
    await user.type(await screen.findByPlaceholderText(FILTER), " retro ");

    // Assert
    await waitFor(() => expect(currentPath()).toBe(`${path}?q=retro`));
  });

  test("typing adds no history entry", async () => {
    // Arrange
    const entries = window.history.length;
    const { user } = open(path);

    // Act
    await user.type(await screen.findByPlaceholderText(FILTER), "retro");
    await waitFor(() => expect(window.location.search).toBe("?q=retro"));

    // Assert
    expect(window.history.length).toBe(entries);
  });

  test("filtering keeps the scroll position", async () => {
    // Arrange
    const { user } = open(path);
    const search = await screen.findByPlaceholderText(FILTER);
    vi.mocked(window.scrollTo).mockClear();

    // Act
    await user.type(search, "retro");
    await waitFor(() => expect(window.location.search).toBe("?q=retro"));

    // Assert
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  test("choosing a state reaches the URL", async () => {
    // Arrange
    const { user } = open(path);

    // Act
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "Failed" }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe(`${path}?state=failed`));
  });

  test("choosing all states clears the URL", async () => {
    // Arrange
    const { user } = open(`${path}?state=failed`);

    // Act
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "All states" }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe(path));
  });
});

test("the assistant settings have their own address", async () => {
  // Act
  open("/settings/assistant");

  // Assert
  expect(await screen.findByRole("heading", { name: "AI assistant access" })).toBeInTheDocument();
});

describe("transcript search", () => {
  async function searchThenSwitchRevision() {
    const { user } = open(REVISION_LINK);
    await screen.findByText(ORIGINAL_WORDING);
    const search = screen.getByPlaceholderText("Search transcript");
    await user.type(search, "Original");
    await user.click(screen.getByRole("button", { name: "View current transcript" }));
    await screen.findByText(CURRENT_WORDING);
    return screen.getByPlaceholderText("Search transcript");
  }

  test("starts empty for another revision", async () => {
    // Act
    const search = await searchThenSwitchRevision();

    // Assert
    expect(search).toHaveValue("");
  });

  test("Forward returns to the tab the revision was chosen on", async () => {
    // Arrange
    await searchThenSwitchRevision();
    window.history.back();
    await screen.findByText(ORIGINAL_WORDING);

    // Act
    window.history.forward();

    // Assert
    expect(await screen.findByText(CURRENT_WORDING)).toBeInTheDocument();
  });
});

describe("under a deployment prefix", () => {
  test("a deep link opens the page", async () => {
    // Act
    open(`/whadio${REVISION_LINK}`, true, "/whadio/");

    // Assert
    expect(await screen.findByText(ORIGINAL_WORDING)).toBeInTheDocument();
  });

  test("signing in returns to the page under the prefix", async () => {
    // Arrange
    const { user } = open(`/whadio${REVISION_LINK}`, false, "/whadio/");

    // Act
    await signIn(user);
    await screen.findByText(ORIGINAL_WORDING);

    // Assert
    expect(currentPath()).toBe(`/whadio${REVISION_LINK}`);
  });

  test("switching revision keeps the prefix", async () => {
    // Arrange
    const { user } = open(`/whadio${REVISION_LINK}`, true, "/whadio/");
    await screen.findByText(ORIGINAL_WORDING);

    // Act
    await user.click(screen.getByRole("button", { name: "View current transcript" }));
    await screen.findByText(CURRENT_WORDING);

    // Assert
    expect(currentPath()).toBe(`/whadio${MEETING_LINK}?tab=transcript`);
  });

  test("links carry the prefix", async () => {
    // Act
    open(`/whadio${MEETING_LINK}`, true, "/whadio/");
    const breadcrumb = await screen.findByRole("navigation", { name: "Breadcrumb" });

    // Assert
    expect(within(breadcrumb).getByRole("link", { name: "Home" })).toHaveAttribute(
      "href",
      "/whadio/",
    );
  });

  test("a deep link to a meeting shows its title", async () => {
    // Act
    open(`/whadio${MEETING_LINK}`, true, "/whadio/");

    // Assert
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(LINKED_TITLE);
  });
});

describe("the folder of the workspace library", () => {
  test("choosing a folder preserves all active filters in the URL", async () => {
    // Arrange
    const { user } = open(
      "/workspaces/workspace?q=retro&state=failed&from=2026-10-05&to=2026-10-31",
    );

    // Act
    await user.click(await screen.findByRole("button", { name: /^General/ }));

    // Assert
    await waitFor(() =>
      expect(currentPath()).toBe(
        "/workspaces/workspace?q=retro&state=failed&from=2026-10-05&to=2026-10-31&folder=folder",
      ),
    );
  });

  test("a chosen folder reaches the URL", async () => {
    // Arrange
    const { user } = open("/workspaces/workspace");

    // Act
    await user.click(await screen.findByRole("button", { name: /^General/ }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/workspaces/workspace?folder=folder"));
  });

  test("a deep link asks the server for the folder", async () => {
    // Arrange
    window.history.replaceState(null, "", "/workspaces/workspace?folder=folder");
    serveApi(true);
    const folders: (string | null)[] = [];
    server.use(
      http.get("/api/v1/workspaces/workspace/meetings", ({ request }) => {
        folders.push(new URL(request.url).searchParams.get("folder_id"));
        return HttpResponse.json(page([meetingSummary()]));
      }),
    );

    // Act
    render(<App />);
    await screen.findByRole("button", { name: LIST_ROW });

    // Assert
    expect(folders).toEqual(["folder"]);
  });

  test("clearing the filters drops the dates and keeps the folder", async () => {
    // Arrange
    const { user } = open("/workspaces/workspace?folder=folder&from=2026-10-05&to=2026-10-31");
    server.use(
      http.get("/api/v1/workspaces/workspace/meetings", () => HttpResponse.json(page([]))),
    );

    // Act
    await user.click(await screen.findByRole("button", { name: "Clear filters" }));

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/workspaces/workspace?folder=folder"));
  });

  test("a link to a folder that no longer exists drops it from the URL", async () => {
    // Act
    open("/workspaces/workspace?folder=deleted");

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/workspaces/workspace"));
  });

  test("a link to a folder that no longer exists asks for all meetings", async () => {
    // Arrange
    window.history.replaceState(null, "", "/workspaces/workspace?folder=deleted");
    serveApi(true);
    const folders: (string | null)[] = [];
    server.use(
      http.get("/api/v1/workspaces/workspace/meetings", ({ request }) => {
        folders.push(new URL(request.url).searchParams.get("folder_id"));
        return HttpResponse.json(page([meetingSummary()]));
      }),
    );

    // Act
    render(<App />);
    await screen.findByRole("button", { name: LIST_ROW });

    // Assert
    expect(folders).toEqual([null]);
  });

  test("comes back after leaving a meeting with Back", async () => {
    // Arrange
    const { user } = open("/workspaces/workspace?folder=folder");
    serveWorkspaceMeetings();
    await user.click(await screen.findByRole("button", { name: LIST_ROW }));
    await screen.findByRole("tab", { selected: true });

    // Act
    window.history.back();

    // Assert
    await waitFor(() => expect(currentPath()).toBe("/workspaces/workspace?folder=folder"));
  });
});

test("a deleted meeting leaves no way back to it", async () => {
  // Arrange
  const { user } = open(MEETING_LINK);
  server.use(
    http.delete("/api/v1/meetings/meeting", () => new HttpResponse(null, { status: 204 })),
  );
  const entries = window.history.length;
  await user.click(await screen.findByRole("button", { name: "Meeting actions" }));
  await user.click(screen.getByRole("menuitem", { name: /Delete/ }));

  // Act
  await user.click(screen.getByRole("button", { name: "Delete meeting" }));
  await waitFor(() => expect(currentPath()).toBe("/workspaces/workspace"));

  // Assert
  expect(window.history.length).toBe(entries);
});

const LATE_MEMBER = memberRead({
  user_id: "late",
  name: "Late Larry",
  email: "larry@example.test",
});

function serveMeetingAccess() {
  server.use(
    http.get("/api/v1/meetings/meeting/access", () =>
      HttpResponse.json({ access_mode: "restricted", member_ids: ["member", "late"] }),
    ),
  );
}

async function openMeetingAccess(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Meeting actions" }));
  await user.click(screen.getByRole("menuitem", { name: /Access/ }));
}

test("a meeting page loads no members until access is opened", async () => {
  // Arrange
  const { traffic } = open(MEETING_LINK);

  // Act
  await screen.findByRole("button", { name: "Meeting actions" });

  // Assert
  expect(traffic.requests.filter((request) => request.includes("/members"))).toEqual([]);
});

test("the access dialog lists the members of every page", async () => {
  // Arrange
  const { user } = open(MEETING_LINK);
  serveMeetingAccess();
  server.use(
    http.get("/api/v1/workspaces/workspace/members", ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get("cursor")
          ? page([LATE_MEMBER])
          : page([memberRead(), memberRead({ user_id: "other", name: "Olga Other" })], "next"),
      ),
    ),
  );

  // Act
  await openMeetingAccess(user);

  // Assert
  expect(
    (await screen.findAllByRole("checkbox")).map((box) => box.closest("label")?.textContent),
  ).toEqual([
    "Demo Membermember@example.test",
    "Late Larrylarry@example.test",
    "Olga Othermember@example.test",
  ]);
});

test("the access dialog shows the error of a later page of members", async () => {
  // Arrange
  const { user } = open(MEETING_LINK);
  serveMeetingAccess();
  server.use(
    http.get("/api/v1/workspaces/workspace/members", ({ request }) =>
      new URL(request.url).searchParams.get("cursor")
        ? HttpResponse.json(errorBody("NOT_FOUND", "The next members are gone"), { status: 404 })
        : HttpResponse.json(page([memberRead()], "next")),
    ),
  );

  // Act
  await openMeetingAccess(user);

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent("The next members are gone");
});

function openPersonalMeetingActions() {
  const rendered = open(MEETING_LINK);
  server.use(
    http.get("/api/v1/workspaces", () =>
      HttpResponse.json(page([workspaceSummary({ is_personal: true })])),
    ),
  );
  return rendered;
}

test("a personal workspace's meeting offers no access", async () => {
  // Arrange
  const { user } = openPersonalMeetingActions();

  // Act
  await user.click(await screen.findByRole("button", { name: "Meeting actions" }));

  // Assert
  expect(screen.queryByRole("menuitem", { name: /Access/ })).not.toBeInTheDocument();
});

test("a personal workspace's meeting page loads no members", async () => {
  // Arrange
  const { traffic } = openPersonalMeetingActions();

  // Act
  await screen.findByRole("button", { name: "Meeting actions" });

  // Assert
  expect(traffic.requests.filter((request) => request.includes("/members"))).toEqual([]);
});
