import { notifyManager, type QueryClient } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { HttpResponse, http as rawHttp } from "msw";
import { expect, test } from "vitest";
import { instanceQuery } from "@/features/accounts/api/instance";
import type { Schemas } from "@/shared/api/types";
import { deferred } from "@/shared/testing/deferred";
import { errorBody } from "@/shared/testing/fixtures";
import { http, server } from "@/shared/testing/server";
import { createApp } from "./create-app";
import { AppProviders } from "./providers";

const EMAIL = "member@example.com";
const KINDS = [
  {
    kind: "password reset",
    path: "/forgot-password",
    api: "/api/v1/password-resets",
    link: "Forgot password?",
    submit: "Send reset link",
    confirmation: "If an account exists for that email, we'll send a reset link.",
    failure: "Could not request a reset link. Try again.",
    inviteOnly: "Ask your instance operator for a password reset link.",
  },
  {
    kind: "registration",
    path: "/register",
    api: "/api/v1/registrations",
    link: "Create an account",
    submit: "Send registration link",
    confirmation:
      "We'll email that address a link to continue, unless we sent one in the last 20 minutes.",
    failure: "Could not request a registration link. Try again.",
    inviteOnly: "Ask your instance operator for a registration link.",
  },
] as const;

function reportMode(mode: Schemas["InstanceRead"]["registration_mode"]) {
  server.use(
    http.get("/api/v1/instance", ({ response }) =>
      response(200).json({ registration_mode: mode, api_version: "1", job_contracts: "contracts" }),
    ),
  );
}

function failModeLookup() {
  server.use(rawHttp.get("/api/v1/instance", () => HttpResponse.error()));
}

function holdModeLookup() {
  const started = deferred();
  const pending = deferred();
  server.use(
    http.get("/api/v1/instance", async ({ response }) => {
      started.resolve();
      await pending.promise;
      return response(200).json({
        registration_mode: "verified",
        api_version: "1",
        job_contracts: "contracts",
      });
    }),
  );
  return { started: started.promise, release: pending.resolve };
}

function open(path: string) {
  server.use(
    http.get("/api/v1/users/me", ({ response }) =>
      response(401).json(errorBody("UNAUTHENTICATED", "Sign in required")),
    ),
  );
  window.history.replaceState(null, "", path);
  const { router, queryClient } = createApp();
  queryClient.setQueryDefaults(instanceQuery().queryKey, { retryDelay: 0 });
  render(
    <AppProviders queryClient={queryClient}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { user: userEvent.setup(), queryClient };
}

async function submitEmail(
  user: ReturnType<typeof userEvent.setup>,
  submit: string,
  email = EMAIL,
) {
  await user.type(await screen.findByRole("textbox", { name: "Email" }), email);
  await user.click(screen.getByRole("button", { name: submit }));
}

async function refreshMode(queryClient: QueryClient) {
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: instanceQuery().queryKey });
    // Query observers are notified in a scheduled batch after the refetch promise settles.
    await new Promise<void>((resolve) => notifyManager.schedule(resolve));
  });
}

test.for(KINDS)("sign-in links to the $kind form on a verified instance", async (k) => {
  // Arrange
  reportMode("verified");
  const { user } = open("/sign-in");

  // Act
  await user.click(await screen.findByRole("link", { name: k.link }));

  // Assert
  expect(await screen.findByRole("button", { name: k.submit })).toBeEnabled();
});

test("sign-in waits for a verified response before showing the account links", async () => {
  // Arrange
  const lookup = holdModeLookup();

  // Act
  open("/sign-in");
  await lookup.started;

  // Assert
  try {
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  } finally {
    lookup.release();
  }
  await screen.findByRole("link", { name: "Forgot password?" });
});

test.for(
  KINDS.flatMap((k) =>
    (
      [
        [
          "an in-app destination",
          "/meetings/meeting?tab=transcript",
          "/meetings/meeting?tab=transcript",
        ],
        ["an external destination", "//example.com", null],
        ["a destination with a fragment", "/meetings/meeting#token=synthetic", "/meetings/meeting"],
      ] as const
    ).map(([label, target, expected]) => ({ ...k, label, target, expected })),
  ),
)(
  "the $kind detour preserves only the safe path for $label",
  async ({ link, target, expected }) => {
    // Arrange
    reportMode("verified");
    const { user } = open(`/sign-in?${new URLSearchParams({ redirect: target })}`);

    // Act
    await user.click(await screen.findByRole("link", { name: link }));
    const detourTarget = new URLSearchParams(window.location.search).get("redirect");
    await user.click(await screen.findByRole("link", { name: "Back to sign in" }));

    // Assert
    await screen.findByRole("heading", { name: "Sign in" });
    expect([detourTarget, new URLSearchParams(window.location.search).get("redirect")]).toEqual([
      expected,
      expected,
    ]);
  },
);

