import { emit, LIQUID_OUTPUT, LIQUID_TAG, scanMatches, type SourceFile } from "../lib/io";

// Loops over these can hold hundreds of items, so a loop nested with one is worth flagging. A nested loop over
// small, bounded lists (a product's options and their values) is not.
const LARGE_LIST = /\bin\s+[\w.[\]'"-]*\b(?:products|variants|collections|all_products|results|articles|blogs|linklists|metaobjects|orders|line_items|items)\b/i;

// A `{% render %}` argument whose value is a whole object (`product: product`, `card_product: section.settings.product`,
// `item: card_product`) rather than one of its fields (`title: product.title`).
const RENDER_OBJECT_ARGUMENT = /(?<![\w.])[a-z_][\w-]*\s*:\s*([a-z_][\w-]*(?:\.[\w-]+|\[[^\]]*\])*)/gi;
const OBJECT_NAME = /^(?:[\w-]+_)?(?:variant|product|collection|cart|item)s?$/i;

// A Liquid tag, `{{ }}` output, or one line of a `{% liquid %}` tag, with the tag name (`for`, `endfor`, `render`;
// empty for an output) and the line it starts on.
type Statement = { name: string; text: string; lineNumber: number };

function statementsOf(file: SourceFile): Statement[] {
  const statements: Statement[] = [];
  const nameOf = (text: string) => text.match(/^\{%-?\s*(\w+)/)?.[1]?.toLowerCase() ?? "";

  scanMatches([file], new RegExp(`${LIQUID_OUTPUT}|${LIQUID_TAG}`, "g"), ({ lineNumber, tag }) => {
    if (nameOf(tag) !== "liquid") {
      statements.push({ name: nameOf(tag), text: tag, lineNumber });
      return;
    }
    tag.split("\n").forEach((line, i) => {
      const text = line.replace(/^\s*\{%-?\s*liquid\b/, "").replace(/-?%\}\s*$/, "").trim();
      if (text) {
        statements.push({ name: nameOf(`{% ${text}`), text, lineNumber: lineNumber + i });
      }
    });
  });

  return statements;
}

function passesObject(renderTag: string): boolean {
  // Normalize literal bracket property access (`product['title']` -> `product.title`) before stripping quoted
  // string values so `title: product['title']` and `title: 'Shop: product'` aren't mistaken for whole objects.
  const normalized = renderTag
    .replace(/\[['"]([a-z_][\w-]*)['"]\]/gi, ".$1")
    .replace(/'[^']*'|"[^"]*"/g, " ");
  for (const [, value] of normalized.matchAll(RENDER_OBJECT_ARGUMENT)) {
    const lastSegment = value.replace(/(?:\[[^\]]*\])+$/, "").split(".").pop() ?? "";
    if (OBJECT_NAME.test(lastSegment)) return true;
  }
  return false;
}

export function checkLiquidPerformance(files: SourceFile[]): void {
  for (const file of files.filter((file) => /\.liquid$/i.test(file.path))) {
    const loops: boolean[] = [];
    let paginateDepth = 0;

    for (const { name, text, lineNumber } of statementsOf(file)) {
      const location = `${file.path}:${lineNumber}`;

      if (name === "for") {
        const large = LARGE_LIST.test(text);
        if (loops.length > 0 && (large || loops.some(Boolean))) {
          emit("LIQUID-01", location, `nested {% for %} (depth ${loops.length + 1}) over a list that can be large`);
        }
        loops.push(large);

        if (
          /\b(?:collection|collections(?:\[[^\]]+\]|\.[\w-]+)|all_products)\b.*\.products\b/i.test(text) &&
          !/\blimit\s*:/i.test(text) &&
          paginateDepth === 0
        ) {
          emit("LIQUID-02", location, "for over collection without limit:/paginate");
        }
      } else if (name === "endfor") {
        loops.pop();
      } else if (name === "paginate") {
        paginateDepth += 1;
      } else if (name === "endpaginate") {
        paginateDepth = Math.max(0, paginateDepth - 1);
      }

      if (/(?<![\w.])(?:all_products\s*(?:\[|\.)|(?:collections|linklists)\s*(?:\[|\.[\w-]+))/i.test(text)) {
        emit("LIQUID-03", location, "expensive global object lookup");
      }

      if (name === "include") {
        emit("LIQUID-04", location, "deprecated {% include %} (prefer {% render %})");
      }

      if (/['"]now['"]\s*\|\s*date/i.test(text)) {
        emit("LIQUID-06", location, "cache-breaking 'now' | date operation");
      }

      if (name === "render" && passesObject(text)) {
        emit("LIQUID-07", location, "render passes whole object instead of primitives");
      }

      if (/\b(product|collection|cart|all_products|collections)\s*\|\s*json\b/i.test(text)) {
        emit("LIQUID-08", location, "large object | json serialization");
      }
    }
  }
}
