import { describe, expect, it, vi } from "vitest";
import * as programs from "../core/program";
import { AcpUsage } from "./acp-usage";
import { AgentHub } from "./hub";

const call = (usage: unknown) => ({ sessionUpdate: "token_usage", usage });
const sample = { inputTokens: 21, outputTokens: 5, totalTokens: 26, cachedReadTokens: 20, thoughtTokens: 3 };
const totals = (totalTokens: number) => ({
  sessionUpdate: "usage_update",
  used: 80,
  size: 2000,
  cumulativeUsage: { totalTokens },
});

describe("ACP v1 per-call usage", () => {
  it("keeps context occupancy, session totals and nested details out of call sums", () => {
    const meter = new AcpUsage();
    meter.observe({ sessionUpdate: "usage_update" });
    expect(meter.finish()).toEqual({});
    meter.observe(totals(26));
    expect(meter.finish()).toEqual({ tokenFloor: 26 });
    meter.observe(call(sample));
    meter.observe(call(sample));
    meter.observe(totals(52));
    expect(meter.finish()).toEqual({ usage: { inputTokens: 42, outputTokens: 10 } });
    meter.observe(totals(102));
    expect(meter.finish()).toEqual({ tokenFloor: 102 });
  });
  it("does not authorize a price if any call lacks a split, exceeds totals, or has unmeasured children", () => {
    for (const bad of [
      null,
      { totalTokens: 80 },
      { inputTokens: 3, outputTokens: 4 },
      { ...sample, totalTokens: 7 },
      { ...sample, cachedWriteTokens: 8 },
      { ...sample, thoughtTokens: 6 },
      { ...sample, inputTokens: "21" },
    ]) {
      const meter = new AcpUsage();
      meter.observe(call(sample));
      meter.observe(call(bad));
      meter.observe(call(sample));
      expect(meter.finish().usage).toBeUndefined();
      expect(meter.finish().tokenFloor).toBeGreaterThanOrEqual(52);
    }
    const parent = new AcpUsage();
    parent.observe(call(sample));
    parent.observe({ sessionUpdate: "subagent_update" });
    expect(parent.finish()).toEqual({ tokenFloor: 26 });
  });
  it("cannot roll the count over into a known price", () => {
    const meter = new AcpUsage();
    meter.observe(
      call({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0, totalTokens: Number.MAX_SAFE_INTEGER }),
    );
    meter.observe(call(sample));
    expect(meter.finish()).toEqual({ tokenFloor: Number.MAX_SAFE_INTEGER });
  });
  it("negotiates usage with a real stdio process, filters unrelated sessions and meters reviews", async () => {
    const program = `
    const send=o=>console.log(JSON.stringify(o));
    const update=(update,sessionId="ours")=>send({method:"session/update",params:{sessionId,update}});
    const usage=${JSON.stringify(call(sample))};
    require("readline").createInterface({input:process.stdin}).on("line",raw=>{
      const m=JSON.parse(raw);
      if(m.method==="initialize"){
        if(!m.params.clientCapabilities.session.tokenUsage)process.exit(1);
        send({id:m.id,result:{protocolVersion:1}});
      }
      if(m.method==="session/new")send({id:m.id,result:{sessionId:"ours"}});
      if(m.method==="session/prompt"){
        update(usage,"different");
        update(usage);
        update({sessionUpdate:"usage_update",used:31415});
        update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Review complete"}});
        update(m.params.prompt[0].text.includes("incomplete")?{sessionUpdate:"token_usage",usage:{totalTokens:6000}}:usage);
        send({id:m.id,result:{stopReason:"end_turn",usage:{inputTokens:100,outputTokens:100,totalTokens:200}}});
      }
    });`;
    const bridge = vi
      .spyOn(programs, "launch")
      .mockReturnValue({ file: process.execPath, args: ["-e", program], options: {} });
    try {
      const hub = new AgentHub({ acp: process.execPath, rates: "acp=1=3" }, "local");
      const meter = { before: vi.fn(), record: vi.fn() };
      expect(await hub.consult("acp", "complete", undefined, meter)).toBe("Review complete");
      expect(meter.before).toHaveBeenCalledWith("acp");
      expect(meter.record).toHaveBeenCalledWith(52, false, 0.000072);
      await hub.consult("acp", "incomplete", undefined, meter);
      expect(meter.record).toHaveBeenLastCalledWith(6026, true, undefined);
      expect(hub.list().engines.find((e) => e.id === "acp")).toMatchObject({
        tokens: 52,
        estimated: 6026,
        cost: 0.000072,
      });
    } finally {
      bridge.mockRestore();
    }
  });
});