test.for(KINDS)("a direct $kind visit sends no unsafe destination back to sign-in", async (k) => {
  // Arrange
  reportMode("verified");
  const { user } = open(`${k.path}?${new URLSearchParams({ redirect: "//example.com" })}`);

  // Act
  await user.click(await screen.findByRole("link", { name: "Back to sign in" }));

  // Assert
  await screen.findByRole("heading", { name: "Sign in" });
  expect(new URLSearchParams(window.location.search).has("redirect")).toBe(false);
});

test.for(KINDS)("sign-in offers no $kind on an invite-only instance", async (k) => {
  // Arrange
  reportMode("invite-only");
  const { queryClient } = open("/sign-in");

  // Act
  await waitFor(() =>
    expect(queryClient.getQueryState(instanceQuery().queryKey)?.status).toBe("success"),
  );

  // Assert
  expect(screen.queryByRole("link", { name: k.link })).not.toBeInTheDocument();
});

test.for(KINDS)("sign-in recovers the $kind link after a dropped mode lookup", async (k) => {
  // Arrange
  reportMode("verified");
  server.use(rawHttp.get("/api/v1/instance", () => HttpResponse.error(), { once: true }));

  // Act
  open("/sign-in");

  // Assert
  expect(await screen.findByRole("link", { name: k.link })).toBeVisible();
});

test.for(KINDS)("sign-in stays usable without a $kind link if the mode is unknown", async (k) => {
  // Arrange
  failModeLookup();
  const { queryClient } = open("/sign-in");

  // Act
  await waitFor(() =>
    expect(queryClient.getQueryState(instanceQuery().queryKey)?.status).toBe("error"),
  );

  // Assert
  expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
  expect(screen.queryByRole("link", { name: k.link })).not.toBeInTheDocument();
});

test.for(KINDS)("invite-only sends a direct $kind visitor to the operator", async (k) => {
  // Arrange
  reportMode("invite-only");

  // Act
  open(k.path);

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent(k.inviteOnly);
  expect(screen.queryByRole("button", { name: k.submit })).not.toBeInTheDocument();
});

