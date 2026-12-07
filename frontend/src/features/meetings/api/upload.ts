import type { Preset } from "@/shared/api/types";

export function buildRecordingUploadForm(file: File, name: string, preset?: Preset): FormData {
  const form = new FormData();
  form.append("file", file);
  if (name.trim()) form.append("name", name.trim());
  if (preset) form.append("preset", preset);
  return form;
}
