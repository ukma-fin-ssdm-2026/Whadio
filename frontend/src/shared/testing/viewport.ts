import { vi } from "vitest";

export function stubViewportWidth(width: number) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*([\d.]+)px/.exec(query)?.[1];
    const max = /max-width:\s*([\d.]+)px/.exec(query)?.[1];
    const below = /width\s*<\s*([\d.]+)px/.exec(query)?.[1];
    const above = /width\s*>\s*([\d.]+)px/.exec(query)?.[1];
    return {
      matches:
        (!min || width >= Number(min)) &&
        (!max || width <= Number(max)) &&
        (!below || width < Number(below)) &&
        (!above || width > Number(above)),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    };
  });
}
