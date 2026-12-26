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
    ['updated_at: "2026-04-14T10:30:00"', "2026-04-14T10:30:00.000Z", "2026-04-14T10:30:00.000Z"],
    ["updated_at: 2026-04-14 10:30", "2026-04-14T10:30:00.000Z", "2026-04-14T10:30:00.000Z"],
    ["name: x", MODIFIED.toISOString(), MODIFIED.toISOString()],
  ])("dates: %j", (frontmatter, created_at, updated_at) => {
    expect(parse(frontmatter)).toMatchObject({ created_at, updated_at });
  });

  it.each([
    ["name: 2026", "2026"],
    ["name: 2026-04-14", "2026-04-14"],
    ["name: false", "false"],
    ["name: 1.10", "1.10"],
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
    ["tags: [python, 3.10, 007, 12:30, 1_000, 0x1F, 1e3]", ["python", "3.10", "007", "12:30", "1_000", "0x1F", "1e3"]],
    ["tags: 1.10", ["1.10"]],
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

  it("keeps numbers as written next to fields that can't be read as text", () => {
    expect(parse("custom: !!set {a: null}\ntags: [3.10]").tags).toEqual(["3.10"]);
    expect(parse(`s: &s [1]\nmany: [${"*s, ".repeat(300)}]\ntags: [3.10]`).tags).toEqual(["3.10"]);
  });

  it("reads a file with thousands of aliases quickly", () => {
    const start = Date.now();
    const aliases = Array.from({ length: 5_000 }, (_, i) => `k${i}: *a`).join("\n");
    expect(parse(`name: 1.10\na: &a x\n${aliases}`).name).toBe("1.10");
    expect(parse(`name: 1.10\na: &a {x: y}\n${"<<: *a\n".repeat(5_000)}`).name).toBe("1.10");
    expect(Date.now() - start).toBeLessThan(1_500);
  });

  it("counts long numbers behind aliases by their length", () => {
    const numbers = Array(1_000).fill("1.7976931348623157e+308").join(", ");
    expect(() => parse(`x: &a [${numbers}]\ntags: [${"*a, ".repeat(100)}]\nnote: ${"n".repeat(100_000)}`)).toThrow("too much data");
  });

  it("accepts long compact lists and binary data, which have no aliases", () => {
    expect(parse(`tags: [${"a,".repeat(6_000)}]`).tags).toHaveLength(6_000);
    expect(() => parse(`data: [${"1,".repeat(12_000)}]`)).not.toThrow();
    expect(() => parse(`data: !!binary ${"AAAA".repeat(3_000)}`)).not.toThrow();
  });

  it("keeps numbers as written through nested merges and next to any tag", () => {
    expect(parse("a: &a { profile: 3.10 }\nb: &b { <<: *a }\n<<: *b").profile).toBe("3.10");
    expect(parse("a: &a { profile: 3.10 }\nb: &b { <<: *a, profile: 4.10 }\n<<: [*b, *a]").profile).toBe("4.10");
    const tagged = "x: !!omap [a: 1]\ny: !!pairs [a: 1]\nz: !!binary AAAA\nw: !!int 3\nv: !!null ~\nu: !!timestamp 2026-01-01";
    expect(parse(`${tagged}\ntags: [3.10]`).tags).toEqual(["3.10"]);
  });

  it("does not take a quoted << for a merge", () => {
    expect(parse('"<<": { profile: Wrong }\n<<: { profile: 3.10 }').profile).toBe("3.10");
  });

  it("keeps numbers as written when they come from a merge", () => {
    expect(parse("a: &a { profile: 1.10, author: 2.0 }\nb: &b { profile: 1.20 }\n<<: [*a, *b]\nauthor: 3.0")).toMatchObject({ profile: "1.10", author: "3.0" });
    expect(parse("base: &b { tags: [3.10], profile: 3.10 }\n<<: *b")).toMatchObject({ tags: ["3.10"], profile: "3.10" });
  });

  it("reads `profile: global` as no profile", () => {
    expect(parse("profile: global").profile).toBeNull();
  });

  it.each(["name", "tags", "profile"])("refuses a tiny file that stands for gigabytes: %s", (field) => {
    const levels = Array.from({ length: 9 }, (_, i) => `a${i}: &a${i} [${Array(9).fill(i ? `*a${i - 1}` : '"lol"').join(", ")}]`);
    expect(() => parse(`${levels.join("\n")}\n${field}: *a8`)).toThrow("too much data");
    expect(() => parse(`s: &s "${"x".repeat(9_000)}"\n${field}: [${"*s, ".repeat(100)}]`)).toThrow("too much data");
    expect(() => parse(`a: &a [*a]\n${field}: *a`)).toThrow();
  });

  it.each(["just text", "- a\n- b", "name: [", "a: 1\na: 2"])("refuses frontmatter that isn't a set of fields: %j", (frontmatter) => {
    expect(() => parse(frontmatter)).toThrow();
  });
});