test.for(KINDS)("a direct visitor waits for the mode before a $kind request", async (k) => {
  // Arrange
  const lookup = holdModeLookup();

  // Act
  open(k.path);
  await lookup.started;

  // Assert
  try {
    expect(
      screen.getByRole("progressbar", { name: `Checking if ${k.kind} is available` }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Email" })).not.toBeInTheDocument();
  } finally {
    lookup.release();
  }
  await screen.findByRole("textbox", { name: "Email" });
});

test.for(KINDS)("a direct $kind visitor gets a way back when the mode lookup fails", async (k) => {
  // Arrange
  failModeLookup();
  const { user } = open(k.path);
  await screen.findByText(`Could not check if ${k.kind} is available.`);

  // Act
  await user.click(screen.getByRole("link", { name: "Back to sign in" }));

  // Assert
  expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
});

test.for(KINDS)("a 401 mode lookup keeps the visitor on the $kind page", async (k) => {
  // Arrange
  server.use(
    rawHttp.get("/api/v1/instance", () =>
      HttpResponse.json(errorBody("UNAUTHENTICATED", "Sign in required"), { status: 401 }),
    ),
  );

  // Act
  open(k.path);

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent(
    `Could not check if ${k.kind} is available.`,
  );
});

test.for(
  KINDS.flatMap((k) =>
    [EMAIL, "alice/ops@example.com", "mårten@example.com"].map((email) => ({ ...k, email })),
  ),
)("the $kind form sends $email and displays the API confirmation", async ({ email, ...k }) => {
  // Arrange
  const requests: unknown[] = [];
  reportMode("verified");
  server.use(
    http.post(k.api, async ({ request, response }) => {
      requests.push(await request.json());
      return response(202).json({ message: k.confirmation });
    }),
  );
  const { user } = open(k.path);

  // Act
  await submitEmail(user, k.submit, email);

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent(k.confirmation);
  expect(requests).toEqual([{ email }]);
  expect(screen.queryByRole("textbox", { name: "Email" })).not.toBeInTheDocument();
});

test.for(KINDS)("an invalid $kind email is refused before it reaches the server", async (k) => {
  // Arrange
  const requests: unknown[] = [];
  reportMode("verified");
  server.use(
    http.post(k.api, async ({ request, response }) => {
      requests.push(await request.json());
      return response(202).json({ message: k.confirmation });
    }),
  );
  const { user } = open(k.path);

  // Act
  await submitEmail(user, k.submit, "invalid-address");

  // Assert
  expect(await screen.findByText("Enter a valid email address")).toBeInTheDocument();
  expect(requests).toHaveLength(0);
});

test.for(KINDS)("the $kind form sends 254 characters but refuses a longer address", async (k) => {
  // Arrange
  const prefix = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.`;
  const email = `${prefix}${"d".repeat(57)}.com`;
  const longEmail = `${prefix}${"d".repeat(58)}.com`;
  const requests: unknown[] = [];
  reportMode("verified");
  server.use(
    http.post(k.api, async ({ request, response }) => {
      requests.push(await request.json());
      return response(202).json({ message: k.confirmation });
    }),
  );
  const { user } = open(k.path);
  const input = await screen.findByRole("textbox", { name: "Email" });
  const submit = screen.getByRole("button", { name: k.submit });

  // Act
  fireEvent.change(input, { target: { value: longEmail } });
  await user.click(submit);
  await screen.findByText("Enter an email address with at most 254 characters");
  fireEvent.change(input, { target: { value: email } });
  await user.click(submit);

  // Assert
  await screen.findByText(k.confirmation);
  expect(requests).toEqual([{ email }]);
});

test.for(KINDS)("an accepted $kind keeps its confirmation after a failed mode check", async (k) => {
  // Arrange
  reportMode("verified");
  server.use(http.post(k.api, ({ response }) => response(202).json({ message: k.confirmation })));
  const { user, queryClient } = open(k.path);
  await submitEmail(user, k.submit);
  await screen.findByText(k.confirmation);
  failModeLookup();

  // Act
  await refreshMode(queryClient);

  // Assert
  expect(screen.getByRole("alert")).toHaveTextContent(k.confirmation);
});

test.for(KINDS)("a failed mode refresh keeps a pending $kind form disabled", async (k) => {
  // Arrange
  const pending = deferred();
  let requests = 0;
  reportMode("verified");
  server.use(
    http.post(k.api, async ({ response }) => {
      requests += 1;
      await pending.promise;
      return response(202).json({ message: k.confirmation });
    }),
  );
  const { user, queryClient } = open(k.path);
  await submitEmail(user, k.submit);

  // Act
  try {
    failModeLookup();
    await refreshMode(queryClient);
    expect(screen.getByRole("button", { name: "Sending..." })).toBeDisabled();
    reportMode("verified");
    await refreshMode(queryClient);
    expect(screen.getByRole("button", { name: "Sending..." })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Email" })).toBeDisabled();
    await user.keyboard("{Enter}");
  } finally {
    pending.resolve();
  }

  // Assert
  await screen.findByText(k.confirmation);
  expect(requests).toBe(1);
});

test.for(KINDS)("a switch to invite-only hides the stale $kind form and link", async (k) => {
  // Arrange
  reportMode("verified");
  server.use(
    http.post(k.api, ({ response }) =>
      response(403).json(errorBody("INVITE_ONLY_INSTANCE", "Invite-only instance")),
    ),
  );
  const { user } = open(k.path);

  // Act
  await submitEmail(user, k.submit);
  await screen.findByText(k.inviteOnly);
  await user.click(screen.getByRole("link", { name: "Back to sign in" }));

  // Assert
  await screen.findByRole("heading", { name: "Sign in" });
  expect(screen.queryByRole("link", { name: k.link })).not.toBeInTheDocument();
});

test.for(KINDS)("a temporary outage allows a $kind retry with the entered email", async (k) => {
  // Arrange
  let requests = 0;
  reportMode("verified");
  server.use(
    http.post(k.api, ({ response }) => {
      requests += 1;
      return requests === 1
        ? response(503).json(errorBody("INTEGRATION_UNAVAILABLE", "Unavailable"))
        : response(202).json({ message: k.confirmation });
    }),
  );
  const { user } = open(k.path);
  await submitEmail(user, k.submit);
  await screen.findByText(k.failure);

  // Act
  await user.click(screen.getByRole("button", { name: k.submit }));

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent(k.confirmation);
});

test.for(KINDS)("a server validation error is shown beside the $kind email field", async (k) => {
  // Arrange
  const message = "Enter an email address accepted by this instance";
  reportMode("verified");
  server.use(
    http.post(k.api, ({ response }) =>
      response(422).json({
        error: {
          ...errorBody("VALIDATION_ERROR", "Invalid address").error,
          details: [{ field: "email", message }],
        },
      }),
    ),
  );
  const { user } = open(k.path);

  // Act
  await submitEmail(user, k.submit);

  // Assert
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.getByRole("textbox", { name: "Email" })).toHaveAccessibleDescription(message);
});
