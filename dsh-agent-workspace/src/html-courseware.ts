import { createHash } from "node:crypto";
import vm from "node:vm";
import { v5 } from "uuid";
import {
  type CoursewareBuild,
  type CoursewareBuildResult,
  type CoursewareSlideInput,
  type CoursewareTheme,
  type CoursewareValidationIssue,
  type WorkspaceAuthorization,
} from "@dsh-agent/contracts";
import { WorkspaceError } from "./errors.js";
import type { WorkspaceRepository } from "./repository.js";

export interface SlideFragmentSource {
  meta: CoursewareSlideInput;
  html: string;
}

interface ParsedSlideFragment {
  meta: CoursewareSlideInput;
  index: number;
  markup: string;
  scopedStyles: string[];
  scripts: string[];
  visibleText: string;
  proseCharCount: number;
  interactive: boolean;
  deepInteractive: boolean;
}

export type CompiledCoursewareOutcome =
  | {
      ok: true;
      html: string;
      slideCount: number;
      interactiveSlides: number;
      warnings: string[];
    }
  | {
      ok: false;
      issues: CoursewareValidationIssue[];
    };

const DEFAULT_HEADING_FONT =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';
const DEFAULT_BODY_FONT =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';
const DEFAULT_MONO_FONT =
  '"JetBrains Mono", "Cascadia Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace';

