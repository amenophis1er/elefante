import { MAX_NAME_LENGTH, type Memory, type MemoryType } from "./types.js";
import { parseFrontmatter } from "./frontmatter.js";

// People edit memory files by hand, so a field can be missing or hold any kind of YAML value.

/** Text for any value, or null when there is none. */
function toText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return toDate(value)?.replace("T00:00:00.000Z", "") ?? null;
  // Kept readable instead of dropped: without its profile, a project memory would show up everywhere
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return text.trim() === "" ? null : text;
}

/** YAML reads an unquoted timestamp as a date. Everything here is compared as ISO text. */
function toDate(value: unknown): string | null {
  if (!(value instanceof Date) && typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toNumber(value: unknown): number {
  const number = typeof value === "string" ? parseFloat(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : 0;
}

function toTags(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [value];
  return list.flatMap((tag) => toText(tag)?.trim() ?? []);
}

function nameFromBody(body: string): string | null {
  const line = body.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
  if (!line) return null;
  return line.length > MAX_NAME_LENGTH ? `${line.slice(0, MAX_NAME_LENGTH - 3)}...` : line;
}

/**
 * The file's location decides its ID and type. Frontmatter can disagree after a hand edit,
 * or be hostile, and trusting it would make update and delete act on another file.
 * Throws when the frontmatter can't be read at all. `modified` stands in for missing dates.
 */
export function parseMemoryFile(content: string, type: MemoryType, id: string, modified = new Date(0)): Memory {
  const { data, body: rawBody } = parseFrontmatter(content);
  const body = rawBody.trim();
  const created = toDate(data.created_at);
  const updated = toDate(data.updated_at);
  return {
    id,
    type,
    name: toText(data.name) ?? nameFromBody(body) ?? id,
    body,
    description: toText(data.description),
    profile: toText(data.profile),
    importance: toNumber(data.importance),
    tags: toTags(data.tags),
    created_at: created ?? updated ?? modified.toISOString(),
    updated_at: updated ?? created ?? modified.toISOString(),
    last_accessed_at: toDate(data.last_accessed_at),
    author: toText(data.author) ?? "unknown",
    access_count: Math.max(0, Math.trunc(toNumber(data.access_count))),
  };
}
