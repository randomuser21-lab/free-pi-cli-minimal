// Runs the test suite with an isolated TMPDIR and removes every temp dir the
// tests created afterwards (many tests use mkdtempSync without cleaning up).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runTmp = mkdtempSync(join(tmpdir(), "freepi-test-run-"));
const result = spawnSync(process.execPath, ["test", "--parallel", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, TMPDIR: runTmp },
});
try {
  rmSync(runTmp, { recursive: true, force: true });
} catch {
  // Best effort cleanup.
}
process.exit(result.status ?? 1);
