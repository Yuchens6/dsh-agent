import type { Context } from "@deepseek-ai/cordis";
import SkillRegistry from "@deepseek-ai/dsh-skill";
import * as ToolSkill from "@deepseek-ai/dsh-tool-skill";
import { AgentDefinition, LibrarySkill, SkillResourcePath } from "@dsh-agent/contracts";
import { z } from "zod";
import { trackSkills } from "./skill-tracking.js";
import type { ProgressReporter } from "./progress.js";

// Catalog supplies an authorized immutable snapshot, not a host directory or user plugin.
// Discovery, invocation policy, /name gestures, rendering and loading belong to DSH.
export async function installSkills(ctx: Context, skills: AgentDefinition["skills"], library: z.infer<typeof LibrarySkill>[] = [], report:ProgressReporter=async()=>{}) {
  if (!skills.length && !library.length) return;
  // Validate even direct in-process callers before DSH's first-wins registration.
  const approved = AgentDefinition.shape.skills.parse(skills);
  const packages = z.array(LibrarySkill).max(20).parse(library);
  const names = [...approved.map(skill => skill.name ?? skill.id), ...packages.map(skill => skill.name)];
  if (new Set(names).size !== names.length || new Set(approved.map(s => s.id)).size !== approved.length) {
    throw new Error("Duplicate approved skill");
  }
  await ctx.plugin(SkillRegistry);
  trackSkills(ctx,report);
  for (const skill of approved) {
    ctx.effect(() => ctx.skills.register({
      name: skill.name ?? skill.id,
      description: skill.description ?? `Approved skill ${skill.name ?? skill.id}, version ${skill.version}. Load when requested by name.`,
      content: skill.instructions,
      source: "platform-catalog", provider: "platform-catalog",
      invocation: skill.invocation ?? { modelInvocable: true, userInvocable: true },
      resourceBase: { kind: "opaque", description: "Approved inline instructions only. No skill files, scripts, URLs or host directories are exposed. Workspace files remain subject to authorized workspace tools." },
    }));
  }
  const loaded = new Set<string>();
  if (packages.length) ctx.effect(() => ctx.skills.registerProvider(() => ({
    name: "platform-skill-library",
    list: async () => packages.map((skill, locator) => ({ name: skill.name, description: skill.description,
      source: "platform-skill-library", provider: "platform-skill-library", rank: 250, locator, invocation: skill.invocation })),
    get: async candidate => {
      const skill = packages[candidate.locator as number];
      if (!skill || skill.name !== candidate.name) return undefined;
      loaded.add(skill.name);
      return { name: skill.name, description: skill.description, content: skill.instructions,
        source: "platform-skill-library", provider: "platform-skill-library", invocation: skill.invocation,
        resourceBase: { kind: "opaque" as const, description: `Read-only text resources for ${skill.name}. Use skill_resource with name and an exact path: ${JSON.stringify(skill.resources.map(r => r.path))}. No host paths, URLs, scripts or dependency installation are available.` } };
    },
  })));
  await ctx.plugin(ToolSkill);
  if (packages.some(skill => skill.resources.length)) {
    const args = z.object({ name: z.string(), path: SkillResourcePath }).strict();
    ctx.effect(() => ctx.tools.register({ name: "skill_resource", description: "Read a text resource from an already loaded, authorized skill package. Read-only; cannot execute scripts or access user/host files.",
      parameters: z.toJSONSchema(args), output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: String(value) }] },
      async execute(value) {
        const { name, path } = args.parse(value), skill = packages.find(item => item.name === name);
        if (!skill || !loaded.has(name)) throw new Error("Skill must be loaded first; resource access denied.");
        const resource = skill.resources.find(item => item.path === path);
        if(!resource)throw new Error("Resource not found in this skill package.");
        return JSON.stringify({ name, path, content: resource.content });
      },
    }));
  }
}
