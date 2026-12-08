import {
  emit,
  hasAttribute,
  LIQUID_OUTPUT,
  LIQUID_TAG,
  scanHtmlBlocks,
  scanHtmlTags,
  scanMatches,
  type SourceFile,
} from "../lib/io";

export function checkImages(files: SourceFile[]): void {
  scanHtmlTags(files, "img", ({ file, lineNumber, tag }) => {
    const location = `${file.path}:${lineNumber}`;
    const hasAspectRatio = /aspect-ratio\s*:/i.test(tag);

    if ((!hasAttribute(tag, "width") || !hasAttribute(tag, "height")) && !hasAspectRatio) {
      emit("IMG-01", location, "raw <img> without width/height or aspect-ratio");
    }

    if (!hasAttribute(tag, "alt")) {
      emit("IMG-04", location, "raw <img> missing alt attribute");
    }

    // `\b` on purpose: a lazy-loading `data-srcset` is still responsive.
    if (!/\bsrcset\s*=/i.test(tag) && !/icon|logo|sprite/i.test(tag)) {
      emit("IMG-03", location, "<img> without srcset (responsive)");
    }

    const srcMatch = tag.match(/(?<![\w-])src\s*=\s*("([^"]*)"|'([^']*)')/i);
    const srcValue = srcMatch?.[2] ?? srcMatch?.[3] ?? "";
    const isHardcodedSrc =
      !srcValue.includes("{{") &&
      !srcValue.includes("{%") &&
      (/^https?:\/\//i.test(srcValue) || /^\/\//.test(srcValue) || /^\/[^/]/.test(srcValue));

    emit(
      "IMG-05",
      location,
      isHardcodedSrc
        ? "raw <img> with a hardcoded image URL in src — evaluate image_tag or confirm intentional"
        : "raw <img> in source — evaluate image_tag or confirm intentional",
    );
  });

  scanHtmlBlocks(files, "picture", ({ file, lineNumber, tag }) => {
    if (!/<\s*img\b/i.test(tag)) {
      emit("IMG-06", `${file.path}:${lineNumber}`, "<picture> without fallback <img>");
    }
  });

  // Whole Liquid tags, since a formatter wraps a long `image_tag` call across lines. A `{% liquid %}` tag holds one
  // statement per line.
  scanMatches(files, new RegExp(`${LIQUID_OUTPUT}|${LIQUID_TAG}`, "g"), ({ file, lineNumber, tag }) => {
    const statements = /^\{%-?\s*liquid\b/.test(tag)
      ? tag.split("\n").map((text, i) => ({ text, line: lineNumber + i }))
      : [{ text: tag, line: lineNumber }];
    for (const { text, line } of statements) {
      if (/\|\s*image_tag\b/i.test(text) && !/\bwidths\s*:/i.test(text)) {
        emit("IMG-03", `${file.path}:${line}`, "image_tag without widths:");
      }
    }
  });
}
