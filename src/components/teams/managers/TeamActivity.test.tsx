// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ audit: vi.fn() }));
const db = vi.hoisted(() => ({ listRows: vi.fn() }));
vi.mock("@/lib/api/teams", () => ({ teamsApi: api }));
vi.mock("@/lib/db/db", () => db);
const vaults = vi.hoisted(() => ({
  sharedVaults: [{ id: "v1", name: "Ops" }],
}));
vi.mock("@/stores/teams/sharedVaultStore", () => ({
  useSharedVaultStore: <T,>(select: (s: typeof vaults) => T) => select(vaults),
}));

import type { TeamAuditEvent } from "@/lib/api/teams";
import TeamActivity, { eventSentence } from "./TeamActivity";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const at = new Date(Date.now() - 60_000).toISOString();
const alice = { id: "u1", name: "Alice", email: "a@x", avatar_url: "" };
const ev = (over: Partial<TeamAuditEvent>): TeamAuditEvent => ({
  id: 1,
  action: "item_updated",
  detail: "",
  vault_id: "v1",
  item_table: "hosts",
  item_id: "h1",
  count: 1,
  created_at: at,
  last_at: at,
  actor: alice,
  subject: null,
  ...over,
});
const noNames = { vaults: {}, items: {} };

const roots: Root[] = [];
beforeEach(() => {
  api.audit.mockReset();
  db.listRows.mockReset();
  db.listRows.mockResolvedValue([]);
});
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = "";
});

async function setup() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<TeamActivity teamId="t1" />));
}
const text = () => document.body.textContent ?? "";

describe("eventSentence", () => {
  it("names people, roles and vaults", () => {
    const carol = { id: "u3", name: "Carol", email: "c@x", avatar_url: "" };
    const names = { vaults: { v1: "Ops" }, items: {} };
    const cases: Array<[Partial<TeamAuditEvent>, string]> = [
      [
        { action: "invite_sent", subject: carol, detail: "admin" },
        "invited Carol as admin",
      ],
      [
        { action: "invite_revoked", subject: carol },
        "cancelled Carol's invite",
      ],
      [{ action: "invite_accepted" }, "joined the team"],
      [{ action: "invite_declined" }, "declined the invite"],
      [
        { action: "member_role_changed", subject: carol, detail: "member" },
        "made Carol member",
      ],
      [{ action: "member_removed", subject: carol }, "removed Carol"],
      [{ action: "member_left" }, "left the team"],
      [{ action: "vault_created" }, "created vault Ops"],
      [{ action: "vault_renamed" }, "renamed vault Ops"],
      [{ action: "vault_deleted" }, "deleted vault Ops"],
      [{ action: "vault_key_rotated" }, "rotated the key of Ops"],
      [{ action: "team_created" }, "created the team"],
      [{ action: "team_created", detail: "Ops" }, "created the team Ops"],
      [
        { action: "team_renamed", detail: "Platform" },
        "renamed the team to Platform",
      ],
      [
        { action: "policy_changed", detail: "require_two_factor=on" },
        "turned on required two-factor sign-in",
      ],
      [
        { action: "policy_changed", detail: "require_two_factor=off" },
        "turned off required two-factor sign-in",
      ],
      [
        { action: "policy_changed", detail: "allowed_ips=2" },
        "limited vault access to 2 IP addresses or ranges",
      ],
      [
        { action: "policy_changed", detail: "allowed_ips=1" },
        "limited vault access to 1 IP address or range",
      ],
      [
        { action: "policy_changed", detail: "allowed_ips=off" },
        "removed the IP address limit",
      ],
      [
        { action: "policy_changed", detail: "keys_only=on" },
        "required key sign-in on team hosts",
      ],
      [
        { action: "policy_changed", detail: "keys_only=off" },
        "allowed password sign-in on team hosts",
      ],
      [
        { action: "policy_changed", detail: "require_jump_host=on" },
        "required a jump host for team hosts",
      ],
      [
        { action: "policy_changed", detail: "require_jump_host=off" },
        "stopped requiring a jump host for team hosts",
      ],
      [
        { action: "policy_changed", detail: "block_export=on" },
        "blocked exporting team hosts",
      ],
      [
        { action: "policy_changed", detail: "block_export=off" },
        "allowed exporting team hosts",
      ],
      [
        { action: "policy_changed", detail: "forwards=0" },
        "turned off port forwards over team hosts",
      ],
      [
        { action: "policy_changed", detail: "forwards=1" },
        "limited port forwards to 1 destination",
      ],
      [
        { action: "policy_changed", detail: "forwards=3" },
        "limited port forwards to 3 destinations",
      ],
      [
        { action: "policy_changed", detail: "forwards=off" },
        "removed the port forward limit",
      ],
      [
        { action: "item_created", item_table: "port_forwards" },
        "created a port forward in Ops",
      ],
      [
        {
          action: "member_removed",
          subject: { id: "u9", name: "", email: "", avatar_url: "" },
        },
        "removed a deleted account",
      ],
    ];
    for (const [over, want] of cases) {
      expect(eventSentence(ev(over), names)).toBe(want);
    }
  });

  it("words unresolved vaults and items without dangling names", () => {
    expect(eventSentence(ev({ action: "vault_deleted" }), noNames)).toBe(
      "deleted a vault",
    );
    expect(eventSentence(ev({ action: "vault_key_rotated" }), noNames)).toBe(
      "rotated the key of a vault",
    );
    expect(
      eventSentence(ev({}), {
        vaults: { v1: "Ops" },
        items: {},
        deletedAt: { "v1/hosts/h1": 5 },
      }),
    ).toBe("edited a host (deleted) in Ops");
    expect(
      eventSentence(ev({ action: "item_deleted" }), {
        vaults: { v1: "Ops" },
        items: { "v1/hosts/h1": { name: "prod-db", deleted: true } },
      }),
    ).toBe("deleted host prod-db in Ops");
  });

  it("trusts a later logged deletion over a stale local row, not an earlier one", () => {
    const names = {
      vaults: { v1: "Ops" },
      items: { "v1/hosts/h1": { name: "prod-db", deleted: false } },
    };
    expect(
      eventSentence(ev({ id: 3 }), {
        ...names,
        deletedAt: { "v1/hosts/h1": 8 },
      }),
    ).toBe("edited host prod-db (deleted) in Ops");
    // Deleted, then recreated with the same id: the edit came after the deletion.
    expect(
      eventSentence(ev({ id: 9 }), {
        ...names,
        deletedAt: { "v1/hosts/h1": 8 },
      }),
    ).toBe("edited host prod-db in Ops");
  });

  it("falls back for unknown actions and missing items", () => {
    expect(eventSentence(ev({ action: "future_thing" }), noNames)).toBe(
      "made a change",
    );
    expect(eventSentence(ev({}), { vaults: { v1: "Ops" }, items: {} })).toBe(
      "edited a host in Ops",
    );
    expect(eventSentence(ev({ item_table: "mystery" }), noNames)).toBe(
      "edited an item in a shared vault",
    );
  });
});

