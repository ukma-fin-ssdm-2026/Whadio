import { zodResolver } from "@hookform/resolvers/zod";
import { Alert, Box, Button, Typography } from "@mui/material";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { ApiError } from "@/shared/api/errors";
import { FormTextField } from "@/shared/ui/FormTextField";
import { requestPasswordReset, requestRegistration } from "../api/account-links";

const requestSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, "Enter your email address")
    .max(254, "Enter an email address with at most 254 characters")
    // The API validates the full address, including account names with punctuation or Unicode.
    .refine((email) => /^[^@]+@.+$/.test(email), "Enter a valid email address"),
});

const KINDS = {
  registration: {
    request: requestRegistration,
    intro: "Enter your email address to get a link that creates your account.",
    submit: "Send registration link",
    failure: "Could not request a registration link. Try again.",
  },
  reset: {
    request: requestPasswordReset,
    intro: "Enter your email address to request a reset link.",
    submit: "Send reset link",
    failure: "Could not request a reset link. Try again.",
  },
};

interface EmailRequestFormProps {
  kind: keyof typeof KINDS;
  onAccepted: (message: string) => void;
  onInviteOnly: () => void;
}

export function EmailRequestForm({ kind, onAccepted, onInviteOnly }: EmailRequestFormProps) {
  const { request, intro, submit, failure } = KINDS[kind];
  const { control, handleSubmit, setError, formState } = useForm({
    resolver: zodResolver(requestSchema),
    defaultValues: { email: "" },
  });

  const send = handleSubmit(async (body) => {
    try {
      const { message } = await request(body);
      onAccepted(message);
    } catch (error) {
      if (error instanceof ApiError && error.code === "INVITE_ONLY_INSTANCE") {
        onInviteOnly();
        return;
      }
      if (error instanceof ApiError && error.code === "VALIDATION_ERROR") {
        const emailError = error.details.find(({ field }) => field === "email");
        if (emailError) {
          setError("email", { message: emailError.message });
          return;
        }
      }
      setError("root.server", { message: failure });
    }
  });

  return (
    <Box component="form" noValidate onSubmit={send} sx={{ display: "grid", gap: "1.1rem" }}>
      <Typography color="textSecondary">{intro}</Typography>
      <FormTextField
        control={control}
        name="email"
        label="Email"
        type="email"
        autoComplete="email"
        disabled={formState.isSubmitting}
        slotProps={{ formHelperText: { role: "alert" } }}
        required
      />
      {formState.errors.root?.server && (
        <Alert severity="error">{formState.errors.root.server.message}</Alert>
      )}
      <Button type="submit" variant="contained" disabled={formState.isSubmitting}>
        {formState.isSubmitting ? "Sending..." : submit}
      </Button>
    </Box>
  );
}
