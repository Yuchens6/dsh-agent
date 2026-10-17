import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { skillZip } from "../../tests/skill-fixture.mjs";
const base = new URL("../../docs/examples/independent-review/", import.meta.url);
const files = await Promise.all(["SKILL.md", "references/checklist.md"].map(async path => ({ path, content: await readFile(new URL(path, base), "utf8") })));
const path = new URL("../../docs/examples/independent-review.zip", import.meta.url);
await writeFile(path, skillZip(files));
console.log(fileURLToPath(path));
