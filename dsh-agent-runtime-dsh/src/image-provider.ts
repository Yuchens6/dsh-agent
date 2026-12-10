import {
  ARTIFACT_MAX_BYTES,
  GeneratedImageBase64,
  imageCanvas,
  ImageUsage,
  type ImageGenerate,
} from "@dsh-agent/contracts";
import { startOperation } from "@dsh-agent/observability";
import { z } from "zod";
import { isIPv4 } from "node:net";
import { Agent, fetch as fetchWithAgent } from "undici";

export type GenerateImage = (input: ImageGenerate, signal: AbortSignal, references?: string[]) => Promise<string>;
export type ImageUsageReporter = (usage: ImageUsage) => void | Promise<void>;

const sizes = {
  "16:9": "1792x1008",
  "4:3": "1536x1152",
  landscape: "1536x1024",
  portrait: "1024x1536",
  square: "1024x1024",
};
const responseSchema = z.object({ data: z.array(z.object({ b64_json: GeneratedImageBase64 })).length(1) });
const urlResponseSchema = z.object({
  data: z.array(z.object({ url: z.string().nullable().optional(), error: z.unknown().optional() })).length(1),
});
const dashScopeResponse = z.object({
  output: z.object({
    choices: z.array(z.object({ message: z.object({ content: z.array(z.object({ image: z.string().optional() })) }) })).min(1),
  }),
});

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Extracts normalized provider-reported token and image counts from MiniMax,
 * OpenAI-compatible, and DashScope image generation responses.
 * Missing token metrics remain undefined rather than fabricated as zero.
 */
export function extractImageUsage(
  payload: unknown,
  meta: {
    provider: string;
    model: string;
    endpoint: ImageUsage["endpoint"];
    referenceImages: number;
    size: string;
    durationMs: number;
  },
): ImageUsage {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const usage = obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : undefined;
  const metadata =
    obj.metadata && typeof obj.metadata === "object" ? (obj.metadata as Record<string, unknown>) : undefined;

  const inputTokens = nonNegInt(usage?.input_tokens) ?? nonNegInt(usage?.prompt_tokens);
  const outputTokens =
    nonNegInt(usage?.output_tokens) ?? nonNegInt(usage?.completion_tokens) ?? nonNegInt(usage?.image_tokens);
  const totalTokens = nonNegInt(usage?.total_tokens);
  const imagesGenerated =
    nonNegInt(usage?.image_count) ?? nonNegInt(metadata?.success_count) ?? 1;

  return ImageUsage.parse({
    provider: meta.provider,
    model: meta.model,
    endpoint: meta.endpoint,
    imagesGenerated: Math.max(1, imagesGenerated),
    referenceImages: meta.referenceImages,
    size: meta.size,
    durationMs: Math.max(0, Math.round(meta.durationMs)),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
  });
}

async function readResponse(response: Response | Awaited<ReturnType<typeof fetchWithAgent>>, limit: number) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Image provider HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > limit) throw new Error("Image response too large");
      parts.push(part.value);
    }
    return Buffer.concat(parts);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// Opt-in for native deployments whose local proxy DNS returns unreachable virtual addresses.
function imageDispatcher(resolver: string, timeout: number) {
  const url = new URL(resolver);
  if (url.protocol !== "https:") throw new Error("Image DNS resolver must use HTTPS");
  return new Agent({
    headersTimeout: timeout,
    bodyTimeout: timeout,
    connect: {
      lookup(hostname, options, callback) {
        const query = new URL(url);
        query.searchParams.set("name", hostname);
        query.searchParams.set("type", "A");
        void (async () => {
          const response = await fetch(query, {
            redirect: "error",
            signal: AbortSignal.timeout(5000),
            headers: { accept: "application/dns-json" },
          });
          const result = z
            .object({
              Status: z.literal(0),
              Answer: z.array(z.object({ type: z.number(), data: z.string() })),
            })
            .parse(JSON.parse((await readResponse(response, 65536)).toString("utf8")));
          const addresses = result.Answer.filter(a => a.type === 1 && isIPv4(a.data)).map(a => ({
            address: a.data,
            family: 4,
          }));
          if (!addresses.length) throw new Error("Image DNS returned no IPv4 address");
          callback(null, options.all ? addresses : addresses[0]!.address, 4);
        })().catch(error => callback(error, ""));
      },
    },
  });
}

