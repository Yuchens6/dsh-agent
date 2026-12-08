import { randomUUID } from "node:crypto";
import type { AnonymousUserId } from "@deepseek-ai/dsh-anonymous-user-id";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { DeepSeekAdapter } from "@deepseek-ai/dsh-llm-deepseek";
import * as native from "@deepseek-ai/dsh-llm-deepseek";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import { ModelRetry } from "./retry.js";
import { verifiedV4Catalog, type ModelCatalog } from "./model-catalog.js";
export function deepseekMessagesBaseUrl(value:string){
  const url=new URL(value);
  if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error("Invalid model endpoint");
  // DSH 0.2.2's official Messages endpoint is under /anthropic. Keep the
  // deployment origin usable for /models discovery and old origin-only configs.
  if(url.origin==="https://api.deepseek.com" && ["/","/v1","/v1/"].includes(url.pathname))url.pathname="/anthropic";
  return url.href;
}
export function deepseekProvider(apiKey: string, baseURL: string, retry: Partial<ModelRetry> = {}, models: ModelCatalog = verifiedV4Catalog,
  attachments?:{store:AttachmentStore;files:native.DeepSeekFileStore}) {
  const policy = ModelRetry.parse(retry);
  // 自行生成合法 UUID，不调用上游会读写用户主目录的持久匿名身份函数。
  const anonymousId = randomUUID() as AnonymousUserId;
  return new DeepSeekAdapter({
    resolveAuth: async () => ({ headers: { "x-api-key": apiKey } }),
    // Standard API-key access has no account-scoped extension state to persist.
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    resolveUserId: () => anonymousId,
    ...(attachments?{resolveAttachments:()=>attachments.store,resolveFiles:()=>attachments.files}:{}),
    options: () => ({ baseURL:deepseekMessagesBaseUrl(baseURL), defaults: { thinking: "enabled", reasoningEffort: "high" },
      maxTokens: 393_216, defaultContextWindow: 1_048_576, models, streamIdleTimeoutMs: 600_000,
      maxRequestFilesBytes:native.DEFAULT_MAX_REQUEST_FILES_BYTES,maxInlineRequestImageBytes:native.DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES,maxImagesPerRequest:native.DEFAULT_MAX_IMAGES_PER_REQUEST,
      imageOffloadByteQuantum:native.DEFAULT_IMAGE_OFFLOAD_BYTE_QUANTUM,inlineImageOffloadByteQuantum:native.DEFAULT_INLINE_IMAGE_OFFLOAD_BYTE_QUANTUM,imageOffloadCountQuantum:native.DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM,filesApiTimeoutMs:native.DEFAULT_FILES_API_TIMEOUT_MS,
      filePolicy:{expiresAfterSeconds:native.DEFAULT_FILE_EXPIRY_SECONDS,refreshMarginSeconds:native.DEFAULT_FILE_REFRESH_MARGIN_SECONDS,quotaCleanupBatch:native.DEFAULT_FILE_QUOTA_CLEANUP_BATCH},
      retryPolicy: resolveRetryPolicy({ mode: "normal", maxRetries: policy.maxRetries,
        retryableCodes: ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"],
        backoff: { initialDelayMs: policy.initialDelayMs, maxDelayMs: policy.maxDelayMs, jitterRatio: 0.1 } }, "deepseek-official"),
    }),
  });
}
