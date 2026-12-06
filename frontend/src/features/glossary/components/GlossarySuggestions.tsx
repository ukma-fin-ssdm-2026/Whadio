import { zodResolver } from "@hookform/resolvers/zod";
import CloseIcon from "@mui/icons-material/Close";
import MenuBookOutlinedIcon from "@mui/icons-material/MenuBookOutlined";
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  IconButton,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import { useState } from "react";
import { Controller, useFieldArray, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { ApiError } from "@/shared/api/errors";
import { countOf } from "@/shared/lib/plural";
import { FormTextField } from "@/shared/ui/FormTextField";
import { useNotify } from "@/shared/ui/NotifyProvider";
import { useAddTerm } from "../api/glossary";
import { fitsIn, tooLong } from "./term-text";

export interface SuggestedTerm {
  heard: string;
  corrected: string;
}

const suggestionsForm = z.object({
  rows: z.array(
    z
      .object({
        selected: z.boolean(),
        term: z.string().trim(),
        preferred_form: z.string().trim(),
        source: z.number(),
      })
      .superRefine(({ selected, term, preferred_form }, context) => {
        if (!selected) return;
        const fields = [
          ["term", term, "Enter the term"],
          ["preferred_form", preferred_form, "Enter the spelling"],
        ] as const;
        for (const [path, value, missing] of fields) {
          const message = !value ? missing : fitsIn(value) ? null : tooLong();
          if (message) context.addIssue({ code: "custom", path: [path], message });
        }
      }),
  ),
});

type SuggestionRow = z.infer<typeof suggestionsForm>["rows"][number];

const refusal = (reason: unknown) =>
  reason instanceof ApiError && reason.code === "TERM_EXISTS"
    ? "Already in the glossary"
    : reason instanceof Error
      ? reason.message
      : "This term was not added";

interface ReviewProps<T extends SuggestedTerm> {
  workspaceId: string;
  meetingId: string;
  suggestions: T[];
  onRemaining: (left: T[]) => void;
  onClose: () => void;
}

function ReviewSuggestions<T extends SuggestedTerm>({
  workspaceId,
  meetingId,
  suggestions,
  onRemaining,
  onClose,
}: ReviewProps<T>) {
  const notify = useNotify();
  const addTerm = useAddTerm(workspaceId);
  const [opened] = useState(suggestions);
  const { control, handleSubmit, formState } = useForm({
    resolver: zodResolver(suggestionsForm),
    defaultValues: {
      rows: opened.map(({ heard, corrected }, source) => ({
        selected: true,
        term: heard,
        preferred_form: corrected,
        source,
      })),
    },
  });
  const { fields, replace } = useFieldArray({ control, name: "rows" });
  const rows = useWatch({ control, name: "rows" });
  const chosen = rows.filter(({ selected }) => selected).length;
  const pending = formState.isSubmitting;
  const [refusals, setRefusals] = useState<{ term: string; message: string }[]>([]);
  const refusalOf = (index: number) => {
    const refused = refusals[index];
    return refused && refused.term === rows[index]?.term ? refused.message : undefined;
  };

  const submit = handleSubmit(async (values) => {
    setRefusals([]);
    const picked = values.rows.filter(({ selected }) => selected);
    const results = await Promise.allSettled(
      picked.map(({ term, preferred_form }) =>
        addTerm.mutateAsync({
          term,
          preferred_form,
          description: "",
          source_meeting_id: meetingId,
        }),
      ),
    );
    const refused: { row: SuggestionRow; message: string }[] = [];
    results.forEach((result, index) => {
      const row = picked[index];
      if (row && result.status === "rejected")
        refused.push({ row, message: refusal(result.reason) });
    });
    const added = picked.length - refused.length;
    if (added > 0) notify(`Added ${countOf(added, "term")} to the glossary.`);
    const left = refused.flatMap(({ row }) => {
      const suggestion = opened[row.source];
      return suggestion ? [{ ...suggestion, heard: row.term, corrected: row.preferred_form }] : [];
    });
    replace(refused.map(({ row }) => row));
    // Not setError: react-hook-form 7.92+ re-validates the array after replace() and drops them.
    setRefusals(refused.map(({ row, message }) => ({ term: row.term, message })));
    onRemaining(left);
  });

  return (
    <Dialog open onClose={pending ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Add corrections to the glossary</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ mb: 2 }}>
          Later transcriptions in this workspace will use them. Each term links to this meeting.
        </DialogContentText>
        <Stack component="form" id="glossary-suggestions-form" noValidate onSubmit={submit}>
          {fields.map((field, index) => (
            <Stack
              key={field.id}
              direction={{ xs: "column", sm: "row" }}
              sx={{ gap: 1.5, alignItems: { sm: "flex-start" }, py: 1.5 }}
            >
              <Controller
                control={control}
                name={`rows.${index}.selected`}
                render={({ field: { value, onChange } }) => (
                  <Checkbox
                    checked={value}
                    onChange={(event) => onChange(event.target.checked)}
                    slotProps={{ input: { "aria-label": `Add correction ${index + 1}` } }}
                    sx={{ alignSelf: { xs: "flex-start", sm: "center" } }}
                  />
                )}
              />
              <FormTextField
                control={control}
                name={`rows.${index}.term`}
                label="Term"
                size="small"
                autoComplete="off"
                fullWidth
                serverError={refusalOf(index)}
              />
              <FormTextField
                control={control}
                name={`rows.${index}.preferred_form`}
                label="Spelling"
                size="small"
                autoComplete="off"
                fullWidth
              />
            </Stack>
          ))}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button
          type="submit"
          form="glossary-suggestions-form"
          variant="contained"
          disabled={chosen === 0}
          loading={pending}
        >
          {`Add ${countOf(chosen, "term")}`}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

interface GlossarySuggestionsProps<T extends SuggestedTerm> {
  workspaceId: string;
  meetingId: string;
  suggestions: T[];
  onRemaining: (left: T[]) => void;
}

export function GlossarySuggestions<T extends SuggestedTerm>({
  workspaceId,
  meetingId,
  suggestions,
  onRemaining,
}: GlossarySuggestionsProps<T>) {
  const [reviewing, setReviewing] = useState(false);
  const count = suggestions.length;

  return (
    <>
      <Stack
        role="group"
        aria-label="Glossary suggestions"
        direction="row"
        sx={{
          gap: 1,
          alignItems: "center",
          p: "0.5rem 0.5rem 0.5rem 1rem",
          borderRadius: "0.5rem",
          bgcolor: "background.subtle",
        }}
      >
        <MenuBookOutlinedIcon color="primary" fontSize="small" />
        <Typography sx={{ flex: 1 }}>
          {`You corrected ${countOf(count, "term")}. Add ${count === 1 ? "it" : "them"} to the glossary?`}
        </Typography>
        <Button variant="contained" size="small" onClick={() => setReviewing(true)}>
          Review
        </Button>
        <Tooltip title="Not now" arrow>
          <IconButton aria-label="Not now" size="small" onClick={() => onRemaining([])}>
            <CloseIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </Stack>
      {reviewing && (
        <ReviewSuggestions
          workspaceId={workspaceId}
          meetingId={meetingId}
          suggestions={suggestions}
          onRemaining={onRemaining}
          onClose={() => setReviewing(false)}
        />
      )}
    </>
  );
}
