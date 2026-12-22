import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readOneKeypress } from "../src/keypress";

test("readOneKeypress does not crash when stdin.setRawMode throws (Git Bash / mintty / ConPTY)", async () => {
  const fakeStdin = Object.assign(new EventEmitter(), {
    isRaw: false,
    setRawMode() {
      throw new Error("EIO: setRawMode unsupported");
    },
    resume() {},
    pause() {},
  }) as unknown as NodeJS.ReadStream;
  const writes: string[] = [];
  const fakeStdout = {
    write: (s: string) => {
      writes.push(s);
      return true;
    },
  } as unknown as NodeJS.WriteStream;

  const p = readOneKeypress("Continue? ", fakeStdin, fakeStdout);
  fakeStdin.emit("data", Buffer.from("y\n"));
  expect(await p).toBe("y\n");
  expect(writes).toEqual(["Continue? "]);
});
