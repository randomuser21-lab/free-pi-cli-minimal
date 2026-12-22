// Bundled copy of pi's `mcp` CLI command. Compiled binaries cannot resolve the
// package path via `import.meta.resolve` without Bun --aot; importing the file
// here makes Bun bundle it into a lazy chunk that works in every build mode.
// The on-disk `piMcpCliPath()` fallback remains in mcp-command.ts for older or
// custom installs.
export { runMcpCommand } from "@freepi/pi-mcp-cli";
// Same module instance as the bundled CLI uses, so brandMcpSignIn patches its class in the compiled binary too.
export { McpServerConnection } from "@freepi/pi-mcp-runtime";
