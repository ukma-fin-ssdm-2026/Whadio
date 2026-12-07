import { Alert, Box, Card, CircularProgress, Typography } from "@mui/material";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { TextLink } from "@/app/navigation/links";
import { safeRedirectSearch } from "@/app/navigation/return-to";
import { instanceQuery } from "@/features/accounts/api/instance";
import { EmailRequestForm } from "@/features/accounts/components/EmailRequestForm";

const KINDS = {
  registration: {
    title: "Create an account",
    inviteOnly: "Ask your instance operator for a registration link.",
    feature: "registration",
  },
  reset: {
    title: "Reset your password",
    inviteOnly: "Ask your instance operator for a password reset link.",
    feature: "password reset",
  },
};

interface EmailRequestPageProps {
  kind: keyof typeof KINDS;
  redirect: string | undefined;
}

export function EmailRequestPage({ kind, redirect }: EmailRequestPageProps) {
  const { title, inviteOnly, feature } = KINDS[kind];
  const queryClient = useQueryClient();
  const { data: instance, isPending } = useQuery(instanceQuery());
  const [confirmation, setConfirmation] = useState<string>();

  return (
    <Box sx={{ display: "grid", minHeight: "100vh", p: "1.25rem", placeItems: "center" }}>
      <Card sx={{ display: "grid", gap: "1.1rem", width: "min(100%, 28rem)", p: "1.5rem" }}>
        <Typography variant="h3" component="p">
          Whadio
        </Typography>
        <Typography variant="h1">{title}</Typography>
        {confirmation !== undefined ? (
          <Alert severity="success">{confirmation}</Alert>
        ) : instance?.registration_mode === "verified" ? (
          <EmailRequestForm
            kind={kind}
            onAccepted={setConfirmation}
            onInviteOnly={() => {
              queryClient.setQueryData(instanceQuery().queryKey, {
                ...instance,
                registration_mode: "invite-only",
              });
            }}
          />
        ) : instance?.registration_mode === "invite-only" ? (
          <Alert severity="info">{inviteOnly}</Alert>
        ) : isPending ? (
          <CircularProgress size={24} aria-label={`Checking if ${feature} is available`} />
        ) : (
          <Alert severity="error">{`Could not check if ${feature} is available.`}</Alert>
        )}
        <TextLink to="/sign-in" search={safeRedirectSearch(redirect)} sx={{ justifySelf: "start" }}>
          Back to sign in
        </TextLink>
      </Card>
    </Box>
  );
}
