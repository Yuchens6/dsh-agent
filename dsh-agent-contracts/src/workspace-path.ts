import { z } from "zod";
export const WorkspacePath = z.string().min(1).max(512).regex(
  /^(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))[^/\\%:\u0000-\u001f\u007f]+(?:\/[^/\\%:\u0000-\u001f\u007f]+)*$/u,
);
