// One-keypress TTY read shared by startup prompts (import confirmation, starter menu).
export async function readOneKeypress(
  prompt: string,
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
): Promise<string> {
  stdout.write(prompt);
  const wasRaw = stdin.isRaw;
  if (typeof stdin.setRawMode === "function") {
    try {
      stdin.setRawMode(true);
    } catch {
      // Git Bash / mintty / unusual ConPTY states can reject setRawMode; line-buffered input still works.
    }
  }
  stdin.resume();
  return await new Promise((resolve) => {
    const onData = (chunk: Buffer | string) => {
      stdin.off("data", onData);
      if (typeof stdin.setRawMode === "function") {
        try {
          stdin.setRawMode(wasRaw ?? false);
        } catch {
          // Best-effort restore.
        }
      }
      stdin.pause();
      resolve(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    };
    stdin.once("data", onData);
  });
}
