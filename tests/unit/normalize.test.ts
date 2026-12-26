import { describe, expect, it } from "vitest";
import { parseMemoryFile } from "../../src/normalize.js";

const MODIFIED = new Date("2026-05-05T05:05:05Z");
const parse = (frontmatter: string, body = "Some text") =>
  parseMemoryFile(`---\n${frontmatter}\n---\n\n${body}\n`, "user", "mem_x", MODIFIED);

describe("parseMemoryFile", () => {
  it.each([
    ["created_at: 2026-04-14T10:30:00Z\nupdated_at: 2026-04-15T10:30:00Z", "2026-04-14T10:30:00.000Z", "2026-04-15T10:30:00.000Z"],
    ['created_at: "2026-04-14T10:30:00Z"\nupdated_at: 2026-04-15', "2026-04-14T10:30:00.000Z", "2026-04-15T00:00:00.000Z"],
    ["created_at: 2026-04-14T10:30:00Z", "2026-04-14T10:30:00.000Z", "2026-04-14T10:30:00.000Z"],
    ["updated_at: 2026-04-14T10:30:00Z\ncreated_at: last week", "2026-04-14T10:30:00.000Z", "2026-04-14T10:30:00.000Z"],
    ["created_at: someday\nupdated_at: [1]", MODIFIED.toISOString(), MODIFIED.toISOString()],
    ["name: x", MODIFIED.toISOString(), MODIFIED.toISOString()],
  ])("dates: %j", (frontmatter, created_at, updated_at) => {
    expect(parse(frontmatter)).toMatchObject({ created_at, updated_at });
  });

  it.each([
    ["name: 2026", "2026"],
    ["name: 2026-04-14", "2026-04-14"],
    ["name: false", "false"],
    ["name:", "Some text"],
    ["name: '  '", "Some text"],
    ["type: user", "Some text"],
  ])("name: %j", (frontmatter, name) => {
    expect(parse(frontmatter).name).toBe(name);
  });

  it("names a memory after its first line, or its ID", () => {
    expect(parse("tags: []", "\n## Coffee order\n\nFlat white").name).toBe("Coffee order");
    expect(parse("tags: []", "long ".repeat(50)).name).toHaveLength(100);
    expect(parse("tags: []", "").name).toBe("mem_x");
    expect(parseMemoryFile("Just text", "user", "mem_x").name).toBe("Just text");
  });

  it.each([
    ["tags: [2026, true, null, a b, '']", ["2026", "true", "a b"]],
    ["tags: work, home", ["work", "home"]],
    ["tags: 7", ["7"]],
    ["tags:", []],
  ])("tags: %j", (frontmatter, tags) => {
    expect(parse(frontmatter).tags).toEqual(tags);
  });

  it("other fields", () => {
    expect(parse("importance: high\nauthor: 5\ndescription: 1.5\naccess_count: -3\nlast_accessed_at: never")).toMatchObject({
      importance: 0, author: "5", description: "1.5", access_count: 0, last_accessed_at: null, profile: null,
    });
    expect(parse("importance: '4'").importance).toBe(4);
    // Must not become global, which would show it in every project
    expect(parse("profile: [owner/repo]").profile).toBe('["owner/repo"]');
  });

  it.each(["just text", "- a\n- b", "name: [", "a: 1\na: 2"])("refuses frontmatter that isn't a set of fields: %j", (frontmatter) => {
    expect(() => parse(frontmatter)).toThrow();
  });
});
