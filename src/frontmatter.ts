import { isDeepStrictEqual } from "node:util";
import matter from "gray-matter";
import yaml from "js-yaml";
import YAML from "yaml";

function refuseToRun(): never {
  throw new Error("JavaScript frontmatter is not allowed");
}

/**
 * YAML aliases let a tiny file stand for gigabytes of text. Throws when the fields hold much
 * more than the file does, before anything writes them out.
 */
function checkSize(fields: unknown, fileLength: number): void {
  let left = 2 * fileLength + 10_000;
  const visit = (value: unknown) => {
    left -= 1 + (typeof value === "string" || value instanceof Uint8Array ? value.length
      : typeof value === "number" || typeof value === "boolean" ? String(value).length
      : value instanceof Date ? 10
      : 0);
    if (left < 0) throw new Error("its YAML aliases stand for too much data");
    if (typeof value !== "object" || value === null || value instanceof Uint8Array) return;
    if (Array.isArray(value)) return value.forEach(visit);
    for (const key in value) {
      left -= key.length;
      visit((value as Record<string, unknown>)[key]);
    }
  };
  visit(fields);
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
  checkSize(data, content.length);
  return { data, body: file.content };
}

// gray-matter's own parser, so that merges, aliases and duplicates mean the same, but every value
// is the text in the file. Tags are accepted and otherwise ignored.
const tag = (name: string, kind: "scalar" | "sequence" | "mapping") => new yaml.Type(`tag:yaml.org,2002:${name}`, { kind });
const AS_TEXT = new yaml.Schema({
  include: [yaml.FAILSAFE_SCHEMA],
  implicit: [new yaml.Type("tag:yaml.org,2002:merge", { kind: "scalar", resolve: (text: unknown) => text === "<<" })],
  explicit: [
    ...["null", "bool", "int", "float", "timestamp", "binary"].map((name) => tag(name, "scalar")),
    ...["omap", "pairs"].map((name) => tag(name, "sequence")),
    tag("set", "mapping"),
  ],
});

/** The fields as they are written, all text: `3.10` stays "3.10". Empty when that can't be told. */
export function readFieldsAsText(content: string): Record<string, unknown> {
  const parse = (text: string) => (yaml.safeLoad(text, { schema: AS_TEXT }) ?? {}) as object;
  try {
    return matter(content, { language: "yaml", engines: { javascript: refuseToRun, yaml: { parse } } }).data;
  } catch {
    return {};
  }
}

export function stringifyFrontmatter(body: string, data: object): string {
  // Given a string, gray-matter would parse the body as a file with its own frontmatter
  return matter.stringify({ content: body }, data);
}

/**
 * A new version of `original` with this body and these fields. Fields that aren't `ours` stay
 * exactly as they are written there, for the people and programs that put them there.
 */
export function updateFrontmatter(original: string, body: string, fields: object, ours: (field: string) => boolean): string {
  const theirs = Object.fromEntries(Object.entries(parseFrontmatter(original).data).filter(([field]) => !ours(field)));
  if (Object.keys(theirs).length === 0) return stringifyFrontmatter(body, fields);
  const plain = stringifyFrontmatter(body, { ...fields, ...theirs });
  try {
    const { matter: header } = matter(original, { language: "yaml", engines: { javascript: refuseToRun } });
    const document = YAML.parseDocument(header, { schema: "failsafe", uniqueKeys: false, logLevel: "error" });
    if (!YAML.isMap(document.contents)) return plain;
    document.contents.items = document.contents.items.filter(({ key }) => !ours(String(YAML.isScalar(key) ? key.value : key)));
    const kept = document.toString({ lineWidth: 0 });
    const updated = stringifyFrontmatter(body, fields).replace(/\n---\n/, () => `\n${kept.trimEnd()}\n---\n`);
    // Aliases and merge keys can refer to a field that is gone now
    return isDeepStrictEqual(parseFrontmatter(updated), parseFrontmatter(plain)) ? updated : plain;
  } catch {
    return plain;
  }
}
