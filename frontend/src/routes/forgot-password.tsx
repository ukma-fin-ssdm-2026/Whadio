import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { EmailRequestPage } from "@/app/pages/EmailRequestPage";

export const Route = createFileRoute("/forgot-password")({
  validateSearch: z.object({ redirect: z.string().optional().catch(undefined) }),
  component: ForgotPasswordRoute,
});

function ForgotPasswordRoute() {
  return <EmailRequestPage kind="reset" redirect={Route.useSearch().redirect} />;
}
