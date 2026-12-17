import { z } from "zod";
import { WorkspacePath } from "./workspace-path.js";

export const HTML_COURSEWARE_MEDIA_TYPE = "text/html; charset=utf-8" as const;

export const CoursewareHexColor = z
  .string()
  .trim()
  .regex(/^#?[0-9a-fA-F]{6}$/, "Expected 6-digit hex color (e.g. #0F172A)");

export const CoursewareFontStack = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9\u4e00-\u9fff ,'"_-]+$/, "Font stack contains disallowed CSS characters");

export const CoursewareBackdrop = z.enum([
  "soft-glow",
  "dot-grid",
  "line-grid",
  "editorial-frame",
  "clean",
]);
export type CoursewareBackdrop = z.infer<typeof CoursewareBackdrop>;

export const CoursewareTheme = z.object({
  mode: z.enum(["light", "dark"]),
  background: CoursewareHexColor,
  surface: CoursewareHexColor,
  surfaceAlt: CoursewareHexColor.optional(),
  ink: CoursewareHexColor,
  inkMuted: CoursewareHexColor,
  accent: CoursewareHexColor,
  accentSecondary: CoursewareHexColor.optional(),
  border: CoursewareHexColor.optional(),
  backdrop: CoursewareBackdrop.optional(),
  fontHeading: CoursewareFontStack.optional(),
  fontBody: CoursewareFontStack.optional(),
  fontMono: CoursewareFontStack.optional(),
}).strict();
export type CoursewareTheme = z.infer<typeof CoursewareTheme>;

export const CoursewareSlideKind = z.enum([
  "cover",
  "concept",
  "simulation",
  "stepper",
  "explorer",
  "comparison",
  "quiz",
  "summary",
]);
export type CoursewareSlideKind = z.infer<typeof CoursewareSlideKind>;

export const CoursewareSlideLayout = z.enum([
  "hero-focus",
  "split-stage-left",
  "split-stage-right",
  "top-stage-bottom-console",
  "bento-asymmetric",
  "dual-contrast",
  "annotated-canvas",
  "diagnostic-focus",
]);
export type CoursewareSlideLayout = z.infer<typeof CoursewareSlideLayout>;

export const CoursewareSlideInput = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  title: z.string().trim().min(1).max(160),
  kind: CoursewareSlideKind,
  layout: CoursewareSlideLayout.optional(),
  path: WorkspacePath.refine(value => value.endsWith(".html"), "Slide fragment path must end with .html"),
  version: z.uuid(),
  notes: z.string().max(2000).optional(),
}).strict();
export type CoursewareSlideInput = z.infer<typeof CoursewareSlideInput>;

export const CoursewareBuild = z.object({
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().max(300).optional(),
  language: z.string().regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/).default("zh-CN"),
  theme: CoursewareTheme,
  slides: z.array(CoursewareSlideInput).min(1).max(30),
  outputPath: WorkspacePath.refine(value => value.endsWith(".html"), "Courseware output path must end with .html"),
  expectedVersion: z.uuid().nullable(),
  cleanFragments: z.boolean().optional(),
}).strict();
export type CoursewareBuild = z.infer<typeof CoursewareBuild>;

export const CoursewareValidationIssue = z.object({
  code: z.enum([
    "DUPLICATE_SLIDE_ID",
    "LOW_CONTRAST",
    "EMPTY_SLIDE",
    "DOCUMENT_WRAPPER_FORBIDDEN",
    "UNBALANCED_TAG",
    "EXTERNAL_RESOURCE_FORBIDDEN",
    "NETWORK_API_FORBIDDEN",
    "SCRIPT_SYNTAX_ERROR",
    "MISSING_INTERACTIVITY",
    "SHALLOW_INTERACTIVITY",
    "MONOTONOUS_LAYOUT",
  ]),
  slideId: z.string().max(64).optional(),
  path: WorkspacePath.optional(),
  message: z.string().min(1).max(500),
}).strict();
export type CoursewareValidationIssue = z.infer<typeof CoursewareValidationIssue>;

const CoursewareFileMetadata = z.object({
  path: WorkspacePath,
  version: z.uuid(),
  sizeBytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  mediaType: z.enum([
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "image/png",
    HTML_COURSEWARE_MEDIA_TYPE,
  ]).optional(),
}).strict();

export const CoursewareBuildResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    file: CoursewareFileMetadata,
    slideCount: z.number().int().positive(),
    interactiveSlides: z.number().int().nonnegative(),
    cleanedFragments: z.number().int().nonnegative().optional(),
    warnings: z.array(z.string().max(400)).max(32),
  }).strict(),
  z.object({
    ok: z.literal(false),
    issues: z.array(CoursewareValidationIssue).min(1).max(32),
  }).strict(),
]);
export type CoursewareBuildResult = z.infer<typeof CoursewareBuildResult>;
