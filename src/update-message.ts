// Actionable recovery text for a broken install.

/** Reinstall command for the standalone binary (see README.md). */
export const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash";

/** Actionable recovery text when an externalized SDK or openai module is missing/corrupted. */
export function brokenInstallMessage(detail: string): string {
  return [
    `Freepi's installation looks incomplete (${detail}).`,
    `This usually happens when the install or build was interrupted.`,
    `From a trusted folder (for example: cd ~), reinstall free-pi-cli:`,
    `  ${INSTALL_COMMAND}`,
  ].join("\n");
}
