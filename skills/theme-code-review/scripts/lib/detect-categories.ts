import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SourceFile } from "./io";

const CATEGORY_SIGNALS: { id: string; pattern: RegExp }[] = [
  {
    id: "images",
    pattern: /<img\b|image_tag|image_url|<picture\b|srcset/i,
  },
  {
    id: "video",
    pattern: /<video|video_tag|external_video|youtube|vimeo/i,
  },
  {
    id: "liquid-performance",
    pattern:
      /\{%-?\s*for\s|paginate|all_products|\.products|\| json|'now'\s*\|\s*date|\{%-?\s*render|\{%-?\s*include|\bcollections\b|linklists|\{%-?\s*(liquid|assign|capture)\s/i,
  },
  {
    id: "modals-dialogs",
    pattern: /<dialog\b|aria-modal|(?<![\w-])role\s*=\s*(?:"dialog"|'dialog'|dialog(?=\s|>|\/>|$))|\b(?:[\w-]+[-_])?(?:modal|dialog|popover|drawer|off-?canvas)\b/i,
  },
  {
    id: "tailwind",
    pattern: /@apply\b|@tailwind\b|tailwind\.config|@theme\b|@import\s+["']tailwindcss/i,
  },
];

export function detectCategories(files: SourceFile[]): string[] {
  const combined = files.map((file) => file.content).join("\n");
  const matched: string[] = [];

  for (const { id, pattern } of CATEGORY_SIGNALS) {
    if (pattern.test(combined) || (id === "tailwind" && files.some((file) => usesTailwind(file.path)))) {
      matched.push(id);
    }
  }

  return matched;
}

const THEME_ROOT_MARKERS = [".git", "shopify.theme.toml", join("layout", "theme.liquid"), join(".agents", "themesmith.json")];

// Whether each folder, or one above it up to the theme's root, uses Tailwind.
const tailwindByDir = new Map<string, boolean>();

// Whether the project a file belongs to uses Tailwind: a Tailwind config, or Tailwind in a package.json, in the
// file's folder or any folder above it up to the theme's root.
function usesTailwind(filePath: string): boolean {
  const visited: string[] = [];
  let found = false;

  for (let dir = dirname(resolve(filePath)); ; dir = dirname(dir)) {
    const cached = tailwindByDir.get(dir);
    if (cached !== undefined) {
      found = cached;
      break;
    }
    visited.push(dir);
    if (hasTailwind(dir)) {
      found = true;
      break;
    }
    if (THEME_ROOT_MARKERS.some((marker) => existsSync(join(dir, marker))) || dirname(dir) === dir) break;
  }

  for (const dir of visited) tailwindByDir.set(dir, found);
  return found;
}

function hasTailwind(dir: string): boolean {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {}
  if (names.some((name) => /^tailwind\.config\./.test(name))) return true;
  if (!names.includes("package.json")) return false;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return Object.keys(deps).some((name) => name === "tailwindcss" || name.startsWith("@tailwindcss/"));
  } catch {
    return false;
  }
}
