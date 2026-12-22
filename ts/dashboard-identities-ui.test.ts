// The dashboard's Identities tab (dashboard/identities.js): its pure helpers only (R12: no UI copy
// tests). The page itself is checked in Chromium against the mock server.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
const root = join(import.meta.dir, "..");
// A plain browser module without type declarations: loaded like ts/dashboard-leases.test.ts loads leases.js.
const { actionsFor, deleteAction, identityRows, passwordError }: any = await import(join(root, "dashboard", "identities.js"));

describe("identities.js helpers", () => {
  test("identityRows: admins, then coordinators, then workers; by ID within a role; the input is not changed", () => {
    const list = [
      { id: "worker2", role: "worker" }, { id: "master", role: "coordinator" }, { id: "zed", role: "admin" },
      { id: "B", role: "worker" }, { id: "owner", role: "admin" }, { id: "alpha", role: "coordinator" },
    ];
    const before = list.map(row => row.id);
    expect(identityRows(list).map((row: any) => row.id)).toEqual(["owner", "zed", "alpha", "master", "B", "worker2"]);
    expect(list.map(row => row.id)).toEqual(before);
    expect(identityRows(undefined)).toEqual([]);
  });

  test("actionsFor: the --coordinator actor is never rotated or revoked", () => {
    const actions = actionsFor({ id: "master", role: "coordinator", source: "file" }, { defaultCoordinator: "master", liveAdmins: 2 });
    expect(actions).not.toContain("rotate");
    expect(actions).not.toContain("revoke");
    expect(actions).toEqual(["password", "reset"]);
    // Another coordinator gets all four.
    expect(actionsFor({ id: "owner-web", role: "coordinator", source: "db", state: "live" }, { defaultCoordinator: "master", liveAdmins: 2 }))
      .toEqual(["rotate", "password", "reset", "revoke"]);
  });

  test("actionsFor: the last live admin cannot be revoked; with another live admin it can", () => {
    expect(actionsFor({ id: "owner", role: "admin" }, { liveAdmins: 1 })).not.toContain("revoke");
    expect(actionsFor({ id: "owner", role: "admin" }, { liveAdmins: 2 })).toContain("revoke");
    // An admin has no worker session pin to reset.
    expect(actionsFor({ id: "owner", role: "admin", state: "live" }, { defaultCoordinator: "master", liveAdmins: 2 }))
      .toEqual(["rotate", "password", "revoke"]);
  });

  test("actionsFor: workers never get a password; revoked rows get delete only, live rows never", () => {
    const worker = actionsFor({ id: "worker1", role: "worker", source: "file", state: "live" }, { defaultCoordinator: "master", liveAdmins: 1 });
    expect(worker).not.toContain("password");
    expect(worker).toEqual(["rotate", "reset", "revoke"]);
    for (const role of ["admin", "coordinator", "worker"]) {
      expect(actionsFor({ id: "gone", role, source: "db", state: "revoked" }, { defaultCoordinator: "master", liveAdmins: 3 })).toEqual(["delete"]);
      expect(actionsFor({ id: "here", role, source: "db", state: "live", deletable: true }, { defaultCoordinator: "master", liveAdmins: 3 }))
        .not.toContain("delete");
    }
    // A revoked file-token worker shows Delete… too (disabled by deleteAction, with the reason).
    expect(actionsFor({ id: "B", role: "worker", source: "file", state: "revoked" }, { defaultCoordinator: "master", liveAdmins: 1 })).toEqual(["delete"]);
    expect(actionsFor(null)).toEqual([]);
  });

  test("deleteAction: enabled only when the broker says deletable; otherwise disabled with its blocker as the hint", () => {
    expect(deleteAction({ id: "gone", state: "revoked", deletable: true, delete_blocker: null })).toEqual({ disabled: false, hint: "" });
    expect(deleteAction({ id: "gone", state: "revoked", deletable: false, delete_blocker: "has 3 tickets" }))
      .toEqual({ disabled: true, hint: "Cannot delete: has 3 tickets" });
    expect(deleteAction({ id: "B", state: "revoked", deletable: false, delete_blocker: "Remove its token file (or OAuth config) and restart the broker" }))
      .toEqual({ disabled: true, hint: "Cannot delete: remove its token file (or OAuth config) and restart the broker" });
    expect(deleteAction({ id: "w", state: "revoked", deletable: false, delete_blocker: "Revoke it first" }).hint).toBe("Cannot delete: revoke it first");
    // An older broker without the fields: never enabled.
    expect(deleteAction({ id: "gone", state: "revoked" })).toEqual({ disabled: true, hint: "Cannot delete: not allowed" });
    expect(deleteAction({ id: "gone", state: "revoked", deletable: "yes" }).disabled).toBe(true);
  });

  test("passwordError: 8 to 256 characters (code points, not trimmed), then the two must match", () => {
    expect(passwordError("short", "short")).toBe("Use 8 to 256 characters");
    expect(passwordError("x".repeat(7), "x".repeat(7))).toBe("Use 8 to 256 characters");
    expect(passwordError("x".repeat(257), "x".repeat(257))).toBe("Use 8 to 256 characters");
    expect(passwordError("", "")).toBe("Use 8 to 256 characters");
    expect(passwordError("x".repeat(8), "x".repeat(8))).toBeNull();
    expect(passwordError("x".repeat(256), "x".repeat(256))).toBeNull();
    // Code points: 8 emoji are 16 UTF-16 units but 8 characters; 129 emoji are 258 units but fit.
    expect(passwordError("🔑".repeat(8), "🔑".repeat(8))).toBeNull();
    expect(passwordError("🔑".repeat(7), "🔑".repeat(7))).toBe("Use 8 to 256 characters");
    expect(passwordError("🔑".repeat(256), "🔑".repeat(256))).toBeNull();
    // Spaces count; nothing is trimmed.
    expect(passwordError("  eight ", "  eight ")).toBeNull();
    expect(passwordError("  sev  ", "  sev  ")).toBe("Use 8 to 256 characters");
    expect(passwordError("correct horse battery", "correct horse batterY")).toBe("The two passwords differ");
    expect(passwordError("correct horse battery", "correct horse battery ")).toBe("The two passwords differ");
  });
});
