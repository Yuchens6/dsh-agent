import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-tools";
import { PresentationExport, PresentationExportResult } from "@dsh-agent/contracts";
import { z } from "zod";

export const name = "dsh-pptagent";
export const inject = ["tools"];

export interface Config {
  exportSlides(input: PresentationExport, signal: AbortSignal): Promise<z.infer<typeof PresentationExportResult>>;
}

export function apply(ctx: Context, config: Config) {
  const parameters = z.toJSONSchema(PresentationExport);
  delete parameters.$schema;
  ctx.effect(() => ctx.tools.register({
    name: "presentation_export",
    description: "Export ordered HTML slides as an editable PPTX draft with PPTAgent. " +
      "Use versioned workspace HTML paths returned by workspace tools. Use static, self-contained HTML/CSS " +
      "without scripts, resource URLs or images. The 16:9 viewport is 1280x720 and 4:3 is 960x720. " +
      "Set expectedVersion=null for a new output, or supply its current version to replace it. " +
      "Requires acceptance of an unreviewed draft. Report the saved path and draft status to the user.",
    parameters,
    output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: String(value) }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const result = await config.exportSlides(PresentationExport.parse(args), exec.signal);
      return JSON.stringify(PresentationExportResult.parse(result));
    },
  }));
}
