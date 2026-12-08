import { z } from "zod";
export const AttachmentRetentionEnv=z.object({
  DSH_ATTACHMENT_TTL_SECONDS:z.coerce.number().int().min(0).max(315360000).default(0),
  DSH_ATTACHMENT_CLEANUP_INTERVAL_SECONDS:z.coerce.number().int().min(1).max(86400).default(300),
  // A runtime is limited to 3600s. Keep a margin for process termination and clock skew.
  DSH_ATTACHMENT_CLEANUP_GRACE_SECONDS:z.coerce.number().int().min(7200).max(31536000).default(7200),
});
