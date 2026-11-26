import { describe, expect, it } from "vitest";
import { buildTree, credentialsUsedBy, deleteFolder, effectiveColor, folderColor, gatewayCandidates, moveItem } from "./tree";
import { newConnection, type Document } from "./types";

function sample(): Document {
  const prod = { id: "f-prod", name: "Prod", parentId: null, sort: 0 };
  const db = { id: "f-db", name: "Databases", parentId: "f-prod", sort: 0 };
  const bastion = { ...newConnection("ssh", "f-prod"), id: "c-bastion", name: "bastion", host: "bastion.example" };
  const pg = {
    ...newConnection("ssh", "f-db"),
    id: "c-pg",
    name: "postgres-1",
    host: "10.0.0.5",
    gatewayId: "c-bastion",
    credentialId: "cred-pg",
  };
  bastion.credentialId = "cred-bastion";
  const win = { ...newConnection("rdp", null), id: "c-win", name: "Windows box", host: "win.local" };
  return { version: 1, folders: [db, prod], connections: [pg, bastion, win], credentials: [] };
}

describe("tree", () => {
  it("nests folders first, then connections, sorted by name", () => {
    const t = buildTree(sample());
    expect(t.map((n) => (n.type === "folder" ? n.folder.name : n.connection.name))).toEqual(["Prod", "Windows box"]);
    const prod = t[0];
    if (prod.type !== "folder") throw new Error();
    expect(prod.children.map((n) => (n.type === "folder" ? n.folder.name : n.connection.name))).toEqual([
      "Databases",
      "bastion",
    ]);
  });

  it("filters by host and keeps the path to matches", () => {
    const t = buildTree(sample(), "10.0.0");
    expect(t).toHaveLength(1);
    const prod = t[0];
    if (prod.type !== "folder") throw new Error();
    expect(prod.children).toHaveLength(1);
  });

  it("deletes a folder with its contents and clears dangling gateways", () => {
    const doc = sample();
    doc.connections.find((c) => c.id === "c-win")!.gatewayId = "c-pg";
    const after = deleteFolder(doc, "f-prod");
    expect(after.folders).toHaveLength(0);
    expect(after.connections.map((c) => c.id)).toEqual(["c-win"]);
    expect(after.connections[0].gatewayId).toBeNull();
  });

  it("will not move a folder into its own subfolder", () => {
    const doc = sample();
    expect(moveItem(doc, "f-prod", "f-db")).toBe(doc);
    expect(moveItem(doc, "f-db", null).folders.find((f) => f.id === "f-db")!.parentId).toBeNull();
  });

  it("inherits colour tags from folders unless set on the item", () => {
    const doc = sample();
    doc.folders.find((f) => f.id === "f-prod")!.color = "#e5484d";
    const pg = doc.connections.find((c) => c.id === "c-pg")!;
    expect(effectiveColor(doc, pg)).toBe("#e5484d");
    expect(folderColor(doc, "f-db")).toBe("#e5484d");
    pg.color = "#30a46c";
    expect(effectiveColor(doc, pg)).toBe("#30a46c");
    expect(effectiveColor(doc, doc.connections.find((c) => c.id === "c-win")!)).toBeNull();
  });

  it("excludes gateway loops and collects credentials along the chain", () => {
    const doc = sample();
    expect(gatewayCandidates(doc, "c-bastion").map((c) => c.id)).toEqual([]);
    expect(gatewayCandidates(doc, "c-win").map((c) => c.id)).toEqual(["c-bastion", "c-pg"]);
    expect(credentialsUsedBy(doc, "c-pg")).toEqual(["cred-pg", "cred-bastion"]);
  });
});
