import type { MemoryOperation, MemoryPolicy } from "@dsh-agent/contracts";

export const normalize = (v: string) => v.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
export function sensitive(v: string) {
  return /(?:密码|口令|验证码|私钥|密钥|password|passphrase|api[\s_-]*key|access[\s_-]*token|authorization|bearer\s+|secret\s*[:=]|sk-[\w-]{12,}|-----BEGIN .*PRIVATE KEY)/iu.test(v.normalize("NFKC"));
}
export function priority(policy: MemoryPolicy, category: string) {
  return policy.categories.find(c => normalize(c.name) === normalize(category))?.priority ?? 5;
}
export function allowed(policy: MemoryPolicy, category: string, key: string, content: string) {
  const text = normalize([category, key, content].join(" "));
  if (sensitive(text) || policy.exclude.some(term => text.includes(normalize(term)))) return false;
  return policy.mode !== "strict" || policy.categories.some(c => normalize(c.name) === normalize(category));
}
export function mayWrite(policy: MemoryPolicy, op: Extract<MemoryOperation, {action:"save"|"update"}>, message: string) {
  const current = normalize(message);
  if (!normalize(op.evidence) || !policy.autoRemember || sensitive(message) || sensitive(op.content) ||
      !current.includes(normalize(op.evidence)) || /(?:不要|别|不用|无需|勿|禁止|不许|不想)(?:帮我|给我|你|再|让你)?(?:记|保存|存)|do not (remember|save)|don't (remember|save)/iu.test(current)) return false;
  if (policy.mode === "explicit" && !/记住|记下来|记一下|保存到记忆|加入记忆|\bremember\b|save (this )?to memory/iu.test(current)) return false;
  if (!policy.rememberCorrections && op.action === "update") return false;
  if (!policy.rememberNegativePreferences && (op.negative || /不喜欢|不希望|讨厌|不想要|dislike|hate|do not like|don't like/i.test(op.content+op.evidence))) return false;
  return !policy.exclude.some(term => normalize(op.evidence).includes(normalize(term)));
}

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
export function terms(query: string) {
  const words = [...segmenter.segment(normalize(query.slice(0, 1024)))]
    .filter(s => s.isWordLike && s.segment.length > 1).map(s => s.segment);
  return [...new Set([normalize(query.slice(0,500)), ...words])].filter(Boolean).slice(0, 24);
}
