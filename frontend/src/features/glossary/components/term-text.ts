import { z } from "zod";

// Code points, as the server counts them; `length` would count UTF-16 units.
export const fitsIn = (value: string, max = 200) => [...value].length <= max;

export const tooLong = (max = 200) => `Use ${max} characters or fewer`;

export const termText = (max = 200) =>
  z
    .string()
    .trim()
    .refine((value) => fitsIn(value, max), tooLong(max));
