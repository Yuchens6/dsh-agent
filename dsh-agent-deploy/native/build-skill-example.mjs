import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { skillZip } from "../../tests/skill-fixture.mjs";
const examples = {
  "slide-art-direction": ["SKILL.md", "references/art-direction.md"],
  "independent-review": ["SKILL.md", "references/checklist.md"],
  "ppt-master": ["SKILL.md", "references/layout.md", "references/LICENSE.txt"],
};
const name = process.argv[2] ?? "independent-review";
if (!Object.hasOwn(examples, name)) throw new Error("Unknown skill example");
const base = new URL(`../../docs/examples/${name}/`, import.meta.url);
const files = await Promise.all(examples[name].map(async path => ({
  path, content: (await readFile(new URL(path, base), "utf8")).replaceAll("\r\n", "\n"),
})));
const path = new URL(`../../docs/examples/${name}.zip`, import.meta.url);
await writeFile(path, skillZip(files));
console.log(fileURLToPath(path));
