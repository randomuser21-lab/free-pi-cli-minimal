// Generates npm-shrinkwrap.json from the reviewed root bun.lock.
// In the upstream monorepo this runs from packages/cli; in the standalone fork
// the package lives at the repository root and ships its dev dependency overlay.
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  compatFields,
  installedManifestIndex,
  npmPath,
  packageName,
  parseBunLock,
  runtimeClosure,
  specVersion,
  tarballUrl,
} from "../test/shrinkwrap-graph";

const PKG_DIR = join(import.meta.dir, "..");
const destination = join(PKG_DIR, "npm-shrinkwrap.json");

try {
  if (lstatSync(destination).isSymbolicLink()) {
    console.error(`refusing to write dangling symlink at ${destination}`);
    process.exit(1);
  }
} catch {
  // Destination does not exist yet.
}

const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
  name: string;
  version: string;
  license?: string;
  bin?: Record<string, string>;
  engines?: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const MONOREPO_ROOT = join(PKG_DIR, "..", "..");
const MONOREPO_LOCK = join(MONOREPO_ROOT, "bun.lock");
const IN_MONOREPO = existsSync(MONOREPO_LOCK) && existsSync(join(PKG_DIR, "..", "shared", "package.json"));
const REPO_ROOT = IN_MONOREPO ? MONOREPO_ROOT : PKG_DIR;
const BUN_LOCK = IN_MONOREPO ? MONOREPO_LOCK : join(PKG_DIR, "bun.lock");
const WORKSPACE_KEY = IN_MONOREPO ? relative(REPO_ROOT, PKG_DIR).split(sep).join("/") : "";

const lock = parseBunLock(readFileSync(BUN_LOCK, "utf8"));
const runtime = runtimeClosure(lock, pkg.dependencies, Bun.semver.satisfies, WORKSPACE_KEY);
// The standalone fork ships its dev overlay so `npm ci` can test and build.
const devRoots = IN_MONOREPO ? {} : (pkg.devDependencies ?? {});
const dev = Object.keys(devRoots).length
  ? runtimeClosure(lock, devRoots, Bun.semver.satisfies, WORKSPACE_KEY)
  : new Map();
const full = new Map(runtime);
for (const [key, entry] of dev) full.set(key, entry);

const optionalKeys = new Set<string>();
const resolvedOptional = (key: string) => {
  const entry = full.get(key)!;
  for (const name of Object.keys(entry.meta.optionalDependencies ?? {})) {
    for (const candidate of full.keys()) {
      if (packageName(candidate) === name) optionalKeys.add(candidate);
    }
  }
};
for (const key of full.keys()) resolvedOptional(key);

const manifests = installedManifestIndex(REPO_ROOT, WORKSPACE_KEY);
if (manifests.size === 0) {
  throw new Error("node_modules is not installed: cannot read package manifests for compat metadata");
}
const packages: Record<string, Record<string, unknown>> = {
  "": {
    name: pkg.name,
    version: pkg.version,
    ...(pkg.license ? { license: pkg.license } : {}),
    dependencies: pkg.dependencies,
    ...(pkg.bin ? { bin: pkg.bin } : {}),
    ...(!IN_MONOREPO && pkg.devDependencies ? { devDependencies: pkg.devDependencies } : {}),
    ...(pkg.engines ? { engines: pkg.engines } : {}),
  },
};

for (const key of [...full.keys()].sort((a, b) => npmPath(a).localeCompare(npmPath(b)))) {
  const entry = full.get(key)!;
  const path = npmPath(key);
  const version = specVersion(entry.spec);
  const meta = entry.meta;
  const out: Record<string, unknown> = {
    version,
    resolved: entry.resolution || tarballUrl(packageName(key), version),
    integrity: entry.integrity,
  };
  if (!runtime.has(key)) out.dev = true;
  if (optionalKeys.has(key)) out.optional = true;
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const value = meta[field];
    if (value && Object.keys(value).length) out[field] = value;
  }
  if (meta.peerDependencies && meta.optionalPeers?.length) {
    const optionalMeta: Record<string, { optional: true }> = {};
    for (const name of meta.optionalPeers) {
      if (meta.peerDependencies[name] !== undefined) optionalMeta[name] = { optional: true };
    }
    if (Object.keys(optionalMeta).length) out.peerDependenciesMeta = optionalMeta;
  }
  for (const field of ["libc"] as const) {
    if (meta[field] !== undefined) out[field] = meta[field];
  }
  const compat = compatFields(entry, manifests);
  for (const field of ["os", "cpu", "bin", "engines", "hasInstallScript"] as const) {
    if (compat[field] !== undefined) out[field] = compat[field];
  }
  packages[path] = out;
}

const shrinkwrap = {
  name: pkg.name,
  version: pkg.version,
  lockfileVersion: 3,
  packages,
};
const temporary = `${destination}.${process.pid}.tmp`;
writeFileSync(temporary, `${JSON.stringify(shrinkwrap, null, 2)}\n`);
renameSync(temporary, destination);
