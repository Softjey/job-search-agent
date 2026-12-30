import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS = join(dirname(fileURLToPath(import.meta.url)), "..", ".claude", "skills");
const WITH_REFERENCE = readdirSync(SKILLS).filter((name) => existsSync(join(SKILLS, name, "reference"))).sort();

// A SKILL.md names every file in its reference/ folder, and every one it names exists.
describe("reference files and their triggers match", () => {
  it.each(WITH_REFERENCE)("in %s", (skill) => {
    const text = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
    const named = new Set([...text.matchAll(/(?<![\w/-])reference\/([\w-]+\.md)/g)].map(([, name]) => name));
    const present = readdirSync(join(SKILLS, skill, "reference")).filter((name) => name.endsWith(".md"));
    expect([...named].sort()).toEqual(present.sort());
  });
});
