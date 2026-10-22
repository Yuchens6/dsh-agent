// V8 serialize() is appropriate for VALUES but does not guarantee identical bytes
// for equal keys (e.g. packed vs holey arrays). Use a typed, deterministic key encoding.
export function cacheKey(value: unknown): string {
  const visiting = new Set<object>();
  function encode(item: unknown): unknown {
    if (item === null) return ["null"];
    switch (typeof item) {
      case "undefined": return ["undefined"];
      case "string": return ["string", item];
      case "boolean": return ["boolean", item];
      case "bigint": return ["bigint", String(item)];
      case "number": return ["number", Object.is(item, -0) ? "-0" : String(item)];
      case "object": {
        if (visiting.has(item)) throw new Error("Cyclic cache key");
        visiting.add(item);
        try {
          if (item instanceof Date) return ["date", item.toISOString()];
          if (Buffer.isBuffer(item)) return ["buffer", item.toString("base64")];
          if (Array.isArray(item)) return ["array", Array.from(item, encode)];
          if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error("Unsupported cache key");
          if (Object.getOwnPropertySymbols(item).length) throw new Error("Symbol cache key");
          return ["object", Object.keys(item).sort().map(key => [key, encode((item as Record<string, unknown>)[key])])];
        } finally { visiting.delete(item); }
      }
      default: throw new Error("Unsupported cache key");
    }
  }
  return JSON.stringify(encode(value));
}
