import { describe, expect, it } from "vitest";
import { workerCommand } from "./worker-client";
import { studioDestination, studioPath, responseHeaders, serviceArgs, workerOp } from "./worker-protocol";

describe("Trace worker transport", () => {
  it("keeps transport arguments separate from workspace, model and checks", () => {
    if (process.platform !== "win32") {
      const ssh = workerCommand({ ssh: "dev@build" });
      expect(ssh.args.slice(-4)).toEqual(["dev@build", "oce", "worker", "stdio"]);
      expect(ssh.args).toEqual(
        expect.arrayContaining([
          "BatchMode=yes",
          "StrictHostKeyChecking=yes",
          "ForwardAgent=no",
          "ClearAllForwardings=yes",
        ]),
      );
      expect(workerCommand({ container: "trace-node" }).args).toEqual([
        "--host",
        "unix:///var/run/docker.sock",
        "exec",
        "-i",
        "trace-node",
        "oce",
        "worker",
        "stdio",
      ]);
    }
    for (const t of [
      { ssh: "dev", container: "node" },
      { ssh: "-help" },
      { ssh: "dev /tmp" },
      { ssh: "a@b@c" },
      { ssh: "foo\tbar" },
      { container: "x/node" },
      { container: "--privileged" },
    ])
      expect(() => workerCommand(t)).toThrow();
  });
  it("enforces local zero-cost launches, trusted commands and explicit recovery", () => {
    const cmd = {
      protocol: 1,
      op: "start",
      workspace: "/srv/my project",
      model: "gemma3:1b",
      workers: 1,
      checks: ["node test.js"],
      autoEdit: false,
      sandbox: true,
      resume: true,
    } as const;
    const parsed = workerOp.parse(cmd);
    if (parsed.op !== "start") throw Error();
    const args = serviceArgs(parsed, parsed.workspace);
    expect(args).toEqual(
      expect.arrayContaining([
        "--zero-cost",
        "--no-mcp",
        "--workspace=/srv/my project",
        "--sandbox-shell",
        "--check=node test.js",
        "--resume-scheduled",
      ]),
    );
    expect(args).not.toContain("--auto-edit");
    expect(args.join(" ")).not.toMatch(/phone|review/);
    const phone = { port: 4123, origin: "https://phone.example.test/" };
    const review = { port: 4125 };
    const listeners = serviceArgs({ ...parsed, phone, review }, parsed.workspace);
    expect(listeners).toEqual(
      expect.arrayContaining([
        "--phone-port=4123",
        "--phone-origin=https://phone.example.test",
        "--review-port=4125",
      ]),
    );
    expect(() => serviceArgs({ ...parsed, phone, review: { port: 4123 } }, parsed.workspace)).toThrow(
      /separate/,
    );
    expect(() =>
      serviceArgs(
        { ...parsed, phone, review: { ...review, origin: "https://phone.example.test" } },
        parsed.workspace,
      ),
    ).toThrow(/separate/);
    expect(() => serviceArgs({ ...parsed, checks: [] }, parsed.workspace)).toThrow();
    for (const change of [
      { provider: "hosted" },
      { model: "a:cloud" },
      { phone: { port: 80 } },
      { review: { port: 3021, origin: "http://other.test" } },
      { phone: { port: 1300, origin: "https://example.test/path" } },
      { phone: { port: 3001, host: "0.0.0.0" } },
      { workers: 0 },
      { workers: 5 },
      { workspace: "\\x\n" },
      { checks: ["bad\nvalue"] },
      { op: "status" },
      { protocol: 2 },
    ]) {
      expect(workerOp.safeParse({ ...cmd, ...change }).success).toBe(false);
    }
  });
  it("routes only to an attached loopback service and drops local capabilities", () => {
    const marker = "x".repeat(32),
      fragment = "/#token=" + marker;
    expect(studioDestination("http://127.0.0.1:3456" + fragment).port).toBe(3456);
    for (const root of [
      "http://0.0.0.0:334",
      "https://127.0.0.1:2000",
      "http://127.0.0.1:65536",
      "http://127.0.0.1:23/api",
      "http://127.0.0.1:1000@localhost",
    ])
      expect(() => studioDestination(root + fragment)).toThrow();
    expect(studioPath("/api/events?toke%6E=value&since=42&token=foo")).toBe("/api/events?since=42");
    for (const p of [
      "/../outside",
      "//localhost:234",
      "http://other",
      "/api/%2e%2e",
      "/api/\n",
      "/foo#bar",
    ]) {
      expect(() => studioPath(p)).toThrow();
    }
    const headers = responseHeaders({
      "content-type": "application/json",
      "set-cookie": "untrusted",
      location: "file:///tmp",
      authorization: "absent",
    });
    expect(headers).toMatchObject({ "content-type": "application/json", "referrer-policy": "no-referrer" });
    expect(JSON.stringify(headers)).not.toMatch(/cookie|location|authorization/);
  });
});