export function imageProvider(
  env: NodeJS.ProcessEnv,
  request?: typeof fetch,
  onUsage?: ImageUsageReporter,
): GenerateImage | undefined {
  if (env.IMAGE_GENERATION_ENABLED !== "true") return;
  if (!env.IMAGE_GENERATION_URL || !env.IMAGE_GENERATION_MODEL) {
    throw new Error("Image endpoint and model required");
  }
  const endpoint = new URL(env.IMAGE_GENERATION_URL);
  const native = endpoint.pathname.endsWith("/services/aigc/multimodal-generation/generation");
  const minimax = /^MiniMax-H3-Image(?:-Highspeed)?$/.test(env.IMAGE_GENERATION_MODEL);
  if (minimax && !endpoint.pathname.endsWith("/images/generations")) {
    throw new Error("MiniMax H3 requires an images/generations endpoint");
  }
  const timeout = z.coerce
    .number()
    .int()
    .positive()
    .max(3600000)
    .parse(env.IMAGE_GENERATION_TIMEOUT_MS ?? (minimax ? 600000 : 180000));
  const dispatcher = env.IMAGE_GENERATION_DNS_OVER_HTTPS
    ? imageDispatcher(env.IMAGE_GENERATION_DNS_OVER_HTTPS, timeout)
    : minimax
      ? new Agent({ headersTimeout: timeout, bodyTimeout: timeout })
      : undefined;
  const send = (
    url: URL,
    init: { method?: string; redirect: "error"; signal: AbortSignal; headers?: Record<string, string>; body?: string },
  ) => (dispatcher && !request ? fetchWithAgent(url, { ...init, dispatcher }) : (request ?? fetch)(url, init));
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname);
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !(endpoint.protocol === "https:" || (loopback && endpoint.protocol === "http:"))
  ) {
    throw new Error("Image endpoint must use HTTPS or local HTTP");
  }
  const key = env.IMAGE_GENERATION_API_KEY;
  const responseFormat =
    z.enum(["b64_json", "url"]).optional().parse(env.IMAGE_GENERATION_RESPONSE_FORMAT) ??
    (minimax ? "url" : undefined);
  if (!key && !loopback) throw new Error("Image provider key required");
  const iconSize = z.enum(["256x256", "512x512", "1024x1024"]).parse(env.IMAGE_GENERATION_ICON_SIZE ?? sizes.square);
  const providerName = minimax ? "minimax" : native ? "dashscope" : endpoint.hostname;

  return async (input, signal, references = []) => {
    if (references.length && !native && !minimax) {
      throw new Error("Reference images require the native multimodal image endpoint or MiniMax H3 edits");
    }
    if (minimax && references.length > 16) {
      throw new Error("MiniMax H3 accepts at most 16 reference images");
    }
    if (env.IMAGE_GENERATION_MODEL?.startsWith("qwen-image-3.0") && references.length > 3) {
      throw new Error("Qwen Image 3.0 accepts at most three reference images; revise the upstream task references explicitly");
    }

    const icon = input.purpose === "icon";
    const canvas = imageCanvas(input);
    const visual = input.slideVisual;
    const directions = [input.prompt];
    if (visual?.style) directions.push("整套演示文稿的共同视觉规范：" + visual.style);
    if (visual) directions.push("本张图的构图与表达：" + visual.composition);
    if (input.purpose === "slide-design") {
      directions.push(
        "Render one complete edge-to-edge presentation slide as seen in slideshow mode. Include the exact requested headline, body copy, typography and artwork in their final positions. No monitor, perspective view, outer frame or contact sheet.",
      );
    }
    if (input.purpose === "slide-background") {
      directions.push(
        "Render one cohesive edge-to-edge slide BACKGROUND. Follow the supplied reference roles and reserve the specified quiet typography regions. No text, letters, numerals, labels, captions, logos, watermarks, guide rectangles, monitor or outer frame. All text is added later as editable PowerPoint objects.",
      );
    }
    if (icon) {
      directions.push(
        visual
          ? "Draw a single distinct icon. Keep its silhouette clear at small display sizes."
          : "Design a single centered icon with a clear silhouette, a simple background and generous padding. Keep details legible at a small display size.",
      );
    }
    const prompt = directions.join("\n");
    const size =
      minimax && canvas === "16:9" ? "2720x1536" : icon && canvas === "square" ? iconSize : sizes[canvas];
    if (minimax && size.split("x").map(Number).reduce((a, b) => a * b, 1) < 655360) {
      throw new Error("MiniMax H3 requires at least 655360 output pixels; use a larger configured icon size");
    }

    const body = native
      ? {
          model: env.IMAGE_GENERATION_MODEL,
          input: {
            messages: [
              {
                role: "user",
                content: [
                  ...references.map(image => ({ image: "data:image/png;base64," + image })),
                  { text: prompt },
                ],
              },
            ],
          },
          parameters: { prompt_extend: true, size: size.replace("x", "*"), n: 1 },
        }
      : {
          model: env.IMAGE_GENERATION_MODEL,
          prompt,
          size,
          n: 1,
          response_format: responseFormat,
          ...(minimax
            ? {
                output_format: "png",
                ...(references.length
                  ? { images: references.map(image => ({ image_url: "data:image/png;base64," + image })) }
                  : {}),
              }
            : {}),
        };

    const target = new URL(endpoint);
    const endpointKind: ImageUsage["endpoint"] = native ? "multimodal" : minimax && references.length ? "edits" : "generations";
    if (endpointKind === "edits") {
      target.pathname = target.pathname.replace(/\/generations$/, "/edits");
    }
    const serialized = JSON.stringify(body);
    if (minimax && Buffer.byteLength(serialized) > 64 * 1024 * 1024) {
      throw new Error("MiniMax H3 request exceeds its 64 MiB limit; no images submitted");
    }
    const options = {
      redirect: "error" as const,
      signal:
        ["slide-design", "slide-background"].includes(input.purpose ?? "") && !env.IMAGE_GENERATION_TIMEOUT_MS
          ? signal
          : AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    };

    const startedAt = Date.now();
    const op = startOperation("image.generate", {
      "image.provider": providerName,
      "image.model": env.IMAGE_GENERATION_MODEL!,
      "image.endpoint": endpointKind,
      "image.size": size,
      "image.references": references.length,
    });

    const emitUsage = async (payload: unknown) => {
      const usage = extractImageUsage(payload, {
        provider: providerName,
        model: env.IMAGE_GENERATION_MODEL!,
        endpoint: endpointKind,
        referenceImages: references.length,
        size,
        durationMs: Date.now() - startedAt,
      });
      if (onUsage) {
        try {
          await onUsage(usage);
        } catch {
          // Never fail or trigger regeneration after a paid image has been created.
        }
      }
    };

    try {
      // Exactly one POST. No SDK retry middleware: a repeated call can generate and bill again.
      const response = await send(target, {
        ...options,
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}) },
        body: serialized,
      });
      const payload = JSON.parse(
        (
          await readResponse(
            response,
            native || responseFormat === "url" ? 65536 : Math.ceil(ARTIFACT_MAX_BYTES / 3) * 4 + 65536,
          )
        ).toString("utf8"),
      );

      if (!native && responseFormat === "url") {
        const item = urlResponseSchema.parse(payload).data[0]!;
        if (item.error != null || !item.url) {
          throw new Error("Image provider returned a failed image or null URL; no automatic regeneration");
        }
        const asset = new URL(item.url);
        const officialMinimax =
          minimax && /(?:^|\.)(?:minimax\.cn|minimax\.io|minimax\.chat|minimaxi\.com)$/.test(asset.hostname);
        const oss = /^[a-z0-9-]+\.oss[-.][a-z0-9-]+\.aliyuncs\.com$/i.test(asset.hostname);
        if (
          asset.protocol !== "https:" ||
          asset.username ||
          asset.password ||
          asset.port ||
          asset.hash ||
          !(officialMinimax || oss || asset.hostname === endpoint.hostname)
        ) {
          throw new Error("Unexpected generated image host");
        }
        // Signed URL download never receives the provider Authorization header.
        const bytes = await readResponse(await send(asset, options), ARTIFACT_MAX_BYTES);
        await emitUsage(payload);
        op.end(false);
        return bytes.toString("base64");
      }

      if (!native) {
        const b64 = responseSchema.parse(payload).data[0]!.b64_json;
        await emitUsage(payload);
        op.end(false);
        return b64;
      }

      const content = dashScopeResponse.parse(payload).output.choices[0]!.message.content;
      const image = content.find(item => item.image)?.image;
      if (!image) throw new Error("DashScope response contains no image");
      const asset = new URL(image);
      if (
        asset.protocol !== "https:" ||
        asset.username ||
        asset.password ||
        asset.port ||
        !/^[a-z0-9-]+\.oss[-.][a-z0-9-]+\.aliyuncs\.com$/i.test(asset.hostname)
      ) {
        throw new Error("Unexpected DashScope image host");
      }
      // The signed URL carries its own permission. Never forward the model API key.
      const bytes = await readResponse(await send(asset, options), ARTIFACT_MAX_BYTES);
      await emitUsage(payload);
      op.end(false);
      return bytes.toString("base64");
    } catch (error) {
      op.end(true);
      throw error;
    }
  };
}
