import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./http", () => ({ httpRequest: vi.fn() }));

import { httpRequest } from "./http";
import { type TeamApiError, teamsApi } from "./teams";

const request = vi.mocked(httpRequest);

beforeEach(() => request.mockReset());

describe("teams API", () => {
  it("returns typed team data from the API envelope", async () => {
    request.mockResolvedValue({
      status: 200,
      body: '{"data":[{"id":"team-1","name":"Ops"}]}',
    });
    await expect(teamsApi.listTeams()).resolves.toEqual([
      { id: "team-1", name: "Ops" },
    ]);
    expect(request).toHaveBeenCalledWith("GET", "/api/v1/teams", undefined);
  });

  it("keeps server validation failures visible to the caller", async () => {
    request.mockResolvedValue({
      status: 409,
      body: '{"error":{"code":"KEY_CHANGED","message":"recipient identity key changed"}}',
    });
    await expect(
      teamsApi.invite("team-1", {
        email: "a@example.com",
        role: "member",
        recipient_fingerprint: "fp",
        envelopes: [],
      }),
    ).rejects.toMatchObject({
      name: "TeamApiError",
      status: 409,
      code: "KEY_CHANGED",
      message: "recipient identity key changed",
    } satisfies Partial<TeamApiError>);
  });

  it("pages the team audit log", async () => {
    request.mockResolvedValue({
      status: 200,
      body: '{"data":{"events":[],"next":null}}',
    });
    await expect(teamsApi.audit("t1")).resolves.toEqual({
      events: [],
      next: null,
    });
    expect(request).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/teams/t1/audit",
      undefined,
    );
    await teamsApi.audit("t1", 5);
    expect(request).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/teams/t1/audit?before=5",
      undefined,
    );
  });
});
