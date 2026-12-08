import {
  emit,
  LIQUID_OUTPUT,
  LIQUID_TAG,
  lineNumberAt,
  scanHtmlElements,
  type SourceFile,
} from "../lib/io";

const ARBITRARY_UTILITY =
  /^!?-?(?:[a-z]+(?:-[a-z]+)*)?-?\[[^\]]+\]/i;

const COLOR_UTILITY_PREFIX =
  /^(?:bg|text|border|ring|outline|fill|stroke|from|via|to|decoration|accent|caret|shadow|divide|placeholder)(?:-|\[)/i;

const ARBITRARY_COLOR_VALUE =
  /^(?:#|rgb|hsl|oklch|lab|lch|color\()/i;

const ACCEPTABLE_ARBITRARY = [
  /^content-\[''\]$/i,
  /^content-\[""\]$/i,
  /\[var\(--/i,
];

const LIQUID = new RegExp(`${LIQUID_OUTPUT}|${LIQUID_TAG}`, "g");

// The utilities in a class list, without the Liquid that picks them (`{{ classes[0] }}`, `{% if full %}`).
function classTokens(value: string): string[] {
  return value.replace(LIQUID, " ").split(/\s+/).filter(Boolean);
}

// `className`, expression-valued `class={…}` (JSX/Preact), and `@apply` lists. Directly quoted HTML `class`
// attributes go through `scanHtmlElements`, which sees a tag written across lines whole.
function extractLineTokens(line: string): string[] {
  const tokens: string[] = [];

  for (const match of line.matchAll(
    /(?<![\w-])(?:className\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|\{`([^`]*)`\}|\{"([^"]*)"\}|\{'([^']*)'\})|class\s*=\s*(?:`([^`]*)`|\{`([^`]*)`\}|\{"([^"]*)"\}|\{'([^']*)'\}))/g,
  )) {
    tokens.push(...classTokens(match.slice(1).find((v) => v !== undefined) ?? ""));
  }

  for (const match of line.matchAll(/@apply\s+([^;]+)/gi)) {
    tokens.push(...classTokens(match[1]));
  }

  return tokens;
}

function getArbitraryValue(token: string): string | undefined {
  const match = token.match(/\[([^\]]+)\]/i);
  return match?.[1];
}

function isAcceptableArbitrary(token: string): boolean {
  return ACCEPTABLE_ARBITRARY.some((pattern) => pattern.test(token));
}

// The utility without its variants: `w-[347px]` for `md:hover:w-[347px]`.
function utility(token: string): string {
  return token.replace(/^(?:[\w-]+:|\[[^\]]*\]:|@[\w-]*:)+/, "");
}

function isArbitraryUtility(token: string): boolean {
  token = utility(token);
  if (!ARBITRARY_UTILITY.test(token)) {
    return false;
  }

  return !isAcceptableArbitrary(token);
}

function isArbitraryColorUtility(token: string): boolean {
  if (!isArbitraryUtility(token) || !COLOR_UTILITY_PREFIX.test(utility(token))) {
    return false;
  }

  const value = getArbitraryValue(utility(token));
  if (!value) {
    return false;
  }

  return ARBITRARY_COLOR_VALUE.test(value.trim());
}

export function checkTailwind(files: SourceFile[]): void {
  const reported = new Set<string>();

  function report(location: string, tokens: string[]): void {
    for (const token of tokens) {
      const key = `${location}\t${token}`;
      if (reported.has(key)) {
        continue;
      }

      if (isArbitraryColorUtility(token)) {
        reported.add(key);
        emit("TW-03", location, `arbitrary color utility ${token}`);
        continue;
      }

      if (isArbitraryUtility(token)) {
        reported.add(key);
        emit("TW-01", location, `arbitrary utility ${token}`);
      }
    }
  }

  for (const file of files) {
    file.lines.forEach((line, index) => {
      report(`${file.path}:${index + 1}`, extractLineTokens(line));
    });
  }

  scanHtmlElements(files, ({ file, index, tag }) => {
    const classMatch = tag.match(/(?<![\w-])class\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!classMatch) {
      return;
    }

    const line = lineNumberAt(file.lineStarts, index + (classMatch.index ?? 0));
    report(`${file.path}:${line}`, classTokens(classMatch[1] ?? classMatch[2]));
  });
}
