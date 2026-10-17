import { fromBufferPromise } from "yauzl";
import { parseDocument } from "yaml";
import { crc32 } from "node:zlib";
import { z } from "zod";
import { SkillPackage, SkillResourcePath } from "@dsh-agent/contracts";
import { CatalogError } from "./repository.js";

export const MAX_SKILL_ARCHIVE_BYTES = 256 * 1024;
const frontmatter = z.object({ name: SkillPackage.shape.name, description: SkillPackage.shape.description,
  "disable-model-invocation": z.boolean().optional(), "user-invocable": z.boolean().optional(),
  license: z.string().max(2000).optional(), compatibility: z.string().max(1000).optional(),
  metadata: z.record(z.string().max(100), z.string().max(1000)).optional(),
}).strict();

// No filesystem extraction, subprocesses, URLs or user plugins. Bound both declared and actual inflated bytes.
export async function parseSkillArchive(archive: Buffer): Promise<z.infer<typeof SkillPackage>> {
  try {
    if (!archive.length || archive.length > MAX_SKILL_ARCHIVE_BYTES) throw new Error("archive size");
    const zip = await fromBufferPromise(archive, { strictFileNames: true, validateEntrySizes: true });
    const entries = new Map<string, string>(), names = new Set<string>(); let total = 0, count = 0;
    try {
      if (zip.entryCount > 50) throw new Error("too many entries");
      for await (const entry of zip.eachEntry()) {
        const path = entry.fileName, dir = path.endsWith("/"), parts = (dir ? path.slice(0, -1) : path).split("/");
        if (++count > 50 || path.length > 240 || !/^[A-Za-z0-9_./-]+$/.test(path) ||
          parts.some(p => !p || p === "." || p === ".." || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)) ||
          names.has(path.toLowerCase()) || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) throw new Error("unsafe entry");
        names.add(path.toLowerCase());
        const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
        if (mode && mode !== (dir ? 0x4000 : 0x8000)) throw new Error("special file");
        if (dir) { if (entry.uncompressedSize) throw new Error("directory data"); continue; }
        if (entries.size >= 21 || entry.uncompressedSize > 32768 || (total += entry.uncompressedSize) > 128 * 1024 ||
          entry.uncompressedSize > Math.max(1024, entry.compressedSize * 100)) throw new Error("expansion limit");
        const stream = await zip.openReadStreamPromise(entry), chunks: Buffer[] = []; let size = 0;
        try {
          for await (const chunk of stream) {
            size += chunk.length; if (size > entry.uncompressedSize || size > 32768) throw new Error("size mismatch");
            chunks.push(Buffer.from(chunk));
          }
        } finally { stream.destroy(); }
        const bytes = Buffer.concat(chunks);
        if (size !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) throw new Error("corrupt content");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error("binary content");
        entries.set(path, text);
      }
    } finally { zip.close(); }
    const manifests = [...entries.keys()].filter(path => path === "SKILL.md" || /^[a-z0-9]+(?:-[a-z0-9]+)*\/SKILL\.md$/.test(path));
    if (manifests.length !== 1) throw new Error("one SKILL.md required");
    const manifest = manifests[0]!, prefix = manifest.slice(0, -8), resources = [];
    for (const [path, content] of entries) {
      if (path === manifest) continue;
      if (!path.startsWith(prefix)) throw new Error("outside package");
      resources.push({ path: SkillResourcePath.parse(path.slice(prefix.length)), content });
    }
    const source = entries.get(manifest)!.replace(/\r\n/g, "\n"), match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(source);
    if (!match || match[1]!.length > 8000) throw new Error("frontmatter required");
    const doc = parseDocument(match[1]!, { schema: "core", uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) throw new Error("invalid metadata");
    const metadata = frontmatter.parse(doc.toJS({ maxAliasCount: 0 }));
    if (prefix && prefix !== metadata.name + "/") throw new Error("directory/name mismatch");
    return SkillPackage.parse({ name: metadata.name, description: metadata.description, instructions: match[2]!.trim(),
      resources: resources.sort((a, b) => a.path.localeCompare(b.path)),
      invocation: { modelInvocable: !metadata["disable-model-invocation"], userInvocable: metadata["user-invocable"] ?? true } });
  } catch { throw new CatalogError(400, "INVALID_REQUEST"); }
}
