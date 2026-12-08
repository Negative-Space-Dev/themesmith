#!/usr/bin/env bun
/**
 * Cross-platform review scripts (macOS, Linux, Windows).
 *
 * Usage:
 *   bun cli.ts detect <file> [<file> ...]
 *   bun cli.ts check <category> <file> [<file> ...]
 *
 * Categories: images | video | liquid-performance | modals-dialogs | tailwind | all
 */

import { detectCategories } from "./lib/detect-categories";
import { checkImages } from "./checks/images";
import { checkVideo } from "./checks/video";
import { checkLiquidPerformance } from "./checks/liquid-performance";
import { checkModalsDialogs } from "./checks/modals-dialogs";
import { checkTailwind } from "./checks/tailwind";
import { getFindingCount, readSourceFiles, type SourceFile } from "./lib/io";

const CHECKS: Record<string, (files: SourceFile[]) => void> = {
  images: checkImages,
  video: checkVideo,
  "liquid-performance": checkLiquidPerformance,
  "modals-dialogs": checkModalsDialogs,
  tailwind: checkTailwind,
};

const REVIEWABLE_SOURCE_PATTERN = /\.(?:liquid|html?|jsx?|mjs|cjs|tsx?|css|scss|pcss)$/i;
const MINIFIED_BUNDLE_PATTERN = /\.min\.(?:m?js|css)$/i;

// The theme source files among the inputs. Nothing to review (a diff of only JSON settings) is not an error.
function readReviewableFiles(filePaths: string[]): SourceFile[] {
  const reviewable = filePaths.filter(
    (filePath) => REVIEWABLE_SOURCE_PATTERN.test(filePath) && !MINIFIED_BUNDLE_PATTERN.test(filePath),
  );

  if (reviewable.length === 0) {
    console.error("no reviewable theme source files; nothing to check");
    process.exit(0);
  }

  return readSourceFiles(reviewable);
}

function usage(): never {
  console.error(`usage:
  bun cli.ts detect <file> [<file> ...]
  bun cli.ts check <category> <file> [<file> ...]

categories: ${Object.keys(CHECKS).join(" | ")} | all`);
  process.exit(2);
}

const [, , command, ...args] = process.argv;

if (command === "detect") {
  if (args.length === 0) {
    usage();
  }

  for (const category of detectCategories(readReviewableFiles(args))) {
    console.log(category);
  }
  process.exit(0);
}

if (command === "check") {
  const [category, ...filePaths] = args;

  if (!category || filePaths.length === 0) {
    usage();
  }

  if (category !== "all" && !Object.hasOwn(CHECKS, category)) {
    console.error(`unknown category: ${category}`);
    usage();
  }

  const files = readReviewableFiles(filePaths);
  const categories = category === "all" ? detectCategories(files) : [category];
  for (const name of categories) {
    CHECKS[name](files);
  }
  process.exit(getFindingCount() > 0 ? 1 : 0);
}

usage();
