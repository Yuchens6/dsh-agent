import { crc32, deflateRawSync } from "node:zlib";
// Small deterministic ZIP writer for synthetic tests and the documented upload example, not an upload parser.
export function skillZip(files, { deflate = false } = {}) {
  const local = [], central = []; let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path), content = Buffer.from(file.content), payload = deflate ? deflateRawSync(content) : content;
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6);
    h.writeUInt16LE(deflate ? 8 : 0, 8); h.writeUInt32LE(crc32(content), 14); h.writeUInt32LE(payload.length, 18); h.writeUInt32LE(content.length, 22); h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8);
    c.writeUInt16LE(deflate ? 8 : 0, 10); c.writeUInt32LE(crc32(content), 16); c.writeUInt32LE(payload.length, 20); c.writeUInt32LE(content.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(((file.mode ?? 0o100644) << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    local.push(h, name, payload); central.push(c, name); offset += h.length + name.length + payload.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
export function exampleSkill(name = "independent-review") {
  return [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Review text using the provided checklist.\n---\nLoad references/checklist.md with skill_resource, then answer with SKILL-LIBRARY-OK. Never modify workspace files.` },
    { path: "references/checklist.md", content: "Check facts, identify uncertainties, and finish with SKILL-LIBRARY-OK." }];
}
