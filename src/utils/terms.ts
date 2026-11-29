// S&K terstruktur (events.terms): [{ title, items[] }]. Klien lama (web & mobile) membaca
// terms_conditions berupa HTML, jadi server merender HTML dengan teks yang di-escape.
export type TermsGroup = { title: string; items: string[] };

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export function parseTerms(raw: unknown): TermsGroup[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((g): g is { title?: unknown; items?: unknown } => !!g && typeof g === "object")
    .map((g) => ({
      title: typeof g.title === "string" ? g.title : "",
      items: Array.isArray(g.items) ? g.items.filter((i): i is string => typeof i === "string" && i.trim() !== "") : [],
    }))
    .filter((g) => g.title.trim() !== "" || g.items.length > 0);
}

export function termsToHtml(groups: TermsGroup[]): string {
  return groups
    .map((g) => {
      const title = g.title.trim() ? `<h3>${escapeHtml(g.title.trim())}</h3>` : "";
      const items = g.items.length ? `<ol>${g.items.map((i) => `<li>${escapeHtml(i.trim())}</li>`).join("")}</ol>` : "";
      return title + items;
    })
    .join("");
}