export function normalizeHex(input: string): string {
  const cleaned = input.trim().replace(/^#/, "").toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(cleaned)) {
    throw new Error(`Invalid hex color: ${input}`);
  }
  return `#${cleaned}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = normalizeHex(hex).slice(1);
  return [
    Number.parseInt(normalized.slice(0, 2), 16),
    Number.parseInt(normalized.slice(2, 4), 16),
    Number.parseInt(normalized.slice(4, 6), 16),
  ];
}

function rgbaFromHex(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function mixHex(hexA: string, hexB: string, weightB: number): string {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const w = Math.max(0, Math.min(1, weightB));
  const mix = (a: number, b: number) => Math.round(a * (1 - w) + b * w).toString(16).padStart(2, "0");
  return `#${mix(r1, r2)}${mix(g1, g2)}${mix(b1, b2)}`;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(channel => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function splitTopLevelSelectors(selectorGroup: string): string[] {
  const parts: string[] = [];
  let current = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < selectorGroup.length; i++) {
    const ch = selectorGroup[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && selectorGroup[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "(") {
      parenDepth++;
      current += ch;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
    } else if (ch === "[") {
      bracketDepth++;
      current += ch;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function scopeSlideCss(rawCss: string, scopeSelector: string): string {
  const stripped = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  let i = 0;
  while (i < stripped.length) {
    while (i < stripped.length && /\s/.test(stripped[i]!)) i++;
    if (i >= stripped.length) break;

    const headerStart = i;
    let quote: string | null = null;
    while (i < stripped.length) {
      const ch = stripped[i]!;
      if (quote) {
        if (ch === quote && stripped[i - 1] !== "\\") quote = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === "{" || (ch === ";" && stripped.slice(headerStart, i).trimStart().startsWith("@"))) {
        break;
      }
      i++;
    }
    if (i >= stripped.length) break;

    const header = stripped.slice(headerStart, i).trim();
    if (stripped[i] === ";") {
      i++;
      continue;
    }

    const bodyStart = ++i;
    let depth = 1;
    quote = null;
    while (i < stripped.length && depth > 0) {
      const ch = stripped[i]!;
      if (quote) {
        if (ch === quote && stripped[i - 1] !== "\\") quote = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
      }
      i++;
    }
    const body = stripped.slice(bodyStart, Math.max(bodyStart, i - 1));
    if (!header) continue;

    if (/^@(?:-[a-z]+-)?keyframes\b/i.test(header) || /^@font-face\b/i.test(header)) {
      out.push(`${header} {${body}}`);
      continue;
    }
    if (/^@(?:media|supports|container)\b/i.test(header)) {
      out.push(`${header} {\n${scopeSlideCss(body, scopeSelector)}\n}`);
      continue;
    }
    if (header.startsWith("@")) {
      out.push(`${header} {${body}}`);
      continue;
    }

    const scopedSelectors = splitTopLevelSelectors(header).map(sel => {
      if (sel.includes(scopeSelector)) return sel;
      if (sel === ":root" || sel === ":scope" || sel === ".cw-slide") return scopeSelector;
      if (sel.startsWith(":scope ")) return `${scopeSelector}${sel.slice(":scope".length)}`;
      return `${scopeSelector} ${sel}`;
    });
    out.push(`${scopedSelectors.join(", ")} {${body}}`);
  }
  return out.join("\n").replace(/<\/style/gi, "<\\/style");
}

function extractBalancedBlocks(
  html: string,
  tagName: "script" | "style",
  slide: CoursewareSlideInput,
  issues: CoursewareValidationIssue[],
): { blocks: Array<{ attrs: string; content: string }>; remaining: string } {
  const tagRegex = new RegExp(`<(\\/?)${tagName}\\b([^>]*)>`, "gi");
  const blocks: Array<{ attrs: string; content: string }> = [];
  let remaining = "";
  let cursor = 0;
  let openMatch: { endOfOpenTag: number; attrs: string } | null = null;

  for (const match of html.matchAll(tagRegex)) {
    const isClosing = match[1] === "/";
    const attrs = match[2] ?? "";
    const tagStart = match.index!;
    const tagEnd = tagStart + match[0].length;

    if (!isClosing) {
      if (openMatch) {
        issues.push({
          code: "UNBALANCED_TAG",
          slideId: slide.id,
          path: slide.path,
          message: `Nested or unclosed <${tagName}> tag detected in ${slide.path}.`,
        });
        return { blocks, remaining: html };
      }
      remaining += html.slice(cursor, tagStart);
      openMatch = { endOfOpenTag: tagEnd, attrs };
    } else {
      if (!openMatch) {
        issues.push({
          code: "UNBALANCED_TAG",
          slideId: slide.id,
          path: slide.path,
          message: `Unexpected closing </${tagName}> tag without matching opening tag in ${slide.path}.`,
        });
        return { blocks, remaining: html };
      }
      blocks.push({
        attrs: openMatch.attrs,
        content: html.slice(openMatch.endOfOpenTag, tagStart),
      });
      openMatch = null;
      cursor = tagEnd;
    }
  }

  if (openMatch) {
    issues.push({
      code: "UNBALANCED_TAG",
      slideId: slide.id,
      path: slide.path,
      message: `Unclosed <${tagName}> tag in ${slide.path}; add a matching </${tagName}>.`,
    });
    return { blocks, remaining: html };
  }

  remaining += html.slice(cursor);
  return { blocks, remaining };
}

function validateThemeContrast(
  theme: CoursewareTheme,
  issues: CoursewareValidationIssue[],
  warnings: string[],
) {
  const bg = normalizeHex(theme.background);
  const surface = normalizeHex(theme.surface);
  const ink = normalizeHex(theme.ink);
  const inkMuted = normalizeHex(theme.inkMuted);
  const accent = normalizeHex(theme.accent);

  const inkBg = contrastRatio(ink, bg);
  if (inkBg < 4.5) {
    issues.push({
      code: "LOW_CONTRAST",
      message: `Primary text theme.ink (${ink}) vs theme.background (${bg}) has contrast ratio ${inkBg.toFixed(2)}:1 (minimum 4.5:1 required).`,
    });
  }

  const inkSurface = contrastRatio(ink, surface);
  if (inkSurface < 4.5) {
    issues.push({
      code: "LOW_CONTRAST",
      message: `Primary text theme.ink (${ink}) vs theme.surface (${surface}) has contrast ratio ${inkSurface.toFixed(2)}:1 (minimum 4.5:1 required).`,
    });
  }

  const mutedBg = contrastRatio(inkMuted, bg);
  const mutedSurface = contrastRatio(inkMuted, surface);
  if (mutedBg < 3.0 || mutedSurface < 3.0) {
    issues.push({
      code: "LOW_CONTRAST",
      message: `Secondary text theme.inkMuted (${inkMuted}) has contrast ratio ${Math.min(mutedBg, mutedSurface).toFixed(2)}:1 against background/surface (minimum 3.0:1 required).`,
    });
  } else if (Math.min(mutedBg, mutedSurface) < 4.0) {
    warnings.push(
      `theme.inkMuted (${inkMuted}) contrast is ${Math.min(mutedBg, mutedSurface).toFixed(2)}:1; keep muted text >= 20px bold or >= 24px regular.`,
    );
  }

  const accentBg = contrastRatio(accent, bg);
  const accentSurface = contrastRatio(accent, surface);
  if (accentBg < 2.5 || accentSurface < 2.5) {
    issues.push({
      code: "LOW_CONTRAST",
      message: `theme.accent (${accent}) has contrast ratio ${Math.min(accentBg, accentSurface).toFixed(2)}:1 against background/surface (minimum 2.5:1 required for interactive controls).`,
    });
  }
}

function validateLayoutRhythm(
  slides: CoursewareSlideInput[],
  issues: CoursewareValidationIssue[],
  warnings: string[],
) {
  let consecutiveSame = 1;
  for (let i = 1; i < slides.length; i++) {
    const prev = slides[i - 1]!.layout;
    const curr = slides[i]!.layout;
    if (prev && curr && prev === curr) {
      consecutiveSame++;
      if (consecutiveSame >= 3) {
        issues.push({
          code: "MONOTONOUS_LAYOUT",
          slideId: slides[i]!.id,
          path: slides[i]!.path,
          message: `Three consecutive slides repeat layout="${curr}" (ending at ${slides[i]!.path}). Rotate spatial archetypes across adjacent slides for visual rhythm.`,
        });
        break;
      }
      warnings.push(
        `Adjacent slides ${i} and ${i + 1} both use layout="${curr}"; consider alternating spatial layouts to avoid visual monotony.`,
      );
    } else {
      consecutiveSame = 1;
    }
  }

  const declaredLayouts = slides.map(s => s.layout).filter((v): v is NonNullable<typeof v> => Boolean(v));
  if (slides.length >= 5 && declaredLayouts.length >= 4 && new Set(declaredLayouts).size < 3) {
    issues.push({
      code: "MONOTONOUS_LAYOUT",
      message: `Deck with ${slides.length} slides uses fewer than 3 distinct spatial layouts (${[...new Set(declaredLayouts)].join(", ")}). Use at least 3 distinct layout archetypes.`,
    });
  }
}

function isAllowedResourceUrl(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);/i.test(trimmed)) return true;
  return false;
}

function inspectSlideFragment(
  source: SlideFragmentSource,
  index: number,
  issues: CoursewareValidationIssue[],
  warnings: string[],
): ParsedSlideFragment {
  const { meta, html } = source;
  const issueCountBefore = issues.length;

  const withoutScripts = extractBalancedBlocks(html, "script", meta, issues);
  const withoutStyles = extractBalancedBlocks(withoutScripts.remaining, "style", meta, issues);
  const markup = withoutStyles.remaining;
  const markupNoComments = markup.replace(/<!--[\s\S]*?-->/g, " ");

  if (/<\s*(?:!doctype|html|head|body|meta|title|base)\b/i.test(markupNoComments)) {
    issues.push({
      code: "DOCUMENT_WRAPPER_FORBIDDEN",
      slideId: meta.id,
      path: meta.path,
      message: `Slide ${meta.path} must be an HTML fragment (do not include <!DOCTYPE>, <html>, <head>, <body>, <meta>, or <title>).`,
    });
  }

  const forbiddenTag = /<\s*(link|iframe|frame|frameset|object|embed|applet)\b/i.exec(markupNoComments);
  if (forbiddenTag) {
    issues.push({
      code: "EXTERNAL_RESOURCE_FORBIDDEN",
      slideId: meta.id,
      path: meta.path,
      message: `Forbidden tag <${forbiddenTag[1]}> in ${meta.path}; courseware must be 100% self-contained offline HTML/SVG/Canvas.`,
    });
  }

  const resourceAttrRegex =
    /\b(src|href|xlink:href|action|formaction|poster|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of markupNoComments.matchAll(resourceAttrRegex)) {
    const attrName = match[1]!;
    const attrValue = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!isAllowedResourceUrl(attrValue)) {
      issues.push({
        code: "EXTERNAL_RESOURCE_FORBIDDEN",
        slideId: meta.id,
        path: meta.path,
        message: `External or disallowed URL in ${attrName}="${attrValue.slice(0, 80)}" (${meta.path}). Use inline SVG, HTML5 Canvas, CSS shapes, or data:image/* URIs only.`,
      });
    }
  }

  const inlineStyleRegex = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of markupNoComments.matchAll(inlineStyleRegex)) {
    const styleVal = match[1] ?? match[2] ?? "";
    if (/@import\b|url\(\s*['"]?\s*(?:https?:|\/\/)/i.test(styleVal)) {
      issues.push({
        code: "EXTERNAL_RESOURCE_FORBIDDEN",
        slideId: meta.id,
        path: meta.path,
        message: `External URL in inline style attribute in ${meta.path} is forbidden for offline courseware.`,
      });
    }
  }

  if (/\bon[a-z]{2,24}\s*=\s*['"]/i.test(markupNoComments)) {
    warnings.push(
      `Slide ${index + 1} (${meta.path}) uses inline on* event attributes; prefer data-cw-* widgets, Courseware.bindControls, or slideRoot.querySelector(...).addEventListener(...) because slide scripts run in an isolated IIFE scope.`,
    );
  }

  const scopeSelector = `#cw-slide-${index + 1}`;
  const scopedStyles: string[] = [];
  for (const styleBlock of withoutStyles.blocks) {
    if (/@import\b|url\(\s*['"]?\s*(?:https?:|\/\/)/i.test(styleBlock.content)) {
      issues.push({
        code: "EXTERNAL_RESOURCE_FORBIDDEN",
        slideId: meta.id,
        path: meta.path,
        message: `External @import or url(http...) inside <style> in ${meta.path} is forbidden; courseware must work offline with zero CDN dependencies.`,
      });
      continue;
    }
    const scoped = scopeSlideCss(styleBlock.content, scopeSelector).trim();
    if (scoped) scopedStyles.push(scoped);
  }

  const scripts: string[] = [];
  for (const scriptBlock of withoutScripts.blocks) {
    if (/\bsrc\s*=/i.test(scriptBlock.attrs)) {
      issues.push({
        code: "EXTERNAL_RESOURCE_FORBIDDEN",
        slideId: meta.id,
        path: meta.path,
        message: `External <script src="..."> in ${meta.path} is forbidden; write inline self-contained JS using slideRoot and Courseware.`,
      });
      continue;
    }
    const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(scriptBlock.attrs);
    const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").trim().toLowerCase();
    if (scriptType && scriptType !== "text/javascript" && scriptType !== "application/javascript") {
      issues.push({
        code: "SCRIPT_SYNTAX_ERROR",
        slideId: meta.id,
        path: meta.path,
        message: `Unsupported <script type="${scriptType}"> in ${meta.path}; omit type so the script executes in the slide's (slideRoot, Courseware, slideIndex) scope.`,
      });
      continue;
    }

    const code = scriptBlock.content.trim();
    if (!code) continue;

    const networkCall =
      /\b(fetch\s*\(|XMLHttpRequest\b|WebSocket\b|EventSource\b|navigator\.sendBeacon\b|import\s*\()/.exec(code);
    if (networkCall) {
      issues.push({
        code: "NETWORK_API_FORBIDDEN",
        slideId: meta.id,
        path: meta.path,
        message: `Network/dynamic-import API "${networkCall[1]!.trim()}" in ${meta.path} is forbidden; interactive simulations must compute locally offline.`,
      });
      continue;
    }

    // Syntax verification only via V8 parser — never executed on the server.
    const wrappedForCheck = `(function(slideRoot, Courseware, slideIndex) {\n"use strict";\n${code}\n})`;
    try {
      new vm.Script(wrappedForCheck, { filename: meta.path });
      scripts.push(code.replace(/<\/script/gi, "<\\/script"));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      issues.push({
        code: "SCRIPT_SYNTAX_ERROR",
        slideId: meta.id,
        path: meta.path,
        message: `JavaScript syntax error in ${meta.path}: ${detail.slice(0, 320)}`,
      });
    }
  }

  const proseWithoutSvg = markupNoComments.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ");
  const proseText = proseWithoutSvg.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const visibleText = markupNoComments.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const hasGraphicStage = /<\s*(?:svg|canvas)\b/i.test(markupNoComments);

  if (!visibleText && !hasGraphicStage && issues.length === issueCountBefore) {
    issues.push({
      code: "EMPTY_SLIDE",
      slideId: meta.id,
      path: meta.path,
      message: `Slide ${meta.path} has no visible text, SVG, or Canvas content.`,
    });
  }

  const proseCharCount = [...proseText].length;
  if (proseCharCount > 650) {
    warnings.push(
      `Slide ${index + 1} (${meta.path}) contains ${proseCharCount} visible prose characters; consider moving secondary detail into data-cw-poe, data-cw-compare, data-cw-stepper, or data-cw-inspector to keep the 1920x1080 stage uncluttered.`,
    );
  }

  const deepInteractive =
    scripts.length > 0 ||
    /\bdata-cw-(?:poe|compare|stepper|inspector|quiz)\b/i.test(markupNoComments) ||
    /<\s*(?:canvas|input|select)\b/i.test(markupNoComments);

  const interactive =
    deepInteractive ||
    /\bdata-cw-(?:tabs|reveal)\b/i.test(markupNoComments) ||
    /<\s*(?:textarea|button|details)\b/i.test(markupNoComments);

  return {
    meta,
    index,
    markup: markup.trim(),
    scopedStyles,
    scripts,
    visibleText,
    proseCharCount,
    interactive,
    deepInteractive,
  };
}

function buildThemeCssVariables(theme: CoursewareTheme): string {
  const isDark = theme.mode === "dark";
  const bg = normalizeHex(theme.background);
  const surface = normalizeHex(theme.surface);
  const ink = normalizeHex(theme.ink);
  const inkMuted = normalizeHex(theme.inkMuted);
  const accent = normalizeHex(theme.accent);
  const surfaceAlt = theme.surfaceAlt
    ? normalizeHex(theme.surfaceAlt)
    : mixHex(surface, isDark ? "#ffffff" : "#000000", isDark ? 0.06 : 0.035);
  const accent2 = theme.accentSecondary
    ? normalizeHex(theme.accentSecondary)
    : mixHex(accent, ink, 0.25);
  const border = theme.border
    ? normalizeHex(theme.border)
    : mixHex(surface, ink, isDark ? 0.18 : 0.14);
  const viewportBackdrop = isDark ? mixHex(bg, "#000000", 0.45) : mixHex(bg, "#0f172a", 0.12);

  return `:root {
  --cw-bg: ${bg};
  --cw-viewport-bg: ${viewportBackdrop};
  --cw-surface: ${surface};
  --cw-surface-alt: ${surfaceAlt};
  --cw-ink: ${ink};
  --cw-ink-muted: ${inkMuted};
  --cw-accent: ${accent};
  --cw-accent-2: ${accent2};
  --cw-accent-soft: ${rgbaFromHex(accent, isDark ? 0.18 : 0.11)};
  --cw-accent-glow: ${rgbaFromHex(accent, isDark ? 0.14 : 0.08)};
  --cw-accent-border: ${rgbaFromHex(accent, isDark ? 0.44 : 0.32)};
  --cw-accent-2-soft: ${rgbaFromHex(accent2, isDark ? 0.18 : 0.11)};
  --cw-accent-2-glow: ${rgbaFromHex(accent2, isDark ? 0.13 : 0.07)};
  --cw-grid-dot: ${rgbaFromHex(ink, isDark ? 0.10 : 0.08)};
  --cw-grid-line: ${rgbaFromHex(ink, isDark ? 0.06 : 0.05)};
  --cw-border: ${border};
  --cw-success: ${isDark ? "#34d399" : "#059669"};
  --cw-success-soft: ${isDark ? "rgba(52, 211, 153, 0.16)" : "rgba(5, 150, 105, 0.11)"};
  --cw-warning: ${isDark ? "#fbbf24" : "#d97706"};
  --cw-warning-soft: ${isDark ? "rgba(251, 191, 36, 0.16)" : "rgba(217, 119, 6, 0.11)"};
  --cw-danger: ${isDark ? "#f87171" : "#dc2626"};
  --cw-danger-soft: ${isDark ? "rgba(248, 113, 113, 0.16)" : "rgba(220, 38, 38, 0.10)"};
  --cw-shadow: ${isDark ? "0 20px 48px rgba(0, 0, 0, 0.42)" : "0 18px 42px rgba(15, 23, 42, 0.07)"};
  --cw-hud-bg: ${isDark ? "rgba(15, 23, 42, 0.86)" : "rgba(255, 255, 255, 0.90)"};
  --cw-font-heading: ${theme.fontHeading ?? DEFAULT_HEADING_FONT};
  --cw-font-body: ${theme.fontBody ?? DEFAULT_BODY_FONT};
  --cw-font-mono: ${theme.fontMono ?? DEFAULT_MONO_FONT};
  --cw-scale: 1;
}`;
}

const RUNTIME_STYLESHEET = `
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--cw-viewport-bg);
  color: var(--cw-ink);
  font-family: var(--cw-font-body);
  -webkit-font-smoothing: antialiased;
}
#cw-viewport {
  position: relative;
  width: 100vw;
  height: 100vh;
  height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
#cw-stage {
  position: relative;
  width: 1920px;
  height: 1080px;
  flex: 0 0 auto;
  background-color: var(--cw-bg);
  color: var(--cw-ink);
  transform: scale(var(--cw-scale));
  transform-origin: center center;
  overflow: hidden;
  box-shadow: 0 28px 90px rgba(0, 0, 0, 0.35);
  border-radius: 6px;
}

/* Ambient Stage Backdrops (Zero-Distraction Depth) */
#cw-stage[data-cw-backdrop="soft-glow"] {
  background-image:
    radial-gradient(880px circle at 92% 10%, var(--cw-accent-glow), transparent 62%),
    radial-gradient(760px circle at 8% 92%, var(--cw-accent-2-glow), transparent 60%);
}
#cw-stage[data-cw-backdrop="dot-grid"] {
  background-image:
    radial-gradient(820px circle at 90% 12%, var(--cw-accent-glow), transparent 64%),
    radial-gradient(var(--cw-grid-dot) 1.35px, transparent 1.35px);
  background-size: 100% 100%, 30px 30px;
}
#cw-stage[data-cw-backdrop="line-grid"] {
  background-image:
    radial-gradient(900px circle at 85% 14%, var(--cw-accent-glow), transparent 65%),
    linear-gradient(to right, var(--cw-grid-line) 1px, transparent 1px),
    linear-gradient(to bottom, var(--cw-grid-line) 1px, transparent 1px);
  background-size: 100% 100%, 60px 60px, 60px 60px;
}
#cw-stage[data-cw-backdrop="editorial-frame"] {
  background-image:
    radial-gradient(1000px circle at 50% 0%, var(--cw-accent-glow), transparent 68%);
}
#cw-stage[data-cw-backdrop="editorial-frame"]::before {
  content: "";
  position: absolute;
  inset: 22px;
  border: 1px solid var(--cw-border);
  border-radius: 10px;
  pointer-events: none;
  z-index: 1;
}

#cw-progress {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 5px;
  background: rgba(127, 127, 127, 0.14);
  z-index: 40;
}
#cw-progress-bar {
  height: 100%;
  width: 0%;
  background: linear-gradient(90deg, var(--cw-accent), var(--cw-accent-2));
  transition: width 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
.cw-slide {
  position: absolute;
  inset: 0;
  width: 1920px;
  height: 1080px;
  overflow: hidden;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(10px);
  transition: opacity 220ms ease, transform 220ms ease, visibility 220ms;
}
.cw-slide.is-active {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: translateY(0);
  z-index: 2;
}
.cw-slide-inner {
  width: 100%;
  height: 100%;
  padding: 60px 84px 90px;
  display: flex;
  flex-direction: column;
  gap: 26px;
}
.cw-cover {
  justify-content: center;
  gap: 32px;
}
.cw-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  flex-shrink: 0;
}
.cw-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--cw-accent);
  margin-bottom: 8px;
}
.cw-title {
  margin: 0;
  font-family: var(--cw-font-heading);
  font-size: 46px;
  line-height: 1.18;
  font-weight: 800;
  letter-spacing: -0.015em;
  color: var(--cw-ink);
}
.cw-cover .cw-title {
  font-size: 72px;
  line-height: 1.14;
}
.cw-subtitle {
  margin: 8px 0 0;
  font-size: 22px;
  line-height: 1.5;
  color: var(--cw-ink-muted);
  max-width: 1280px;
}
.cw-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 24px;
}

/* Spatial Composition Archetypes */
.cw-grid-2, .cw-grid-3, .cw-grid-4, .cw-split-60-40, .cw-split-40-60, .cw-hero-split, .cw-bento-asymmetric, .cw-top-stage {
  display: grid;
  gap: 26px;
  flex: 1;
  min-height: 0;
}
.cw-grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cw-grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.cw-grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.cw-split-60-40 { grid-template-columns: 1.48fr 1fr; }
.cw-split-40-60 { grid-template-columns: 1fr 1.48fr; }
.cw-hero-split { grid-template-columns: 1.15fr 0.85fr; align-items: center; gap: 48px; }
.cw-bento-asymmetric { grid-template-columns: 1.55fr 1fr; grid-template-rows: minmax(0, 1fr) minmax(0, 1fr); }
.cw-bento-main { grid-row: 1 / span 2; }
.cw-top-stage { grid-template-rows: minmax(0, 1.45fr) auto; }
.cw-stack { display: flex; flex-direction: column; gap: 18px; min-height: 0; }
.cw-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.cw-flex-1 { flex: 1; min-height: 0; }

.cw-card {
  background: var(--cw-surface);
  border: 1px solid var(--cw-border);
  border-radius: 22px;
  padding: 26px 30px;
  box-shadow: var(--cw-shadow);
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-height: 0;
}
.cw-card-alt {
  background: var(--cw-surface-alt);
  border: 1px solid var(--cw-border);
  border-radius: 18px;
  padding: 20px 24px;
}
.cw-callout {
  background: var(--cw-accent-soft);
  border-left: 5px solid var(--cw-accent);
  border-radius: 14px;
  padding: 16px 22px;
  font-size: 20px;
  line-height: 1.55;
}
.cw-badge, .cw-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 16px;
  border-radius: 999px;
  font-size: 16px;
  font-weight: 700;
  background: var(--cw-accent-soft);
  color: var(--cw-accent);
  border: 1px solid var(--cw-accent-border);
}
.cw-stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
  gap: 14px;
}
.cw-stat {
  background: var(--cw-surface-alt);
  border: 1px solid var(--cw-border);
  border-radius: 16px;
  padding: 15px 18px;
}
.cw-stat-label {
  font-size: 15px;
  color: var(--cw-ink-muted);
  margin-bottom: 6px;
}
.cw-stat-value, .cw-kpi-num {
  font-family: var(--cw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 32px;
  font-weight: 700;
  color: var(--cw-accent);
}
.cw-kpi-hero {
  font-family: var(--cw-font-heading);
  font-variant-numeric: tabular-nums;
  font-size: 68px;
  line-height: 1.05;
  font-weight: 800;
  color: var(--cw-accent);
}

/* Structured HTML+CSS Diagram Nodes (Prevents Raw SVG Text Overlap) */
.cw-diagram-flow {
  display: flex;
  align-items: stretch;
  gap: 16px;
}
.cw-diagram-flow.is-vertical {
  flex-direction: column;
}
.cw-node {
  flex: 1;
  background: var(--cw-surface-alt);
  border: 1.5px solid var(--cw-border);
  border-radius: 18px;
  padding: 20px 22px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  position: relative;
}
.cw-node-accent {
  border-color: var(--cw-accent);
  background: var(--cw-accent-soft);
}
.cw-node-kicker {
  font-family: var(--cw-font-mono);
  font-size: 14px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--cw-accent);
}
.cw-node-title {
  font-size: 22px;
  font-weight: 700;
  color: var(--cw-ink);
}
.cw-node-desc {
  font-size: 18px;
  line-height: 1.5;
  color: var(--cw-ink-muted);
}
.cw-connector {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--cw-accent);
  font-size: 26px;
  font-weight: 800;
  flex: 0 0 auto;
  padding: 0 4px;
}

/* Coupled Formula Strip & Critical Regime Threshold Banner */
.cw-formula-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 14px 22px;
  border-radius: 16px;
  background: var(--cw-surface-alt);
  border: 1px solid var(--cw-border);
  font-family: var(--cw-font-mono);
  font-size: 22px;
}
[data-cw-var] {
  display: inline-block;
  padding: 2px 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  transition: transform 160ms ease, background 160ms ease, border-color 160ms ease;
}
[data-cw-var].is-linked-active {
  background: var(--cw-accent);
  color: #ffffff;
  border-color: var(--cw-accent);
  transform: scale(1.08);
}
.cw-threshold-banner, [data-cw-threshold] {
  display: none;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  border-radius: 13px;
  background: var(--cw-warning-soft);
  border: 1.5px solid var(--cw-warning);
  color: var(--cw-ink);
  font-size: 18px;
  font-weight: 700;
}
[data-cw-threshold].is-triggered {
  display: flex;
}

.cw-code, pre.cw-code {
  margin: 0;
  font-family: var(--cw-font-mono);
  font-size: 19px;
  line-height: 1.55;
  background: var(--cw-surface-alt);
  border: 1px solid var(--cw-border);
  border-radius: 16px;
  padding: 20px 24px;
  overflow: auto;
}
.cw-scroll-panel {
  overflow-y: auto;
  min-height: 0;
  padding-right: 8px;
}
.cw-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 20px;
}
.cw-table th, .cw-table td {
  padding: 14px 18px;
  border-bottom: 1px solid var(--cw-border);
  text-align: left;
}
.cw-table th {
  font-weight: 700;
  color: var(--cw-ink-muted);
  background: var(--cw-surface-alt);
}
.cw-stage-box {
  position: relative;
  flex: 1;
  min-height: 0;
  background: var(--cw-surface-alt);
  border: 1px solid var(--cw-border);
  border-radius: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.cw-stage-box canvas, .cw-stage-box svg {
  max-width: 100%;
  max-height: 100%;
}
.cw-controls {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.cw-control {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cw-control-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 19px;
  font-weight: 600;
}
.cw-control-value {
  font-family: var(--cw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--cw-accent);
  font-weight: 700;
}
input[type="range"].cw-slider, .cw-control input[type="range"] {
  width: 100%;
  accent-color: var(--cw-accent);
  height: 8px;
  cursor: pointer;
}
select.cw-select, .cw-control select {
  font: inherit;
  font-size: 19px;
  color: var(--cw-ink);
  background: var(--cw-surface);
  border: 1px solid var(--cw-border);
  border-radius: 12px;
  padding: 10px 14px;
  cursor: pointer;
}
.cw-btn {
  appearance: none;
  border: 1px solid var(--cw-border);
  background: var(--cw-surface-alt);
  color: var(--cw-ink);
  font-family: inherit;
  font-size: 18px;
  font-weight: 600;
  padding: 10px 18px;
  border-radius: 13px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: transform 120ms ease, background 150ms ease, border-color 150ms ease;
}
.cw-btn:hover { border-color: var(--cw-accent); }
.cw-btn:active { transform: scale(0.98); }
.cw-btn.is-active, .cw-btn-primary {
  background: var(--cw-accent);
  border-color: var(--cw-accent);
  color: #ffffff;
}
.cw-btn-ghost { background: transparent; }

/* POE Predict-Observe-Explain Scaffold */
.cw-poe-box, [data-cw-poe] {
  background: var(--cw-surface-alt);
  border: 1.5px solid var(--cw-accent-border);
  border-radius: 18px;
  padding: 18px 22px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cw-poe-question {
  font-size: 19px;
  font-weight: 700;
  line-height: 1.45;
  color: var(--cw-ink);
}
.cw-poe-choices {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
[data-cw-predict-choice] {
  appearance: none;
  border: 1.5px solid var(--cw-border);
  background: var(--cw-surface);
  color: var(--cw-ink);
  font: inherit;
  font-size: 17px;
  font-weight: 600;
  padding: 8px 16px;
  border-radius: 12px;
  cursor: pointer;
  transition: all 140ms ease;
}
[data-cw-predict-choice]:hover { border-color: var(--cw-accent); }
[data-cw-predict-choice].is-predicted {
  border-color: var(--cw-accent);
  background: var(--cw-accent);
  color: #ffffff;
}
[data-cw-predict-choice].is-verified-correct {
  border-color: var(--cw-success);
  background: var(--cw-success-soft);
  color: var(--cw-ink);
}
[data-cw-predict-choice].is-verified-wrong {
  border-color: var(--cw-danger);
  background: var(--cw-danger-soft);
  color: var(--cw-ink);
}
[data-cw-poe-status] {
  font-size: 16px;
  color: var(--cw-accent);
  font-weight: 600;
}
[data-cw-poe-explain] {
  display: none;
  padding: 14px 18px;
  border-radius: 13px;
  background: var(--cw-surface);
  border-left: 4px solid var(--cw-success);
  font-size: 18px;
  line-height: 1.55;
}
[data-cw-poe-explain].is-visible { display: block; }

/* Counterfactual / State Contrast Toggle */
.cw-compare-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.cw-compare-modes {
  display: inline-flex;
  padding: 5px;
  border-radius: 14px;
  background: var(--cw-surface-alt);
  border: 1px solid var(--cw-border);
  gap: 6px;
}
[data-cw-mode] {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--cw-ink-muted);
  font: inherit;
  font-size: 18px;
  font-weight: 700;
  padding: 9px 18px;
  border-radius: 10px;
  cursor: pointer;
  transition: all 140ms ease;
}
[data-cw-mode].is-active {
  background: var(--cw-accent);
  color: #ffffff;
}
.cw-compare-views {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.cw-compare-views.is-side-by-side {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
}
[data-cw-view] { display: none; }
[data-cw-view].is-active {
  display: flex;
  flex-direction: column;
  gap: 16px;
  flex: 1;
  min-height: 0;
}
[data-cw-compare-insight] {
  padding: 16px 22px;
  border-radius: 14px;
  background: var(--cw-accent-soft);
  border-left: 4px solid var(--cw-accent);
  font-size: 20px;
  line-height: 1.55;
}
.cw-diff-focus {
  background: var(--cw-accent-soft);
  color: var(--cw-accent);
  padding: 2px 8px;
  border-radius: 6px;
  font-weight: 700;
}
.cw-diff-del {
  background: var(--cw-danger-soft);
  color: var(--cw-danger);
  text-decoration: line-through;
  padding: 2px 8px;
  border-radius: 6px;
}
.cw-diff-alt {
  background: var(--cw-warning-soft);
  color: var(--cw-warning);
  padding: 2px 8px;
  border-radius: 6px;
  font-weight: 700;
}

/* Declarative Tabs */
.cw-tab-list {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--cw-border);
  padding-bottom: 12px;
}
[data-cw-tab] {
  appearance: none;
  border: 1px solid var(--cw-border);
  background: var(--cw-surface-alt);
  color: var(--cw-ink-muted);
  font: inherit;
  font-size: 19px;
  font-weight: 600;
  padding: 10px 20px;
  border-radius: 12px;
  cursor: pointer;
  transition: all 150ms ease;
}
[data-cw-tab].is-active {
  background: var(--cw-accent);
  border-color: var(--cw-accent);
  color: #ffffff;
}
[data-cw-panel] { display: none; }
[data-cw-panel].is-active {
  display: flex;
  flex-direction: column;
  gap: 16px;
  flex: 1;
  min-height: 0;
}

/* Declarative Stepper */
.cw-step-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.cw-step-dots {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
[data-cw-step-nav] {
  appearance: none;
  border: 1px solid var(--cw-border);
  background: var(--cw-surface-alt);
  color: var(--cw-ink-muted);
  font: inherit;
  font-size: 18px;
  font-weight: 600;
  padding: 8px 18px;
  border-radius: 999px;
  cursor: pointer;
}
[data-cw-step-nav].is-active {
  background: var(--cw-accent);
  border-color: var(--cw-accent);
  color: #ffffff;
}
[data-cw-step] { display: none; }
[data-cw-step].is-active {
  display: flex;
  flex-direction: column;
  gap: 18px;
  flex: 1;
  min-height: 0;
}

/* Declarative Inspector / Hotspot Close-Reading */
[data-cw-item], [data-cw-target] {
  cursor: pointer;
  border-radius: 10px;
  transition: all 150ms ease;
}
span[data-cw-item], span[data-cw-target] {
  padding: 2px 8px;
  border-bottom: 2px dashed var(--cw-accent);
}
[data-cw-item]:hover, [data-cw-target]:hover {
  background: var(--cw-accent-soft);
}
[data-cw-item].is-active, [data-cw-target].is-active {
  background: var(--cw-accent);
  color: #ffffff;
  border-color: var(--cw-accent);
}
svg [data-cw-item].is-active, svg [data-cw-target].is-active {
  filter: drop-shadow(0 0 10px var(--cw-accent));
}
[data-cw-detail-panel] { display: none; }
[data-cw-detail-panel].is-active {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* Declarative Reveal Card */
[data-cw-reveal] {
  cursor: pointer;
  user-select: none;
}
[data-cw-reveal] [data-cw-reveal-body] {
  display: none;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px dashed var(--cw-border);
}
[data-cw-reveal].is-open [data-cw-reveal-body] {
  display: block;
}

/* Declarative Misconception-Diagnostic Quiz */
.cw-quiz-options {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
[data-cw-option] {
  appearance: none;
  width: 100%;
  text-align: left;
  font: inherit;
  font-size: 22px;
  line-height: 1.45;
  padding: 18px 24px;
  border-radius: 16px;
  border: 2px solid var(--cw-border);
  background: var(--cw-surface-alt);
  color: var(--cw-ink);
  cursor: pointer;
  transition: all 150ms ease;
}
[data-cw-option]:hover { border-color: var(--cw-accent); }
[data-cw-option].is-correct {
  border-color: var(--cw-success);
  background: var(--cw-success-soft);
}
[data-cw-option].is-wrong {
  border-color: var(--cw-danger);
  background: var(--cw-danger-soft);
}
[data-cw-feedback] {
  min-height: 32px;
  padding: 18px 22px;
  border-radius: 14px;
  font-size: 20px;
  line-height: 1.55;
  display: none;
}
[data-cw-feedback].is-visible {
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--cw-surface-alt);
  border: 1px solid var(--cw-border);
}
[data-cw-feedback].is-correct {
  background: var(--cw-success-soft);
  border-color: var(--cw-success);
}
[data-cw-feedback].is-wrong {
  background: var(--cw-danger-soft);
  border-color: var(--cw-danger);
}
.cw-misconception-tag {
  display: inline-flex;
  align-self: flex-start;
  padding: 4px 12px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 700;
  background: var(--cw-danger);
  color: #ffffff;
}

/* Presenter HUD, Overview Grid & Notes Drawer */
#cw-hud {
  position: fixed;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 60;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 999px;
  background: var(--cw-hud-bg);
  border: 1px solid var(--cw-border);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.22);
  backdrop-filter: blur(12px);
  font-size: 14px;
  opacity: 0.88;
  transition: opacity 180ms ease;
}
#cw-hud:hover { opacity: 1; }
.cw-hud-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--cw-ink);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  padding: 6px 11px;
  border-radius: 999px;
  cursor: pointer;
}
.cw-hud-btn:hover:not(:disabled) {
  background: var(--cw-accent-soft);
  color: var(--cw-accent);
}
.cw-hud-btn:disabled {
  opacity: 0.38;
  cursor: default;
}
#cw-hud-status {
  padding: 0 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--cw-ink);
  max-width: 340px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cw-hud-sep {
  width: 1px;
  height: 16px;
  background: var(--cw-border);
}
#cw-overview {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(9, 13, 24, 0.82);
  backdrop-filter: blur(10px);
  display: none;
  flex-direction: column;
  padding: 36px 48px;
  overflow-y: auto;
}
#cw-overview.is-open { display: flex; }
.cw-overview-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  color: #f8fafc;
  margin-bottom: 24px;
}
.cw-overview-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 18px;
}
.cw-overview-card {
  appearance: none;
  text-align: left;
  background: var(--cw-surface);
  color: var(--cw-ink);
  border: 2px solid var(--cw-border);
  border-radius: 16px;
  padding: 18px 20px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cw-overview-card.is-current {
  border-color: var(--cw-accent);
  box-shadow: 0 0 0 3px var(--cw-accent-soft);
}
.cw-overview-num {
  font-family: var(--cw-font-mono);
  font-size: 13px;
  color: var(--cw-accent);
  font-weight: 700;
}
.cw-overview-title {
  font-size: 17px;
  font-weight: 700;
  line-height: 1.35;
}
#cw-notes {
  position: fixed;
  right: 20px;
  bottom: 72px;
  width: min(440px, calc(100vw - 40px));
  max-height: 52vh;
  z-index: 70;
  background: var(--cw-surface);
  color: var(--cw-ink);
  border: 1px solid var(--cw-border);
  border-radius: 18px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.3);
  padding: 20px 22px;
  display: none;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
}
#cw-notes.is-open { display: flex; }
#cw-notes-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--cw-accent);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
#cw-notes-body {
  font-size: 15px;
  line-height: 1.65;
  color: var(--cw-ink);
  white-space: pre-wrap;
}

@media (prefers-reduced-motion: reduce) {
  .cw-slide, #cw-progress-bar, .cw-btn, [data-cw-var] {
    transition: none !important;
  }
}

@media print {
  @page { size: 1920px 1080px; margin: 0; }
  html, body {
    width: 1920px;
    height: auto;
    overflow: visible !important;
    background: var(--cw-bg) !important;
  }
  #cw-viewport {
    display: block;
    width: 1920px;
    height: auto;
    overflow: visible !important;
  }
  #cw-stage {
    width: 1920px;
    height: auto;
    transform: none !important;
    box-shadow: none !important;
    border-radius: 0 !important;
    overflow: visible !important;
  }
  .cw-slide {
    position: relative !important;
    opacity: 1 !important;
    visibility: visible !important;
    pointer-events: auto !important;
    transform: none !important;
    page-break-after: always;
    break-after: page;
  }
  #cw-hud, #cw-overview, #cw-notes, #cw-progress {
    display: none !important;
  }
}
`;

const RUNTIME_SCRIPT = `
(function() {
  "use strict";
  const stage = document.getElementById("cw-stage");
  const viewport = document.getElementById("cw-viewport");
  const slides = Array.from(document.querySelectorAll(".cw-slide"));
  const progressBar = document.getElementById("cw-progress-bar");
  const statusEl = document.getElementById("cw-hud-status");
  const prevBtn = document.getElementById("cw-btn-prev");
  const nextBtn = document.getElementById("cw-btn-next");
  const resetBtn = document.getElementById("cw-btn-reset");
  const gridBtn = document.getElementById("cw-btn-grid");
  const notesBtn = document.getElementById("cw-btn-notes");
  const fullBtn = document.getElementById("cw-btn-full");
  const overview = document.getElementById("cw-overview");
  const overviewClose = document.getElementById("cw-overview-close");
  const overviewCards = Array.from(document.querySelectorAll(".cw-overview-card"));
  const notesDrawer = document.getElementById("cw-notes");
  const notesBody = document.getElementById("cw-notes-body");

  const enterHooks = new WeakMap();
  const leaveHooks = new WeakMap();
  const resetHooks = new WeakMap();
  const interactionHooks = new WeakMap();
  let currentIndex = -1;

  function pushHook(map, slideEl, fn) {
    if (!slideEl || typeof fn !== "function") return;
    const list = map.get(slideEl) || [];
    list.push(fn);
    map.set(slideEl, list);
  }

  function runHooks(map, slideEl) {
    const list = map.get(slideEl);
    if (!list) return;
    for (const fn of list) {
      try { fn(slideEl); } catch (err) { console.error("[Courseware hook error]", err); }
    }
  }

  function resolveSlide(el) {
    if (!el) return null;
    return el.classList && el.classList.contains("cw-slide") ? el : el.closest(".cw-slide");
  }

  const Courseware = {
    onEnter(target, fn) { pushHook(enterHooks, resolveSlide(target), fn); },
    onLeave(target, fn) { pushHook(leaveHooks, resolveSlide(target), fn); },
    onReset(target, fn) { pushHook(resetHooks, resolveSlide(target), fn); },
    goTo(index) { activateSlide(index); },
    next() { activateSlide(currentIndex + 1); },
    prev() { activateSlide(currentIndex - 1); },
    setThreshold(target, isTriggered, message) {
      const slideEl = resolveSlide(target) || target;
      if (!slideEl) return;
      const banner = slideEl.querySelector("[data-cw-threshold]");
      if (!banner) return;
      banner.classList.toggle("is-triggered", Boolean(isTriggered));
      if (typeof message === "string" && isTriggered) {
        banner.textContent = message;
      }
    },
    setupCanvas(target, opts) {
      const canvas = typeof target === "string" ? document.querySelector(target) : target;
      if (!canvas) throw new Error("Canvas element not found");
      const logicalWidth = Number((opts && opts.width) || canvas.getAttribute("width") || canvas.clientWidth || 960);
      const logicalHeight = Number((opts && opts.height) || canvas.getAttribute("height") || canvas.clientHeight || 540);
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      canvas.width = Math.round(logicalWidth * dpr);
      canvas.height = Math.round(logicalHeight * dpr);
      if (!canvas.style.width) canvas.style.width = logicalWidth + "px";
      if (!canvas.style.height) canvas.style.height = logicalHeight + "px";
      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return {
        canvas,
        ctx,
        width: logicalWidth,
        height: logicalHeight,
        clear() { ctx.clearRect(0, 0, logicalWidth, logicalHeight); },
      };
    },
    bindControls(slideTarget, initialState, onChange) {
      const slideEl = resolveSlide(slideTarget) || slideTarget;
      const defaults = Object.assign({}, initialState || {});
      const state = Object.assign({}, defaults);
      let highlightTimer = 0;

      function pulseFormulaVariable(changedKey) {
        const allVars = slideEl.querySelectorAll("[data-cw-var]");
        if (!allVars.length) return;
        allVars.forEach(node => {
          node.classList.toggle("is-linked-active", node.getAttribute("data-cw-var") === changedKey);
        });
        if (highlightTimer) window.clearTimeout(highlightTimer);
        if (changedKey && changedKey !== "init" && changedKey !== "reset") {
          highlightTimer = window.setTimeout(() => {
            allVars.forEach(node => node.classList.remove("is-linked-active"));
          }, 900);
        }
      }

      function syncReadouts() {
        for (const key of Object.keys(state)) {
          const val = state[key];
          const readouts = slideEl.querySelectorAll('[data-cw-value="' + key + '"]');
          readouts.forEach(node => {
            const unit = node.getAttribute("data-cw-unit") || "";
            const decimals = node.getAttribute("data-cw-decimals");
            const formatted = decimals !== null && typeof val === "number"
              ? val.toFixed(Number(decimals))
              : String(val);
            node.textContent = formatted + unit;
          });
        }
      }

      function syncInputs() {
        const controls = slideEl.querySelectorAll("input[name], select[name], textarea[name], [data-cw-control]");
        controls.forEach(ctrl => {
          const key = ctrl.getAttribute("data-cw-control") || ctrl.getAttribute("name");
          if (!key || !(key in state)) return;
          if (ctrl.type === "checkbox") ctrl.checked = Boolean(state[key]);
          else if (ctrl.type === "radio") ctrl.checked = String(ctrl.value) === String(state[key]);
          else ctrl.value = String(state[key]);
        });
      }

      function notify(changedKey) {
        syncReadouts();
        pulseFormulaVariable(changedKey);
        if (changedKey !== "init" && changedKey !== "reset") {
          runHooks(interactionHooks, resolveSlide(slideEl));
        }
        if (typeof onChange === "function") {
          onChange(Object.assign({}, state), changedKey, slideEl);
        }
      }

      const controls = slideEl.querySelectorAll("input[name], select[name], textarea[name], [data-cw-control]");
      controls.forEach(ctrl => {
        const key = ctrl.getAttribute("data-cw-control") || ctrl.getAttribute("name");
        if (!key) return;
        if (!(key in state)) {
          state[key] = ctrl.type === "checkbox" ? ctrl.checked : (ctrl.type === "range" || ctrl.type === "number" ? Number(ctrl.value) : ctrl.value);
          defaults[key] = state[key];
        }
        const handler = () => {
          if (ctrl.type === "checkbox") state[key] = ctrl.checked;
          else if (ctrl.type === "range" || ctrl.type === "number" || typeof defaults[key] === "number") state[key] = Number(ctrl.value);
          else state[key] = ctrl.value;
          notify(key);
        };
        ctrl.addEventListener("input", handler);
        ctrl.addEventListener("change", handler);
      });

      const presets = slideEl.querySelectorAll("[data-cw-preset]");
      presets.forEach(btn => {
        btn.addEventListener("click", () => {
          try {
            const patch = JSON.parse(btn.getAttribute("data-cw-preset") || "{}");
            Object.assign(state, patch);
            syncInputs();
            notify("preset");
          } catch (err) {
            console.error("[Courseware preset parse error]", err);
          }
        });
      });

      Courseware.onReset(slideEl, () => {
        Object.assign(state, defaults);
        syncInputs();
        notify("reset");
      });

      syncInputs();
      notify("init");
      return {
        getState() { return Object.assign({}, state); },
        setState(patch) { Object.assign(state, patch); syncInputs(); notify("setState"); },
      };
    },
    animate(slideTarget, renderFrame) {
      const slideEl = resolveSlide(slideTarget);
      let rafId = 0;
      let running = false;
      let startTs = 0;
      function tick(ts) {
        if (!running) return;
        if (!startTs) startTs = ts;
        try { renderFrame((ts - startTs) / 1000, ts); } catch (err) { console.error(err); running = false; return; }
        rafId = window.requestAnimationFrame(tick);
      }
      Courseware.onEnter(slideEl, () => {
        if (running) return;
        running = true;
        rafId = window.requestAnimationFrame(tick);
      });
      Courseware.onLeave(slideEl, () => {
        running = false;
        if (rafId) window.cancelAnimationFrame(rafId);
      });
      return {
        stop() { running = false; if (rafId) window.cancelAnimationFrame(rafId); },
      };
    },
  };
  window.Courseware = Courseware;

  function initDeclarativeWidgets(slideEl) {
    // 1. POE Predict-Observe-Explain Scaffold
    slideEl.querySelectorAll("[data-cw-poe]").forEach(poe => {
      const choices = Array.from(poe.querySelectorAll("[data-cw-predict-choice]"));
      const status = poe.querySelector("[data-cw-poe-status]");
      const verifyBtn = poe.querySelector("[data-cw-poe-verify]");
      const explainBox = poe.querySelector("[data-cw-poe-explain]");
      if (!choices.length) return;
      const defaultExplain = explainBox ? explainBox.textContent.trim() : "";
      let predicted = null;
      let verified = false;

      const revealExplanation = () => {
        if (!predicted || verified) return;
        verified = true;
        const isCorrect = predicted.getAttribute("data-cw-predict-correct") === "true";
        choices.forEach(c => {
          const right = c.getAttribute("data-cw-predict-correct") === "true";
          c.classList.toggle("is-verified-correct", right);
          if (c === predicted && !right) c.classList.add("is-verified-wrong");
        });
        if (status) {
          status.textContent = isCorrect
            ? "预测命中！你的直觉与实验现象一致："
            : "认知突破！实验现象与直觉预测不同，请看机理解析：";
        }
        if (explainBox) {
          const custom = predicted.getAttribute("data-cw-explain") || poe.getAttribute("data-cw-explain") || defaultExplain;
          if (custom) explainBox.textContent = custom;
          explainBox.classList.add("is-visible");
        }
      };

      const resetPoe = () => {
        predicted = null;
        verified = false;
        choices.forEach(c => c.classList.remove("is-predicted", "is-verified-correct", "is-verified-wrong"));
        if (status) status.textContent = "第一步：请先点击上方选项做出你的直觉预测";
        if (explainBox) {
          explainBox.textContent = defaultExplain;
          explainBox.classList.remove("is-visible");
        }
      };

      choices.forEach(choice => {
        choice.addEventListener("click", () => {
          predicted = choice;
          verified = false;
          choices.forEach(c => {
            c.classList.toggle("is-predicted", c === choice);
            c.classList.remove("is-verified-correct", "is-verified-wrong");
          });
          if (explainBox) explainBox.classList.remove("is-visible");
          const hasLabControls = Boolean(slideEl.querySelector("input[name], select[name], [data-cw-control], [data-cw-preset]"));
          if (!verifyBtn && !hasLabControls) {
            revealExplanation();
          } else if (status) {
            status.textContent = "已锁定预测！第二步：请拖动实验参数观察现象" + (verifyBtn ? "，或点击【揭晓机理解析】" : "（操作后自动揭晓原理解析）");
          }
        });
      });

      if (verifyBtn) verifyBtn.addEventListener("click", revealExplanation);
      pushHook(interactionHooks, slideEl, () => { if (predicted && !verified) revealExplanation(); });
      resetPoe();
      Courseware.onReset(slideEl, resetPoe);
    });

    // 2. Counterfactual / State Contrast Toggle
    slideEl.querySelectorAll("[data-cw-compare]").forEach(comp => {
      const modes = Array.from(comp.querySelectorAll("[data-cw-mode]"));
      const views = Array.from(comp.querySelectorAll("[data-cw-view]"));
      const viewsWrap = comp.querySelector(".cw-compare-views") || (views[0] && views[0].parentElement);
      const insightBox = comp.querySelector("[data-cw-compare-insight]");
      if (!modes.length) return;
      const activateMode = btn => {
        const key = btn.getAttribute("data-cw-mode");
        const isBoth = key === "both" || key === "all";
        modes.forEach(m => m.classList.toggle("is-active", m === btn));
        if (viewsWrap && viewsWrap.classList) {
          viewsWrap.classList.toggle("is-side-by-side", isBoth && views.length >= 2);
        }
        views.forEach(v => {
          v.classList.toggle("is-active", isBoth || v.getAttribute("data-cw-view") === key);
        });
        const insight = btn.getAttribute("data-cw-insight");
        if (insightBox && insight) insightBox.textContent = insight;
      };
      const defaultBtn = modes.find(m => m.classList.contains("is-active")) || modes[0];
      modes.forEach(btn => btn.addEventListener("click", () => activateMode(btn)));
      activateMode(defaultBtn);
      Courseware.onReset(slideEl, () => activateMode(defaultBtn));
    });

    // 3. Tabs
    slideEl.querySelectorAll("[data-cw-tabs]").forEach(group => {
      const tabs = Array.from(group.querySelectorAll("[data-cw-tab]"));
      const panels = Array.from(group.querySelectorAll("[data-cw-panel]"));
      if (!tabs.length) return;
      const activateTab = key => {
        tabs.forEach(t => t.classList.toggle("is-active", t.getAttribute("data-cw-tab") === key));
        panels.forEach(p => p.classList.toggle("is-active", p.getAttribute("data-cw-panel") === key));
      };
      const defaultKey = (tabs.find(t => t.classList.contains("is-active")) || tabs[0]).getAttribute("data-cw-tab");
      tabs.forEach(tab => tab.addEventListener("click", () => activateTab(tab.getAttribute("data-cw-tab"))));
      activateTab(defaultKey);
      Courseware.onReset(slideEl, () => activateTab(defaultKey));
    });

    // 4. Stepper
    slideEl.querySelectorAll("[data-cw-stepper]").forEach(stepper => {
      const steps = Array.from(stepper.querySelectorAll("[data-cw-step]"));
      const navs = Array.from(stepper.querySelectorAll("[data-cw-step-nav]"));
      const prev = stepper.querySelector("[data-cw-step-prev]");
      const next = stepper.querySelector("[data-cw-step-next]");
      const status = stepper.querySelector("[data-cw-step-status]");
      if (!steps.length) return;
      let idx = 0;
      const showStep = targetIdx => {
        idx = Math.max(0, Math.min(steps.length - 1, targetIdx));
        steps.forEach((s, i) => s.classList.toggle("is-active", i === idx));
        navs.forEach((n, i) => n.classList.toggle("is-active", i === idx));
        if (prev) prev.disabled = idx === 0;
        if (next) next.disabled = idx === steps.length - 1;
        if (status) status.textContent = (idx + 1) + " / " + steps.length;
      };
      navs.forEach((nav, i) => nav.addEventListener("click", () => showStep(i)));
      if (prev) prev.addEventListener("click", () => showStep(idx - 1));
      if (next) next.addEventListener("click", () => showStep(idx + 1));
      showStep(0);
      Courseware.onReset(slideEl, () => showStep(0));
    });

    // 5. Inspector / Hotspots
    slideEl.querySelectorAll("[data-cw-inspector]").forEach(inspector => {
      const items = Array.from(inspector.querySelectorAll("[data-cw-item], [data-cw-target]"));
      const titleBox = inspector.querySelector("[data-cw-inspector-title]");
      const bodyBox = inspector.querySelector("[data-cw-inspector-body]");
      const detailPanels = Array.from(inspector.querySelectorAll("[data-cw-detail-panel]"));
      if (!items.length) return;
      const selectItem = item => {
        items.forEach(el => el.classList.toggle("is-active", el === item));
        const key = item.getAttribute("data-cw-target") || item.getAttribute("data-cw-item");
        if (detailPanels.length && key) {
          detailPanels.forEach(p => p.classList.toggle("is-active", p.getAttribute("data-cw-detail-panel") === key));
        }
        const t = item.getAttribute("data-cw-title");
        const d = item.getAttribute("data-cw-detail");
        if (titleBox && t !== null) titleBox.textContent = t;
        if (bodyBox && d !== null) bodyBox.textContent = d;
      };
      items.forEach(item => item.addEventListener("click", () => selectItem(item)));
      const initial = items.find(el => el.classList.contains("is-active")) || items[0];
      selectItem(initial);
      Courseware.onReset(slideEl, () => selectItem(initial));
    });

    // 6. Reveal Cards
    slideEl.querySelectorAll("[data-cw-reveal]").forEach(card => {
      const initiallyOpen = card.classList.contains("is-open");
      card.addEventListener("click", () => card.classList.toggle("is-open"));
      Courseware.onReset(slideEl, () => card.classList.toggle("is-open", initiallyOpen));
    });

    // 7. Misconception-Diagnostic Quiz
    slideEl.querySelectorAll("[data-cw-quiz]").forEach(quiz => {
      const options = Array.from(quiz.querySelectorAll("[data-cw-option]"));
      const feedback = quiz.querySelector("[data-cw-feedback]");
      const quizReset = quiz.querySelector("[data-cw-quiz-reset]");
      if (!options.length) return;
      const clearQuiz = () => {
        options.forEach(opt => opt.classList.remove("is-correct", "is-wrong", "is-selected"));
        if (feedback) {
          feedback.className = "";
          feedback.replaceChildren();
        }
      };
      options.forEach(opt => {
        opt.addEventListener("click", () => {
          clearQuiz();
          const isCorrect = opt.getAttribute("data-cw-correct") === "true";
          opt.classList.add("is-selected", isCorrect ? "is-correct" : "is-wrong");
          if (!isCorrect) {
            const answer = options.find(o => o.getAttribute("data-cw-correct") === "true");
            if (answer) answer.classList.add("is-correct");
          }
          if (feedback) {
            const misconception = !isCorrect ? opt.getAttribute("data-cw-misconception") : null;
            if (misconception) {
              const tag = document.createElement("span");
              tag.className = "cw-misconception-tag";
              tag.textContent = "典型误区诊断 · " + misconception;
              feedback.appendChild(tag);
            }
            const explain = opt.getAttribute("data-cw-explain")
              || quiz.getAttribute(isCorrect ? "data-cw-correct-text" : "data-cw-wrong-text")
              || (isCorrect ? "回答正确！" : "再想一想，已为你标出正确选项。");
            const textNode = document.createElement("div");
            textNode.textContent = explain;
            feedback.appendChild(textNode);

            const gotoSlide = Number(opt.getAttribute("data-cw-goto-slide") || (!isCorrect ? quiz.getAttribute("data-cw-goto-slide") : "") || 0);
            if (gotoSlide >= 1 && gotoSlide <= slides.length) {
              const jumpBtn = document.createElement("button");
              jumpBtn.type = "button";
              jumpBtn.className = "cw-btn";
              jumpBtn.style.alignSelf = "flex-start";
              jumpBtn.textContent = "跳回第 " + gotoSlide + " 页实验现场验证 →";
              jumpBtn.addEventListener("click", () => Courseware.goTo(gotoSlide - 1));
              feedback.appendChild(jumpBtn);
            }
            feedback.classList.add("is-visible", isCorrect ? "is-correct" : "is-wrong");
          }
        });
      });
      if (quizReset) quizReset.addEventListener("click", clearQuiz);
      Courseware.onReset(slideEl, clearQuiz);
    });
  }

  function updateScale() {
    const vw = viewport.clientWidth || window.innerWidth;
    const vh = viewport.clientHeight || window.innerHeight;
    const scale = Math.min(vw / 1920, vh / 1080);
    stage.style.setProperty("--cw-scale", String(Math.max(0.1, scale)));
  }

  function activateSlide(nextIndex) {
    if (!slides.length) return;
    const clamped = Math.max(0, Math.min(slides.length - 1, nextIndex));
    if (clamped === currentIndex) return;
    const prevSlide = slides[currentIndex];
    if (prevSlide) {
      prevSlide.classList.remove("is-active");
      runHooks(leaveHooks, prevSlide);
    }
    currentIndex = clamped;
    const active = slides[currentIndex];
    active.classList.add("is-active");
    runHooks(enterHooks, active);

    const pct = slides.length === 1 ? 100 : ((currentIndex + 1) / slides.length) * 100;
    progressBar.style.width = pct.toFixed(2) + "%";
    const title = active.getAttribute("data-cw-title") || "";
    statusEl.textContent = (currentIndex + 1) + " / " + slides.length + (title ? " · " + title : "");
    prevBtn.disabled = currentIndex === 0;
    nextBtn.disabled = currentIndex === slides.length - 1;
    const isInteractive = active.getAttribute("data-cw-interactive") === "true";
    resetBtn.disabled = !isInteractive;
    overviewCards.forEach((c, idx) => c.classList.toggle("is-current", idx === currentIndex));
    const notes = active.getAttribute("data-cw-notes") || "（本页未附讲义备注）";
    notesBody.textContent = notes;
    try { history.replaceState(null, "", "#slide-" + (currentIndex + 1)); } catch (_) {}
  }

  function toggleOverview(force) {
    const next = typeof force === "boolean" ? force : !overview.classList.contains("is-open");
    overview.classList.toggle("is-open", next);
  }

  function toggleNotes(force) {
    const next = typeof force === "boolean" ? force : !notesDrawer.classList.contains("is-open");
    notesDrawer.classList.toggle("is-open", next);
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  updateScale();
  window.addEventListener("resize", updateScale);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(updateScale).observe(viewport);
  }

  slides.forEach(initDeclarativeWidgets);
  if (Array.isArray(window.__CW_SLIDE_BOOT__)) {
    window.__CW_SLIDE_BOOT__.forEach(entry => {
      const el = document.getElementById(entry.id);
      if (!el) return;
      try { entry.fn(el, Courseware, entry.index); }
      catch (err) { console.error("[Courseware slide script error]", entry.id, err); }
    });
  }

  prevBtn.addEventListener("click", () => Courseware.prev());
  nextBtn.addEventListener("click", () => Courseware.next());
  resetBtn.addEventListener("click", () => {
    const active = slides[currentIndex];
    if (active) runHooks(resetHooks, active);
  });
  gridBtn.addEventListener("click", () => toggleOverview());
  overviewClose.addEventListener("click", () => toggleOverview(false));
  overviewCards.forEach((card, idx) => {
    card.addEventListener("click", () => {
      toggleOverview(false);
      activateSlide(idx);
    });
  });
  notesBtn.addEventListener("click", () => toggleNotes());
  fullBtn.addEventListener("click", toggleFullscreen);

  window.addEventListener("keydown", e => {
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea" || tag === "select" || (e.target && e.target.isContentEditable)) return;
    if (e.key === "Escape") {
      toggleOverview(false);
      toggleNotes(false);
      return;
    }
    if (overview.classList.contains("is-open")) return;
    if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
      e.preventDefault();
      Courseware.next();
    } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
      e.preventDefault();
      Courseware.prev();
    } else if (e.key === "Home") {
      e.preventDefault();
      activateSlide(0);
    } else if (e.key === "End") {
      e.preventDefault();
      activateSlide(slides.length - 1);
    } else if (e.key === "g" || e.key === "G") {
      e.preventDefault();
      toggleOverview();
    } else if (e.key === "n" || e.key === "N") {
      e.preventDefault();
      toggleNotes();
    } else if (e.key === "f" || e.key === "F") {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      const active = slides[currentIndex];
      if (active) runHooks(resetHooks, active);
    }
  });

  let touchStartX = 0;
  let touchStartY = 0;
  viewport.addEventListener("touchstart", e => {
    if (e.touches.length !== 1) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
  }, { passive: true });
  viewport.addEventListener("touchend", e => {
    if (e.changedTouches.length !== 1) return;
    const targetTag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : "";
    if (targetTag === "input" || targetTag === "canvas") return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 64 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      if (dx < 0) Courseware.next();
      else Courseware.prev();
    }
  }, { passive: true });

  const hashMatch = /^#slide-(\d+)$/.exec(window.location.hash || "");
  const initialIdx = hashMatch ? Number(hashMatch[1]) - 1 : 0;
  activateSlide(Number.isFinite(initialIdx) ? initialIdx : 0);
})();
`;

const KIND_LABELS: Record<CoursewareSlideInput["kind"], string> = {
  cover: "封面导学",
  concept: "概念图解",
  simulation: "交互实验",
  stepper: "分步推演",
  explorer: "精读探究",
  comparison: "对比辨析",
  quiz: "诊断测验",
  summary: "结构总结",
};

export function validateAndCompileCourseware(
  input: CoursewareBuild,
  sources: SlideFragmentSource[],
): CompiledCoursewareOutcome {
  const issues: CoursewareValidationIssue[] = [];
  const warnings: string[] = [];

  const seenIds = new Set<string>();
  for (const slide of input.slides) {
    if (seenIds.has(slide.id)) {
      issues.push({
        code: "DUPLICATE_SLIDE_ID",
        slideId: slide.id,
        path: slide.path,
        message: `Duplicate slide id "${slide.id}". Each slide in courseware.build must have a unique id.`,
      });
    }
    seenIds.add(slide.id);
  }

  validateThemeContrast(input.theme, issues, warnings);
  validateLayoutRhythm(input.slides, issues, warnings);

  const parsedSlides = sources.map((source, index) =>
    inspectSlideFragment(source, index, issues, warnings),
  );

  const interactiveSlides = parsedSlides.filter(s => s.interactive).length;
  const deepInteractiveSlides = parsedSlides.filter(s => s.deepInteractive).length;

  if (parsedSlides.length >= 3 && interactiveSlides === 0) {
    issues.push({
      code: "MISSING_INTERACTIVITY",
      message:
        "Courseware with 3 or more slides must include at least 1 genuinely interactive slide (e.g. Canvas/SVG simulation with controls, data-cw-poe, data-cw-compare, data-cw-stepper, data-cw-inspector, or data-cw-quiz).",
    });
  } else if (parsedSlides.length >= 4 && deepInteractiveSlides === 0) {
    issues.push({
      code: "SHALLOW_INTERACTIVITY",
      message:
        "Anti-clickwork check failed: 4+ slide courseware cannot rely solely on shallow tabs/reveal cards. Include at least 1 deep pedagogical interaction (Canvas/SVG parameter lab, data-cw-poe predict-observe-explain, data-cw-compare counterfactual toggle, data-cw-stepper, data-cw-inspector, or data-cw-quiz).",
    });
  } else if (parsedSlides.length >= 6 && deepInteractiveSlides < 2) {
    warnings.push(
      `Only ${deepInteractiveSlides} of ${parsedSlides.length} slides contain deep pedagogical interactivity; aim for >= 50% active cognitive exploration slides.`,
    );
  }

  if (issues.length > 0) {
    return { ok: false, issues: issues.slice(0, 32) };
  }

  const backdrop = input.theme.backdrop ?? "soft-glow";
  const allScopedStyles = parsedSlides.flatMap(s => s.scopedStyles).join("\n\n");
  const slideSectionsHtml = parsedSlides
    .map(slide => {
      const slideDomId = `cw-slide-${slide.index + 1}`;
      const layoutAttr = slide.meta.layout ? ` data-cw-layout="${slide.meta.layout}"` : "";
      const notesAttr = slide.meta.notes ? ` data-cw-notes="${escapeHtml(slide.meta.notes)}"` : "";
      return `<!--cw-slide-start-->
      <section id="${slideDomId}" class="cw-slide" data-cw-id="${escapeHtml(slide.meta.id)}" data-cw-kind="${slide.meta.kind}"${layoutAttr} data-cw-title="${escapeHtml(slide.meta.title)}" data-cw-interactive="${slide.interactive}"${notesAttr}>
${slide.markup}
      </section>
<!--cw-slide-end-->`;
    })
    .join("\n");

  const overviewCardsHtml = parsedSlides
    .map(slide => {
      const kindLabel = KIND_LABELS[slide.meta.kind];
      const interactiveBadge = slide.deepInteractive ? " · 深度交互" : slide.interactive ? " · 可交互" : "";
      return `        <button type="button" class="cw-overview-card">
          <span class="cw-overview-num">P${String(slide.index + 1).padStart(2, "0")} · ${escapeHtml(kindLabel)}${interactiveBadge}</span>
          <span class="cw-overview-title">${escapeHtml(slide.meta.title)}</span>
        </button>`;
    })
    .join("\n");

  const slideBootEntries = parsedSlides
    .filter(s => s.scripts.length > 0)
    .map(slide => {
      const slideDomId = `cw-slide-${slide.index + 1}`;
      const combinedScript = slide.scripts.join("\n;\n");
      return `  { id: ${JSON.stringify(slideDomId)}, index: ${slide.index}, fn: function(slideRoot, Courseware, slideIndex) {\n"use strict";\n${combinedScript}\n  } }`;
    })
    .join(",\n");

  const fullHtml = `<!DOCTYPE html>
<html lang="${escapeHtml(input.language)}" data-cw-mode="${input.theme.mode}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.title)}${input.subtitle ? ` — ${escapeHtml(input.subtitle)}` : ""}</title>
  <style>
${buildThemeCssVariables(input.theme)}
${RUNTIME_STYLESHEET}
${allScopedStyles}
  </style>
</head>
<body>
  <main id="cw-viewport">
    <div id="cw-stage" data-cw-backdrop="${backdrop}" role="region" aria-label="${escapeHtml(input.title)}">
      <div id="cw-progress" aria-hidden="true"><div id="cw-progress-bar"></div></div>
${slideSectionsHtml}
    </div>
  </main>

  <nav id="cw-hud" aria-label="课件导航控制栏">
    <button type="button" id="cw-btn-prev" class="cw-hud-btn" title="上一页 (←)">← 上一页</button>
    <span id="cw-hud-status">1 / ${parsedSlides.length}</span>
    <button type="button" id="cw-btn-next" class="cw-hud-btn" title="下一页 (→ / Space)">下一页 →</button>
    <span class="cw-hud-sep" aria-hidden="true"></span>
    <button type="button" id="cw-btn-reset" class="cw-hud-btn" title="重置当前页交互状态 (R)">重置 (R)</button>
    <button type="button" id="cw-btn-grid" class="cw-hud-btn" title="页面总览网格 (G)">目录 (G)</button>
    <button type="button" id="cw-btn-notes" class="cw-hud-btn" title="讲义与教学备注 (N)">讲义 (N)</button>
    <button type="button" id="cw-btn-full" class="cw-hud-btn" title="全屏演示 (F)">全屏 (F)</button>
  </nav>

  <aside id="cw-notes" aria-label="讲义备注">
    <div id="cw-notes-title">教学讲义与备注</div>
    <div id="cw-notes-body"></div>
  </aside>

  <div id="cw-overview" role="dialog" aria-modal="true" aria-label="课件页面总览">
    <div class="cw-overview-head">
      <div>
        <strong style="font-size: 22px;">${escapeHtml(input.title)}</strong>
        <span style="margin-left: 12px; opacity: 0.75; font-size: 15px;">共 ${parsedSlides.length} 页 · ${deepInteractiveSlides} 页深度教学交互</span>
      </div>
      <button type="button" id="cw-overview-close" class="cw-btn">关闭 (Esc)</button>
    </div>
    <div class="cw-overview-grid">
${overviewCardsHtml}
    </div>
  </div>

  <script>
window.__CW_SLIDE_BOOT__ = [
${slideBootEntries}
];
${RUNTIME_SCRIPT}
  </script>
</body>
</html>
`;

  return {
    ok: true,
    html: fullHtml,
    slideCount: parsedSlides.length,
    interactiveSlides,
    warnings: warnings.slice(0, 32),
  };
}

export function coursewareBuilder(repository: WorkspaceRepository) {
  let active = 0;
  return async (
    input: CoursewareBuild,
    scope: WorkspaceAuthorization,
    guard: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<CoursewareBuildResult> => {
    await guard();
    signal.throwIfAborted();

    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const runScope = JSON.stringify({
      tool: "courseware.build",
      runId: scope.runId,
      attempt: scope.attempt,
      leaseId: scope.leaseId,
      request: digest,
    });
    const jobId = v5(runScope, scope.workspaceId);

    const authorizeStep = async () => {
      await guard();
      signal.throwIfAborted();
    };

    const prior = await repository.exportReceipt(scope.actor, scope.workspaceId, jobId, runScope);
    if (prior) {
      await authorizeStep();
      const cleanedFragments = await repository.cleanupCoursewareFragments(scope, input, authorizeStep);
      return {
        ok: true,
        file: prior,
        slideCount: input.slides.length,
        interactiveSlides: input.slides.filter(s =>
          ["simulation", "stepper", "explorer", "comparison", "quiz"].includes(s.kind),
        ).length,
        cleanedFragments,
        warnings: [],
      };
    }

    if (active >= 4) throw new WorkspaceError(429, "QUOTA_EXCEEDED");
    active++;
    try {
      const sources: SlideFragmentSource[] = [];
      for (const slide of input.slides) {
        await authorizeStep();
        const file = await repository.read(scope.actor, scope.workspaceId, slide.path, guard);
        if (file.version !== slide.version) {
          throw new WorkspaceError(409, "VERSION_CONFLICT");
        }
        sources.push({ meta: slide, html: file.content });
      }

      const outcome = validateAndCompileCourseware(input, sources);
      if (!outcome.ok) {
        await authorizeStep();
        return { ok: false, issues: outcome.issues };
      }

      const bytes = Buffer.from(outcome.html, "utf8");

      await authorizeStep();
      const saved = await repository.writeCourseware(
        scope.actor,
        scope.workspaceId,
        input.outputPath,
        input.expectedVersion,
        bytes,
        jobId,
        runScope,
        authorizeStep,
        scope,
      );

      const cleanedFragments = await repository.cleanupCoursewareFragments(scope, input, authorizeStep);

      return {
        ok: true,
        file: saved,
        slideCount: outcome.slideCount,
        interactiveSlides: outcome.interactiveSlides,
        cleanedFragments,
        warnings: outcome.warnings,
      };
    } finally {
      active--;
    }
  };
}
