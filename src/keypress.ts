// One-keypress TTY read shared by startup prompts (starter menu, guest sign-in).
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
      // Some terminals can reject setRawMode; line-buffered input still works.
    }
  }
  stdin.resume();
  return await new Promise((resolve) => {
    let buffer = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onEnd);
      stdin.off("error", onEnd);
      if (typeof stdin.setRawMode === "function") {
        try {
          stdin.setRawMode(wasRaw ?? false);
        } catch {
          // Best-effort restore.
        }
      }
      stdin.pause();
    };
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const ready = () => {
      // A lone ESC may be the first byte of an arrow/Alt sequence split across reads.
      if (buffer === "\x1b") {
        if (!timer) timer = setTimeout(() => finish(buffer), 40);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = undefined;
      // Normalize CRLF so Enter arrives as a single "\r" and never becomes an empty prompt.
      finish(buffer.replace(/\r\n/g, "\r"));
    };
    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      ready();
    };
    const onEnd = () => {
      finish(buffer ? buffer.replace(/\r\n/g, "\r") : "");
    };
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("close", onEnd);
    stdin.once("error", onEnd);
  });
}
