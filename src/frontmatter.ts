import matter from "gray-matter";

function refuseToRun(): never {
  throw new Error("JavaScript frontmatter is not allowed");
}

/**
 * Splits a Markdown file into its YAML frontmatter and body. Always use this instead of
 * calling gray-matter directly: by default it runs frontmatter that opens with `---js`.
 */
export function parseFrontmatter(content: string): { data: Record<string, any>; body: string } {
  const file = matter(content, { language: "yaml", engines: { javascript: refuseToRun } });
  // gray-matter sets no language for an empty file
  if (file.language && !/^ya?ml$/i.test(file.language)) {
    throw new Error(`Frontmatter must be YAML, not ${JSON.stringify(file.language)}`);
  }
  const data = (file.data ?? {}) as Record<string, unknown>;
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Frontmatter must be a set of fields, such as `name: My memory`");
  }
  return { data, body: file.content };
}

export function stringifyFrontmatter(body: string, data: object): string {
  // Given a string, gray-matter would parse the body as a file with its own frontmatter
  return matter.stringify({ content: body }, data);
}
