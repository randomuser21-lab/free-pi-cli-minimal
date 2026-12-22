// Test helper: materializes the exact pinned SDK packages from npm tarballs so patch tests
// always run against pristine files, even when the repository's node_modules is already patched.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

interface PristineSdkPackage {
  name: string;
  version: string;
  integrity: string;
}

const PKG_DIR = join(import.meta.dir, "..");
const TARBALL_CACHE_DIR = join(PKG_DIR, "node_modules", ".cache", "freepi-pristine-sdk");
const SDK_PACKAGE_NAMES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@gravity-ai/api",
];

const shrinkwrap = JSON.parse(readFileSync(join(PKG_DIR, "npm-shrinkwrap.json"), "utf8")) as {
  packages?: Record<string, { version?: string; integrity?: string }>;
};

function readPinnedSdkPackage(name: string): PristineSdkPackage {
  const entry = shrinkwrap.packages?.[`node_modules/${name}`];
  if (!entry?.version || !entry.integrity?.startsWith("sha512-")) {
    throw new Error(`npm-shrinkwrap.json lacks a pinned sha512 entry for ${name}`);
  }
  return { name, version: entry.version, integrity: entry.integrity };
}

export const PRISTINE_SDK_PACKAGES: readonly PristineSdkPackage[] = SDK_PACKAGE_NAMES.map(readPinnedSdkPackage);

const PI_CODING_FILES = [
  "dist/modes/interactive/theme/theme.js",
  "dist/modes/interactive/components/settings-selector.js",
  "dist/modes/interactive/interactive-mode.js",
  "dist/modes/interactive/components/session-selector.js",
  "dist/core/slash-commands.js",
  "dist/utils/image-resize.js",
  "dist/core/tools/edit.js",
  "dist/core/tools/edit-diff.js",
  "dist/core/extensions/runner.js",
  "dist/core/tools/output-accumulator.js",
  "dist/core/tools/bash.js",
  "dist/core/tools/read.js",
  "dist/core/tools/ls.js",
  "dist/core/session-manager.js",
  "dist/core/agent-session-runtime.js",
  "dist/core/tools/truncate.js",
  "dist/utils/child-process.js",
  "dist/config.js",
  "dist/utils/photon.js",
  "dist/core/model-runtime.js",
  "dist/extensions/mcp/config.js",
  "dist/extensions/mcp/cli.js",
  "dist/core/mcp-servers.js",
];

const PI_AI_FILES = [
  "dist/api/openai-completions.js",
  "dist/models.js",
  "dist/models.generated.js",
  "dist/image-models.js",
  "dist/utils/sanitize-unicode.js",
  "dist/api/transform-messages.js",
];

function readTarString(buffer: Buffer, start: number, length: number): string {
  return buffer.toString("utf8", start, start + length).replace(/\0.*$/s, "");
}

function extractPackageTarball(tarball: Uint8Array, destination: string): void {
  const tar = gunzipSync(tarball);
  let offset = 0;
  let nextPath: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = nextPath ?? (prefix ? `${prefix}/${name}` : name);
    const size = Number.parseInt(readTarString(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    offset += 512;
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (type === "x" || type === "L") {
      if (type === "L") {
        nextPath = data.toString("utf8").replace(/\0.*$/s, "");
      } else {
        const pax = data.toString("utf8");
        const match = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(pax);
        if (match) nextPath = match[1];
      }
      continue;
    }
    if (type === "g") continue;
    nextPath = undefined;
    if (type !== "0" && type !== "\0" && type !== " ") continue;
    if (!fullName.startsWith("package/")) continue;
    const relativePath = fullName.slice("package/".length);
    if (!relativePath || relativePath.endsWith("/")) continue;
    const outputPath = join(destination, ...relativePath.split("/"));
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, data);
  }
}

