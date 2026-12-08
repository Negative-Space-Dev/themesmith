import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

// `content` is the file with comments blanked out (see `blankComments`), so every offset and line number still
// matches the file on disk. `lineStarts` holds the offset where each line begins.
export type SourceFile = {
  path: string;
  content: string;
  lines: string[];
  lineStarts: number[];
};

export type HtmlTagMatch = {
  file: SourceFile;
  lineNumber: number;
  index: number;
  tag: string;
};

let findingCount = 0;

// One Liquid output (`{{ … }}`) or tag (`{% … %}`), ending at the first closing delimiter so a scan can't backtrack
// across later ones.
export const LIQUID_OUTPUT = String.raw`\{\{(?:(?!\}\})[\s\S])*\}\}`;
export const LIQUID_TAG = String.raw`\{%(?:(?!%\})[\s\S])*%\}`;

// The inside of an opening tag, up to its closing `>`. A `>` inside Liquid (`{% if count > 0 %}`) or inside a
// quoted attribute value doesn't end the tag.
const TAG_BODY = String.raw`(?:${LIQUID_TAG}|${LIQUID_OUTPUT}|"[^"]*"|'[^']*'|\{(?![{%])|[^>{"'])*`;

const LIQUID_COMMENTS = new RegExp(
  `(${[
    String.raw`\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}`,
    String.raw`\{%-?\s*raw\s*-?%\}[\s\S]*?\{%-?\s*endraw\s*-?%\}`,
    String.raw`\{%-?\s*#(?:(?!%\})[\s\S])*%\}`,
  ].join("|")})|${LIQUID_OUTPUT}|${LIQUID_TAG}`,
  "g",
);

// Matched left to right, so the opener that comes first wins: an `<!--` inside a Liquid string or an HTML tag's
// quoted attribute stays code, and a `{% comment %}` inside an HTML comment is blanked with it.
const COMMENTS = new RegExp(
  `(${[
    String.raw`\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}`,
    String.raw`\{%-?\s*raw\s*-?%\}[\s\S]*?\{%-?\s*endraw\s*-?%\}`,
    String.raw`\{%-?\s*#(?:(?!%\})[\s\S])*%\}`,
    String.raw`<!--[\s\S]*?-->`,
  ].join("|")})|(<\\s*[a-z][\\w:-]*\\b${TAG_BODY}>)|${LIQUID_OUTPUT}|${LIQUID_TAG}`,
  "gi",
);

const blank = (text: string) => text.replace(/[^\n]/g, " ");

function blankLiquidTag(match: string): string {
  if (!/^\{%-?\s*liquid\b/.test(match)) return match;
  return match.replace(/^([ \t]*)(#.*?)(-?%\}\s*)?$/gm, (_, indent: string, text: string, close = "") => indent + blank(text) + close);
}

function blankComments(content: string): string {
  return content.replace(COMMENTS, (match, comment: string | undefined, htmlTag: string | undefined) => {
    if (comment !== undefined) return blank(match);
    if (htmlTag !== undefined) {
      return htmlTag.replace(LIQUID_COMMENTS, (m, lc: string | undefined) => (lc !== undefined ? blank(m) : blankLiquidTag(m)));
    }
    return blankLiquidTag(match);
  });
}

function lineStartsOf(content: string): number[] {
  const starts = [0];
  for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

// The 1-based line holding `index`.
export function lineNumberAt(lineStarts: number[], index: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= index) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

// Reads each input, warning about and skipping the ones that can't be read. Exits 2 when none can.
export function readSourceFiles(paths: string[]): SourceFile[] {
  const files: SourceFile[] = [];

  for (const inputPath of paths) {
    try {
      const path = resolve(inputPath);
      if (!statSync(path).isFile()) {
        console.error(`skipping unreadable input: ${inputPath} (not a file)`);
        continue;
      }
      const content = blankComments(readFileSync(path, "utf8").replace(/\r\n/g, "\n"));
      files.push({ path: inputPath, content, lines: content.split("\n"), lineStarts: lineStartsOf(content) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`skipping unreadable input: ${inputPath} (${message})`);
    }
  }

  if (files.length === 0) {
    console.error("no readable input files");
    process.exit(2);
  }

  return files;
}

export function emit(itemId: string, location: string, message: string): void {
  findingCount += 1;
  console.log(`${itemId}\t${location}\t${message}`);
}

export function getFindingCount(): number {
  return findingCount;
}

// Whether an HTML tag has an attribute: `width=` but not `data-width=`. A boolean attribute (`muted`) needs no value.
export function hasAttribute(tag: string, name: string, { boolean = false } = {}): boolean {
  return new RegExp(`(?<![\\w-])${name}${boolean ? "(?![\\w-])" : "\\s*="}`, "i").test(tag);
}

export function scanMatches(
  files: SourceFile[],
  pattern: RegExp,
  onMatch: (match: HtmlTagMatch) => void,
): void {
  for (const file of files) {
    for (const match of file.content.matchAll(pattern)) {
      const index = match.index ?? 0;
      onMatch({ file, lineNumber: lineNumberAt(file.lineStarts, index), index, tag: match[0] });
    }
  }
}

export function scanHtmlTags(
  files: SourceFile[],
  tagName: string,
  onMatch: (match: HtmlTagMatch) => void,
): void {
  scanMatches(files, new RegExp(`<\\s*${tagName}\\b${TAG_BODY}>`, "gi"), onMatch);
}

export function scanHtmlElements(
  files: SourceFile[],
  onMatch: (match: HtmlTagMatch) => void,
): void {
  scanMatches(files, new RegExp(`<\\s*[a-z][\\w:-]*\\b${TAG_BODY}>`, "gi"), onMatch);
}

export function scanHtmlBlocks(
  files: SourceFile[],
  tagName: string,
  onMatch: (match: HtmlTagMatch) => void,
): void {
  scanMatches(files, new RegExp(`<\\s*${tagName}\\b[\\s\\S]*?<\\/\\s*${tagName}\\s*>`, "gi"), onMatch);
}
