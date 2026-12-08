import { emit, hasAttribute, scanHtmlElements, type SourceFile } from "../lib/io";

function getAttribute(tag: string, name: string): string | undefined {
  const match = tag.match(
    new RegExp(`(?<![\\w-])${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"),
  );
  return match?.[2] ?? match?.[3] ?? match?.[4];
}

// A class naming the container itself (`modal`, `cart-drawer`), not one of its parts (`modal-close`,
// `cart-drawer__header`).
const MODAL_CLASS = /^(?:[\w-]+[-_])?(?:modal|dialog|popover|drawer|off-?canvas)$/i;

export function checkModalsDialogs(files: SourceFile[]): void {
  scanHtmlElements(files, ({ file, lineNumber, tag }) => {
    const location = `${file.path}:${lineNumber}`;
    const className = getAttribute(tag, "class") ?? "";
    const role = getAttribute(tag, "role") ?? "";
    const isDialogElement = /^<\s*dialog\b/i.test(tag);
    const hasDialogRole = /^dialog$/i.test(role);
    const hasAriaModal = /^true$/i.test(getAttribute(tag, "aria-modal") ?? "");
    const looksLikeModal = className.split(/\s+/).some((name) => MODAL_CLASS.test(name));

    if (looksLikeModal && !isDialogElement && !hasDialogRole) {
      emit("MODAL-01", location, 'modal container without <dialog>/role="dialog"');
    }

    if (isDialogElement || hasDialogRole || hasAriaModal) {
      if (!hasAttribute(tag, "aria-label") && !hasAttribute(tag, "aria-labelledby")) {
        emit("MODAL-02", location, "dialog without aria-label/aria-labelledby");
      }
    }
  });
}
