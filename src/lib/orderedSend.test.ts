import { describe, expect, it } from "vitest";
import { orderedSender } from "./orderedSend";

/** A send whose calls finish only when the test says so. */
function controlledSend() {
  const calls: { key: string; items: string[]; finish: (ok?: boolean) => void }[] = [];
  const send = (key: string, items: string[]) =>
    new Promise<void>((resolve, reject) => {
      calls.push({ key, items, finish: (ok = true) => (ok ? resolve() : reject(new Error("closed"))) });
    });
  return { calls, send };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("orderedSender", () => {
  it("sends right away when nothing is on its way", () => {
    const { calls, send } = controlledSend();
    orderedSender(send)("a", "x");
    expect(calls.map((c) => c.items)).toEqual([["x"]]);
  });

  it("holds what comes while a send is on its way and sends it next, together and in order", async () => {
    const { calls, send } = controlledSend();
    const push = orderedSender(send);
    push("a", "echo ");
    push("a", "$((3");
    push("a", "+4))");
    expect(calls).toHaveLength(1);
    calls[0].finish();
    await settle();
    expect(calls.map((c) => c.items)).toEqual([["echo "], ["$((3", "+4))"]]);
    calls[1].finish();
    await settle();
    expect(calls).toHaveLength(2);
  });

  it("doesn't make one session wait for another", () => {
    const { calls, send } = controlledSend();
    const push = orderedSender(send);
    push("a", "1");
    push("b", "2");
    expect(calls.map((c) => [c.key, c.items])).toEqual([["a", ["1"]], ["b", ["2"]]]);
  });

  it("carries on after a failed send", async () => {
    const { calls, send } = controlledSend();
    const push = orderedSender(send);
    push("a", "1");
    push("a", "2");
    calls[0].finish(false);
    await settle();
    expect(calls[1]?.items).toEqual(["2"]);
  });

  it("sends right away again once everything has gone", async () => {
    const { calls, send } = controlledSend();
    const push = orderedSender(send);
    push("a", "1");
    calls[0].finish();
    await settle();
    push("a", "2");
    expect(calls.map((c) => c.items)).toEqual([["1"], ["2"]]);
  });
});
