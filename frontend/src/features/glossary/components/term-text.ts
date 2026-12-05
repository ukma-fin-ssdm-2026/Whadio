import { z } from "zod";

// Code points, as the server counts them; `length` would count UTF-16 units.
export const termText = (max = 200) =>
  z
    .string()
    .trim()
    .refine((value) => [...value].length <= max, `Use ${max} characters or fewer`);
