import { describe, it, expect, afterEach } from "vitest";
import { parseFrontmatter, stringifyFrontmatter, updateFrontmatter } from "../../src/frontmatter.js";

const flags = globalThis as { frontmatterRan?: boolean };
const CODE = "{ name: (globalThis.frontmatterRan = true) }";

describe("frontmatter", () => {
  afterEach(() => {
    delete flags.frontmatterRan;
  });

  it.each([
    "---js\n",
    "---JS\n",
    "--- javascript \n",
    "---js\r\n",
    "---\rjs\n",
    "\uFEFF---js\n",
  ])("never runs JavaScript frontmatter opened with %j", (open) => {
    // Twice, because gray-matter can answer a repeated call from its cache
    for (let i = 0; i < 2; i++) {
      expect(() => parseFrontmatter(`${open}${CODE}\n---\nbody`)).toThrow("not allowed");
    }
    expect(flags.frontmatterRan).toBeUndefined();
  });

  it.each(["json", "coffee", "toml", "constructor", "__proto__"])("rejects %s frontmatter", (language) => {
    expect(() => parseFrontmatter(`---${language}\n{"name": "x"}\n---\nbody`)).toThrow();
  });

  it.each(["---\n", "---yaml\n", "---YML\n", "---\r\n", "\uFEFF---\n"])("reads YAML opened with %j", (open) => {
    expect(parseFrontmatter(`${open}name: x\n---\nbody`)).toEqual({ data: { name: "x" }, body: "body" });
  });

  it("reads a file without frontmatter as all body", () => {
    expect(parseFrontmatter("just text")).toEqual({ data: {}, body: "just text" });
    expect(parseFrontmatter("")).toEqual({ data: {}, body: "" });
  });

  it("writes the body as given, even when it looks like frontmatter", () => {
    for (const body of [`---js\n${CODE}\n---\nhello\n`, "---\ntitle: mine\n---\nrest\n", "---\n", "text\n", "\n"]) {
      const file = stringifyFrontmatter(body, { name: "x", note: "a\n---\nb" });
      expect(parseFrontmatter(file)).toEqual({ data: { name: "x", note: "a\n---\nb" }, body });
    }
    expect(flags.frontmatterRan).toBeUndefined();
  });
});

describe("updateFrontmatter", () => {
  const update = (frontmatter: string) => {
    const text = updateFrontmatter(`---\n${frontmatter}\n---\nold\n`, "new\n---\ntext", { name: "New", tags: ["a"] }, (f) => ["name", "tags"].includes(f));
    return { text, ...parseFrontmatter(text) };
  };

  it.each([
    ["name: x\nversion: 3.10\nbuild: 007\nwhen: 12:30", "version: 3.10\nbuild: 007\nwhen: 12:30\n---\n"],
    ["note: |\n  a\n  ---\n  name: Injected\nname: x", "note: |\n  a\n  ---\n  name: Injected\n---\n"],
    ["'name': x\n\"other: key\": 1", '"other: key": 1\n---\n'],
  ])("keeps unknown fields as written: %j", (frontmatter, kept) => {
    const { text, data, body } = update(frontmatter);
    expect(text).toContain(kept);
    expect(data).toMatchObject({ name: "New", tags: ["a"] });
    expect(body.trim()).toBe("new\n---\ntext");
  });

  it("keeps their values when an alias refers to a field that changed", () => {
    expect(update("name: &n Old\nalso: *n").data).toEqual({ name: "New", tags: ["a"], also: "Old" });
    expect(update("base: &b { name: Merged, extra: 1 }\n<<: *b").data).toMatchObject({ name: "New", extra: 1 });
  });
});
