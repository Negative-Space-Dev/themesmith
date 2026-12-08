import { emit, hasAttribute, scanHtmlTags, type SourceFile } from "../lib/io";

export function checkVideo(files: SourceFile[]): void {
  scanHtmlTags(files, "video", ({ file, lineNumber, tag }) => {
    const location = `${file.path}:${lineNumber}`;

    if (!hasAttribute(tag, "poster")) {
      emit("VID-01", location, "<video> without poster");
    }

    if (hasAttribute(tag, "autoplay", { boolean: true })) {
      if (!hasAttribute(tag, "muted", { boolean: true })) {
        emit("VID-02", location, "<video autoplay> without muted");
      }
      if (!hasAttribute(tag, "playsinline", { boolean: true })) {
        emit("VID-02", location, "<video autoplay> without playsinline");
      }
    }

    if (!/\bdata-lazy-video\b/i.test(tag)) {
      emit(
        "VID-03",
        location,
        "<video> without lazy-video pattern — use lazy-video snippet or confirm exception",
      );
    }
  });

  scanHtmlTags(files, "iframe", ({ file, lineNumber, tag }) => {
    const location = `${file.path}:${lineNumber}`;

    if (!/youtube|youtu\.be|vimeo/i.test(tag)) {
      return;
    }

    if (!/(?<![\w-])loading\s*=\s*(?:"lazy"|'lazy'|lazy(?=\s|>|\/?>|$))/i.test(tag)) {
      emit(
        "VID-03",
        location,
        "video iframe without loading=lazy — add lazy or confirm exception",
      );
    }
  });
}
