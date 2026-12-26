import { MAX_NAME_LENGTH, type Memory, type MemoryType } from "./types.js";
import { parseFrontmatter, readFieldsAsText } from "./frontmatter.js";

// People edit memory files by hand, so a field can be missing or hold any kind of YAML value.

const MAX_STRUCTURE = 10_000;

/** YAML aliases let a tiny file stand for gigabytes of text. Throws before it is written out. */
function checkSize(value: unknown, budget: { left: number }): void {
  budget.left -= typeof value === "string" ? value.length + 1 : 1;
  if (budget.left < 0) throw new Error("a field holds too much data");
  if (typeof value !== "object" || value === null) return;
  for (const [key, item] of Object.entries(value)) {
    checkSize(key, budget);
    checkSize(item, budget);
  }
}

/** Text for any value, or null when there is none. `written` is how the file has it. */
function toText(value: unknown, written?: unknown, budget = { left: MAX_STRUCTURE }): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return toDate(value)?.replace("T00:00:00.000Z", "") ?? null;
  // Kept readable instead of dropped: without its profile, a project memory would show up everywhere
  if (typeof value === "object") checkSize(value, budget);
  const text =
    typeof value === "object" ? JSON.stringify(value)
    : typeof value === "number" && typeof written === "string" ? written // 3.10 is not 3.1 in a tag
    : String(value);
  return text.trim() === "" ? null : text;
}

/** YAML reads an unquoted timestamp as a date. Everything here is compared as ISO text. */
function toDate(value: unknown): string | null {
  if (!(value instanceof Date) && typeof value !== "string") return null;
  // Without a time zone, YAML means UTC, but JavaScript the computer's own
  const isLocal = typeof value === "string" && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(value.trim());
  const date = new Date(isLocal ? `${value.trim().replace(" ", "T")}Z` : value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toNumber(value: unknown): number {
  const number = typeof value === "string" ? parseFloat(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : 0;
}

function toTags(value: unknown, written: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [value];
  const budget = { left: MAX_STRUCTURE };
  return list.flatMap((tag, i) => toText(tag, Array.isArray(written) ? written[i] : written, budget)?.trim() ?? []);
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
  const hasNumber = [data.name, data.description, data.profile, data.author, data.tags].flat().some((v) => typeof v === "number");
  const written = hasNumber ? readFieldsAsText(content) : {};
  const profile = toText(data.profile, written.profile);
  const created = toDate(data.created_at);
  const updated = toDate(data.updated_at);
  return {
    id,
    type,
    name: toText(data.name, written.name) ?? nameFromBody(body) ?? id,
    body,
    description: toText(data.description, written.description),
    profile: profile === "global" ? null : profile,
    importance: toNumber(data.importance),
    tags: toTags(data.tags, written.tags),
    created_at: created ?? updated ?? modified.toISOString(),
    updated_at: updated ?? created ?? modified.toISOString(),
    last_accessed_at: toDate(data.last_accessed_at),
    author: toText(data.author, written.author) ?? "unknown",
    access_count: Math.max(0, Math.trunc(toNumber(data.access_count))),
  };
}