function verifyTarballIntegrity(bytes: Uint8Array, integrity: string, label: string): void {
  const [algorithm, expected] = integrity.split("-", 2);
  if (algorithm !== "sha512" || !expected) throw new Error(`unsupported integrity for ${label}: ${integrity}`);
  const actual = createHash("sha512").update(bytes).digest("base64");
  if (actual !== expected) throw new Error(`pristine tarball integrity mismatch for ${label}`);
}

async function loadPristineTarball(pkg: PristineSdkPackage): Promise<Uint8Array> {
  const baseName = pkg.name.split("/").pop()!;
  const fileName = `${baseName}-${pkg.version}.tgz`;
  const cachedPath = join(TARBALL_CACHE_DIR, fileName);
  const label = `${pkg.name}@${pkg.version}`;
  if (existsSync(cachedPath)) {
    const cached = new Uint8Array(readFileSync(cachedPath));
    try {
      verifyTarballIntegrity(cached, pkg.integrity, label);
      return cached;
    } catch {
      rmSync(cachedPath, { force: true });
    }
  }
  const url = `https://registry.npmjs.org/${pkg.name}/-/${fileName}`;
  let lastError: unknown;
  let bytes: Uint8Array | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`failed to download pristine ${label}: HTTP ${response.status} (${url})`);
      const downloaded = new Uint8Array(await response.arrayBuffer());
      verifyTarballIntegrity(downloaded, pkg.integrity, label);
      bytes = downloaded;
      break;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  if (!bytes) throw lastError;
  mkdirSync(TARBALL_CACHE_DIR, { recursive: true });
  const temporaryPath = `${cachedPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temporaryPath, bytes);
  try {
    renameSync(temporaryPath, cachedPath);
  } catch (error) {
    // Parallel test files may race to populate the cache; keep the winner's file.
    if (!existsSync(cachedPath)) throw error;
  } finally {
    rmSync(temporaryPath, { force: true });
  }
  return bytes;
}

/** Creates a temp project whose node_modules contains untouched pinned SDK packages. */
export async function createPristineSdkRoot(prefix = "freepi-pristine-sdk-"): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    for (const pkg of PRISTINE_SDK_PACKAGES) {
      const tarball = await loadPristineTarball(pkg);
      extractPackageTarball(tarball, join(root, "node_modules", ...pkg.name.split("/")));
    }
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** Copies the subset of SDK files patched by scripts/patch-sdk.ts from a pristine root. */
export function copySdkFixture(pristineRoot: string, targetRoot: string): void {
  const sourceModules = join(pristineRoot, "node_modules");
  const targetModules = join(targetRoot, "node_modules");
  for (const pkg of PRISTINE_SDK_PACKAGES) {
    const sourcePackage = join(sourceModules, ...pkg.name.split("/"));
    const targetPackage = join(targetModules, ...pkg.name.split("/"));
    mkdirSync(targetPackage, { recursive: true });
    cpSync(join(sourcePackage, "package.json"), join(targetPackage, "package.json"));
  }

  const piSource = join(sourceModules, "@earendil-works", "pi-coding-agent");
  const piTarget = join(targetModules, "@earendil-works", "pi-coding-agent");
  for (const rel of PI_CODING_FILES) {
    const destination = join(piTarget, rel);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(piSource, rel), destination);
  }

  const piAiSource = join(sourceModules, "@earendil-works", "pi-ai");
  const piAiTarget = join(targetModules, "@earendil-works", "pi-ai");
  for (const rel of PI_AI_FILES) {
    const destination = join(piAiTarget, rel);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(piAiSource, rel), destination);
  }
  cpSync(join(piAiSource, "dist", "providers"), join(piAiTarget, "dist", "providers"), { recursive: true });

  const gravitySource = join(sourceModules, "@gravity-ai", "api", "dist");
  const gravityTarget = join(targetModules, "@gravity-ai", "api", "dist");
  mkdirSync(gravityTarget, { recursive: true });
  for (const name of ["index.mjs", "index.js"]) {
    cpSync(join(gravitySource, name), join(gravityTarget, name));
  }
}
