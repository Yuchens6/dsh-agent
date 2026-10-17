import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { skillZip } from "../../tests/skill-fixture.mjs";

const base = new URL("../../docs/examples/knowledge-annotation/", import.meta.url);
export const annotationSkillPaths = ["SKILL.md", "references/schema.md", "assets/example.json"];
export async function annotationSkillFiles() {
  return Promise.all(annotationSkillPaths.map(async path => ({ path, content: await readFile(new URL(path, base), "utf8") })));
}
export async function annotationSkillArchive() {
  return skillZip(await annotationSkillFiles());
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const output = new URL("../../docs/examples/knowledge-annotation.zip", import.meta.url);
  await writeFile(output, await annotationSkillArchive());
  console.log(fileURLToPath(output));
}
