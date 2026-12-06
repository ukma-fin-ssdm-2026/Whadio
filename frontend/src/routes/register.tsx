import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { EmailRequestPage } from "@/app/pages/EmailRequestPage";

export const Route = createFileRoute("/register")({
  validateSearch: z.object({ redirect: z.string().optional().catch(undefined) }),
  component: RegisterRoute,
});

function RegisterRoute() {
  return <EmailRequestPage kind="registration" redirect={Route.useSearch().redirect} />;
}
