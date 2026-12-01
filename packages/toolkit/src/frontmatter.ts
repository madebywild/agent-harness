import matter from "gray-matter";

/** Only pass a plain YAML delimiter to gray-matter. Native files cannot select a parser. */
export function parseFrontmatter(source: string): { content: string; data: Record<string, unknown> } {
  const text = source.replace(/^\uFEFF/u, "");
  const header = /^---(?!-)([^\n]*)(?:\n|$)/u.exec(text);
  if (!header) return { content: text, data: {} };
  const language = header[1]?.trim().toLowerCase();
  if (language && language !== "yaml" && language !== "yml") throw new Error("Frontmatter must use YAML");
  const parsed = matter("---\n" + text.slice(header[0].length), {});
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    throw new Error("Frontmatter must be a YAML object");
  }
  return { content: parsed.content, data: parsed.data };
}