describe("TeamActivity", () => {
  it("describes item edits with names from the local vault", async () => {
    api.audit.mockResolvedValue({ events: [ev({ count: 3 })], next: null });
    db.listRows.mockResolvedValue([
      { id: "h1", name: "prod-db", deleted_at: null },
    ]);
    await setup();
    expect(db.listRows).toHaveBeenCalledWith("hosts", "v1", true);
    expect(text()).toContain("Activity");
    expect(text()).toContain("Alice");
    expect(text()).toContain("edited host prod-db in Ops");
    expect(text()).toContain("(3×)");
  });

  it("keeps same-id items in different tables apart", async () => {
    api.audit.mockResolvedValue({
      events: [ev({ id: 2 }), ev({ id: 1, item_table: "snippets" })],
      next: null,
    });
    db.listRows.mockImplementation(async (table: string) => [
      {
        id: "h1",
        name: table === "hosts" ? "prod-db" : "deploy",
        deleted_at: null,
      },
    ]);
    await setup();
    expect(text()).toContain("edited host prod-db in Ops");
    expect(text()).toContain("edited snippet deploy in Ops");
  });

  it("retries a name lookup that failed", async () => {
    api.audit
      .mockResolvedValueOnce({ events: [ev({ id: 9 })], next: 7 })
      .mockResolvedValueOnce({ events: [ev({ id: 6 })], next: null });
    db.listRows
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValue([{ id: "h1", name: "prod-db", deleted_at: null }]);
    await setup();
    expect(text()).toContain("edited a host in Ops");
    const more = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Show more",
    ) as HTMLButtonElement;
    await act(async () => more.click());
    expect(db.listRows).toHaveBeenCalledTimes(2);
    expect(text()).toContain("edited host prod-db in Ops");
  });

  it("marks deleted items", async () => {
    api.audit.mockResolvedValue({ events: [ev({})], next: null });
    db.listRows.mockResolvedValue([
      { id: "h1", name: "prod-db", deleted_at: at },
    ]);
    await setup();
    expect(text()).toContain("edited host prod-db (deleted) in Ops");
  });

  it("shows Deleted account for removed users", async () => {
    api.audit.mockResolvedValue({
      events: [
        ev({
          action: "team_created",
          actor: { id: "u9", name: "", email: "", avatar_url: "" },
        }),
      ],
      next: null,
    });
    await setup();
    expect(text()).toContain("Deleted account");
  });

  it("pages with Show more", async () => {
    api.audit
      .mockResolvedValueOnce({ events: [ev({ id: 9 })], next: 7 })
      .mockResolvedValueOnce({
        events: [ev({ id: 6, action: "team_created" })],
        next: null,
      });
    await setup();
    const more = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Show more",
    ) as HTMLButtonElement;
    await act(async () => more.click());
    expect(api.audit).toHaveBeenLastCalledWith("t1", 7);
    expect(text()).toContain("created the team");
  });

  it("renders nothing when the server is too old to have the log", async () => {
    api.audit.mockRejectedValue(
      Object.assign(new Error("no"), { status: 404 }),
    );
    await setup();
    expect(text()).toBe("");
  });

  it("renders nothing when the server says 403", async () => {
    api.audit.mockRejectedValue(
      Object.assign(new Error("no"), { status: 403 }),
    );
    await setup();
    expect(text()).toBe("");
  });
});
