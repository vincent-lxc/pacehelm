import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cachedVersion: string | null = null;

/** Reads the @pacehelm/core package version dynamically from package.json. */
export function readComparePackageVersion(): string {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      cachedVersion = parsed.version.trim();
      return cachedVersion;
    }
  } catch {
    // Fall back to the release baseline version when package.json cannot be read.
  }
  return "0.5.1";
}
