// Help and version text, kept free of heavy imports so the bin shim (index.ts) can print them
// without loading the main chunk.
import { CLI_VERSION } from "./version";

export const HELP_TEXT = `
Freepi — free AI coding in your terminal; ads pay for the inference.

Usage:
  free-pi-cli                 start the coding agent (first run: a short guest trial, then sign in on freepi.ai)
  free-pi-cli --session <id>  resume a previous session
  free-pi-cli -c, --continue  resume the last session in this folder
  free-pi-cli --new           start a new session
  free-pi-cli --model <id>    start on this model and keep it as your default (an id from /model, e.g. savant-1.4)
  free-pi-cli --device-login  sign in with a GitHub device code instead of the browser page
  free-pi-cli logout          sign out everywhere: revokes the sign-in server-side,
                              then removes the stored token; the next run signs in again
  free-pi-cli mcp <command>   add, remove, list, or sign in to your own MCP servers
                              (free-pi-cli mcp --help for details)
  free-pi-cli --version       print the CLI version
  free-pi-cli --help          show this help

Environment:
  FREEPI_BASE_URL        override the backend base URL (default https://api.freepi.ai)
  FREEPI_DEVICE_LOGIN=1  same as --device-login
  FREEPI_NO_GRAVITY_PIXEL=1  do not run Gravity's ad-measurement pixel
  RTK_DISABLED=1, FREEPI_RTK=0  disable bash command output rewriting
  FREEPI_SOURCE_TOOLS=0     skip local Rust helper compilation in the installer
  FREEPI_FFF=0              disable the fff grep/find backend
  FREEPI_NO_INTRO=1         skip the first-run intro
  FREEPI_KEEP_ENV_PROVIDERS=1  show your own environment providers in /model
`.trim();

export function versionLine(): string {
  return `free-pi-cli ${CLI_VERSION}`;
}
