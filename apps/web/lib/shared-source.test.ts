import type { ResourceGrant } from "@arp/shared-types";
import { describe, expect, it } from "vitest";
import { formatDateTime } from "./format";
import { sharedByText, sharedFromText, withSource } from "./shared-source";

const grant = (over: Partial<ResourceGrant>): ResourceGrant => ({
  id: "g1", owner_workbench_id: "w-owner", resource_type: "folder", resource_id: "folder-1", grantee_type: "workbench", grantee_id: "w-me",
  permission: "read", created_at: "2026-12-03T09:30:00.000Z", revoked_at: null, source: { workbench_name: "CoWoS-AP3", granted_by_name: "Other Team Member" }, ...over,
});

describe("withSource", () => {
  it("keeps every covering grant in order: a file shared directly inside a shared folder shows both", () => {
    const grants = [grant({}), grant({ id: "g2", resource_type: "file", resource_id: "file-1", grantee_type: "user" })];
    expect(withSource(grants).map((g) => g.id)).toEqual(["g1", "g2"]);
  });

  it("never shows a revoked grant or one without a source (it no longer reaches the caller)", () => {
    const grants = [grant({ revoked_at: "2026-12-04T00:00:00.000Z" }), grant({ id: "g2", source: null }), grant({ id: "g3", source: undefined })];
    expect(withSource(grants)).toEqual([]);
  });
});

describe("source text", () => {
  it("names the workbench, the granter and the grant date", () => {
    const [g] = withSource([grant({})]);
    expect(sharedFromText(g!)).toBe("Shared from CoWoS-AP3");
    expect(sharedByText(g!)).toBe(`by Other Team Member, ${formatDateTime("2026-12-03T09:30:00.000Z")}`);
  });
});
