import { describe, it, expect, afterEach } from "vitest";
import { parseFrontmatter, stringifyFrontmatter } from "../../src/frontmatter.js";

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
