import { describe, it, expect, afterEach } from "vitest";
import { EventEmitter } from "events";
import { stopOnClosedPipe } from "./io";

const failure = (code: string) => Object.assign(new Error(`write ${code}`), { code });

describe("stopOnClosedPipe", () => {
  const exitCode = process.exitCode;
  afterEach(() => { process.exitCode = exitCode; });

  function streams() {
    const stdout = new EventEmitter(), stderr = new EventEmitter();
    const exits: (number | string)[] = [];
    stopOnClosedPipe(stdout, stderr, (code) => exits.push(code));
    return { stdout, stderr, exits };
  }

  it("ends the command when stdout is closed, with the status of a broken pipe", () => {
    const { stdout, exits } = streams();
    process.exitCode = undefined;
    stdout.emit("error", failure("EPIPE"));
    expect(exits).toEqual([141]);
  });

  it("keeps the exit code of a command that had already failed", () => {
    const { stdout, exits } = streams();
    process.exitCode = 1;
    stdout.emit("error", failure("EPIPE"));
    expect(exits).toEqual([1]);
  });

  it("carries on when only stderr is closed", () => {
    const { stderr, exits } = streams();
    stderr.emit("error", failure("EPIPE"));
    expect(exits).toEqual([]);
  });

  it("does not hide other write errors", () => {
    const { stdout, stderr } = streams();
    expect(() => stdout.emit("error", failure("ENOSPC"))).toThrow(/ENOSPC/);
    expect(() => stderr.emit("error", failure("EIO"))).toThrow(/EIO/);
  });
});
