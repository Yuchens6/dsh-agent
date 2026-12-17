import { z } from "zod";
import { modelGate } from "./model-gate.js";

const limit = z.coerce.number().int().positive().optional();
const options = z.object({
  IMAGE_CONCURRENCY: limit, PRESENTATION_CONCURRENCY: limit, WORKSPACE_CONCURRENCY: limit,
});

export function toolLimits(env = process.env) {
  const settings = options.parse(env);
  function local(max?: number) { return max ? modelGate(max, {}) : undefined; }
  const images = local(settings.IMAGE_CONCURRENCY);
  const presentations = local(settings.PRESENTATION_CONCURRENCY);
  const workspace = local(settings.WORKSPACE_CONCURRENCY);
  return (name: string) => {
    if (name.startsWith("image.")) return images;
    if (name.startsWith("presentation.") || name === "ppt.workflow" || name === "courseware.build") return presentations;
    if (name.startsWith("workspace.") || name === "attachment.read") return workspace;
  };
}
