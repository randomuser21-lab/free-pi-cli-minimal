// Cross-platform build: dist/index.js with the shebang banner plus split chunks, executable on
// posix. The pi SDK is bundled into dist and its disk assets/workers are copied to dist/sdk-runtime.
import { join } from "node:path";
import { buildNodeDist } from "./build-runtime";
import { patchSdk } from "./patch-sdk";

const root = join(import.meta.dir, "..");
patchSdk(root);
await buildNodeDist(root, join(root, "dist"));
