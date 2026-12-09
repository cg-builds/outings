import { join } from "node:path";

/** Self-hosted fonts from the @fontsource packages, served at /fonts/<file>. Latin subset only. */
const FILES = [
  ["bowlby-one", "bowlby-one-latin-400-normal.woff2"],
  ["courier-prime", "courier-prime-latin-400-normal.woff2"],
  ["courier-prime", "courier-prime-latin-400-italic.woff2"],
  ["courier-prime", "courier-prime-latin-700-normal.woff2"],
  ["caveat", "caveat-latin-500-normal.woff2"],
  ["caveat", "caveat-latin-700-normal.woff2"],
] as const;

const root = join(import.meta.dirname, "..", "..");

/** URL path to file on disk. A fixed list, so no request can reach any other file. */
export const FONT_FILES: Record<string, string> = Object.fromEntries(
  FILES.map(([pkg, file]) => [
    `/fonts/${file}`,
    join(root, "node_modules", "@fontsource", pkg, "files", file),
  ]),
);
