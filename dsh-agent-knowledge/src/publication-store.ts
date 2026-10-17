import { mkdir, readFile, writeFile, lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalJson, preparePublication, type Publication } from "./publication.js";

export async function readJsonFile(path: string, maxBytes: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) throw new Error("INVALID_PUBLICATION_FILE");
  const body = await readFile(path);
  if (body.length > maxBytes) throw new Error("INVALID_PUBLICATION_FILE");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
}
export async function readPublication(directory: string): Promise<Publication> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("INVALID_PUBLICATION_DIRECTORY");
  const publication = preparePublication(await readJsonFile(resolve(directory, "annotation.json"), 16 * 1024 * 1024));
  const expected: Record<string, unknown> = { "manifest.json": publication.manifest, "postgres.json": publication.postgres,
    "lightrag.json": publication.lightrag, "mapping.json": publication.mapping };
  for (const [file, content] of Object.entries(expected)) {
    if (canonicalJson(await readJsonFile(resolve(directory, file), 64 * 1024 * 1024)) !== canonicalJson(content)) throw new Error("PUBLICATION_INTEGRITY_ERROR");
  }
  return publication;
}
export async function writePublication(output: string, publication: Publication) {
  const checked = preparePublication(publication.annotation);
  if (canonicalJson(checked) !== canonicalJson(publication)) throw new Error("PUBLICATION_INTEGRITY_ERROR");
  await mkdir(output, { recursive: true, mode: 0o700 });
  const claim = resolve(output, "revision-" + publication.manifest.releaseId.split("_v")[0] + "-" + publication.manifest.version + ".json");
  try { await writeFile(claim, JSON.stringify({ digest: publication.manifest.digest }) + "\n", { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await readJsonFile(claim, 1024)).digest !== publication.manifest.digest) throw new Error("ANNOTATION_VERSION_CONFLICT");
  }
  const directory = resolve(output, publication.manifest.releaseId);
  try { await mkdir(directory, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = await readPublication(directory);
    if (canonicalJson(previous) !== canonicalJson(publication)) throw new Error("PUBLICATION_CONFLICT");
    return directory;
  }
  // Manifest written last is the completion marker. A partial directory is never trusted/replaced.
  for (const [file, content] of Object.entries({ "annotation.json": publication.annotation, "postgres.json": publication.postgres,
    "lightrag.json": publication.lightrag, "mapping.json": publication.mapping, "manifest.json": publication.manifest })) {
    await writeFile(resolve(directory, file), canonicalJson(content) + "\n", { flag: "wx", mode: 0o600 });
  }
  return directory;
}
