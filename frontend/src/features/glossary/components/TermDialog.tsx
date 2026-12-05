import { zodResolver } from "@hookform/resolvers/zod";
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
} from "@mui/material";
import { type UseFormSetError, useForm } from "react-hook-form";
import { z } from "zod";
import type { ApiError } from "@/shared/api/errors";
import type { Schemas } from "@/shared/api/types";
import { FormTextField } from "@/shared/ui/FormTextField";
import { useNotify } from "@/shared/ui/NotifyProvider";
import { type GlossaryTerm, useAddTerm, useUpdateTerm } from "../api/glossary";

// Code points, as the server counts them; `length` would count UTF-16 units.
const text = (max: number) =>
  z
    .string()
    .trim()
    .refine((value) => [...value].length <= max, `Use ${max} characters or fewer`);

const termForm = z.object({
  term: text(200).refine((value) => value.length > 0, "Enter the term"),
  preferred_form: text(200),
  description: text(2000),
});

type TermValues = z.infer<typeof termForm>;

const FIELDS = ["term", "preferred_form", "description"] as const;

function showServerError(error: ApiError, setError: UseFormSetError<TermValues>) {
  if (error.code === "TERM_EXISTS") {
    setError("term", { type: "server", message: "This term is already in the glossary" });
    return;
  }
  let onField = false;
  for (const name of FIELDS) {
    const detail = error.details.find(({ field }) => field === name);
    if (!detail) continue;
    setError(name, { type: "server", message: detail.message });
    onField = true;
  }
  if (!onField) setError("root.server", { type: "server", message: error.message });
}

// Only what this edit changed, so a dialog opened earlier keeps another member's newer edits.
function changedFields(term: GlossaryTerm, fields: TermValues): Schemas["TermPatch"] {
  const changes: Schemas["TermPatch"] = {};
  for (const name of FIELDS) {
    if (fields[name] !== term[name]) changes[name] = fields[name];
  }
  return changes;
}

interface TermDialogProps {
  workspaceId: string;
  term?: GlossaryTerm;
  onClose: () => void;
}

export function TermDialog({ workspaceId, term, onClose }: TermDialogProps) {
  const notify = useNotify();
  const addTerm = useAddTerm(workspaceId);
  const updateTerm = useUpdateTerm(workspaceId);
  const pending = addTerm.isPending || updateTerm.isPending;
  const { control, handleSubmit, setError, formState } = useForm({
    resolver: zodResolver(termForm),
    defaultValues: {
      term: term?.term ?? "",
      preferred_form: term?.preferred_form === term?.term ? "" : (term?.preferred_form ?? ""),
      description: term?.description ?? "",
    },
  });

  const close = () => {
    if (!pending) onClose();
  };
  const handlers = (done: string) => ({
    onSuccess: () => {
      notify(done);
      onClose();
    },
    onError: (error: ApiError) => showServerError(error, setError),
  });
  const submit = handleSubmit((values) => {
    if (pending) return;
    const fields = { ...values, preferred_form: values.preferred_form || values.term };
    if (!term) {
      addTerm.mutate(fields, handlers("Term added."));
      return;
    }
    const changes = changedFields(term, fields);
    if (Object.keys(changes).length === 0) onClose();
    else updateTerm.mutate({ termId: term.id, changes }, handlers("Term updated."));
  });

  return (
    <Dialog open onClose={close} maxWidth="xs" fullWidth>
      <DialogTitle>{term ? "Edit term" : "Add term"}</DialogTitle>
      <DialogContent>
        <Stack component="form" id="term-form" noValidate onSubmit={submit} sx={{ gap: 2, pt: 1 }}>
          <FormTextField
            control={control}
            name="term"
            label="Term"
            helperText="As people say it, or as transcripts misspell it"
            autoComplete="off"
            autoFocus
            fullWidth
          />
          <FormTextField
            control={control}
            name="preferred_form"
            label="Spelling"
            helperText="How transcripts and notes should write it. Leave empty to use the term."
            autoComplete="off"
            fullWidth
          />
          <FormTextField
            control={control}
            name="description"
            label="Description"
            helperText="Optional"
            multiline
            minRows={2}
            fullWidth
          />
        </Stack>
        {formState.errors.root?.server?.message && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {formState.errors.root.server.message}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" form="term-form" variant="contained" loading={pending}>
          {term ? "Save" : "Add term"}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
