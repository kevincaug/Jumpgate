import { describe, expect, it } from "vitest";
import { adhocConnection, describeTarget, parseQuickConnect } from "./quickConnect";

describe("quick connect", () => {
  it("reads user, host and port", () => {
    expect(parseQuickConnect("root@10.0.0.5:2222")).toEqual({ protocol: "ssh", host: "10.0.0.5", port: 2222, username: "root" });
    expect(parseQuickConnect("web.example.com")).toEqual({ protocol: "ssh", host: "web.example.com", port: null, username: null });
    expect(parseQuickConnect("ssh://admin@box")).toEqual({ protocol: "ssh", host: "box", port: null, username: "admin" });
    expect(parseQuickConnect("rdp win01")).toEqual({ protocol: "rdp", host: "win01", port: null, username: null });
    expect(parseQuickConnect("10.0.0.9:3389")?.protocol).toBe("rdp");
    expect(parseQuickConnect("me@[fe80::1]:22")).toEqual({ protocol: "ssh", host: "fe80::1", port: 22, username: "me" });
    expect(parseQuickConnect("CORP\\alice@dc01.corp")).toMatchObject({ username: "CORP\\alice", host: "dc01.corp" });
  });

  it("does not treat search words as addresses", () => {
    for (const s of ["prod", "web servers", "", "a b@c", "host:99999", "@", "x:y"]) {
      expect(parseQuickConnect(s)).toBeNull();
    }
  });

  it("builds an unsaved connection", () => {
    const t = parseQuickConnect("root@[::1]:2200")!;
    expect(describeTarget(t)).toBe("root@[::1]:2200");
    const c = adhocConnection(t);
    expect(c.adhoc).toBe(true);
    expect(c.id).toMatch(/^[0-9a-f-]{36}$/); // the backend needs a real UUID
    expect(c).toMatchObject({ host: "::1", port: 2200, username: "root", protocol: "ssh", name: "root@[::1]:2200" });
  });
});
