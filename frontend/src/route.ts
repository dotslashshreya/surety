// Two pages in one build: the landing page, and the vault dashboard at /app.
export type Page = "landing" | "vault";

export function pageFor(pathname: string): Page {
  return /^\/app\/?$/.test(pathname) ? "vault" : "landing";
}
