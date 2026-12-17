import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  handler: undefined as
    | undefined
    | ((e: { payload: unknown }) => Promise<void>),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((_name: string, handler: typeof m.handler) => {
    m.handler = handler;
    return Promise.resolve(() => {});
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("sonner", () => ({
  toast: {
    loading: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { toast } from "sonner";
import { listenForZmodem } from "./zmodem";

const fire = (payload: Record<string, unknown>) =>
  m.handler?.({ payload: { sessionId: "p1", ...payload } });

beforeEach(async () => {
  vi.clearAllMocks();
  await listenForZmodem();
});

describe("ZMODEM transfers", () => {
  it("listens for transfers the terminal finds", () => {
    expect(listen).toHaveBeenCalledWith("zmodem", expect.any(Function));
  });

  it("asks for a folder when the other side sends, and saves there", async () => {
    vi.mocked(open).mockResolvedValue("/home/me/Downloads");
    await fire({ kind: "offer", direction: "receive" });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true }),
    );
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      paths: ["/home/me/Downloads"],
    });
    expect(toast.loading).toHaveBeenCalled();
  });

  it("asks for files when the other side receives", async () => {
    vi.mocked(open).mockResolvedValue(["/a.txt", "/b.txt"]);
    await fire({ kind: "offer", direction: "send" });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ multiple: true }),
    );
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      paths: ["/a.txt", "/b.txt"],
    });
  });

  it("turns the transfer down when the picker is closed, without a toast", async () => {
    vi.mocked(open).mockResolvedValue(null);
    await fire({ kind: "offer", direction: "receive" });
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      paths: null,
    });
    await fire({ kind: "failed", error: "The transfer was cancelled" });
    expect(toast.loading).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("shows progress with a Cancel, then what was saved", async () => {
    vi.mocked(open).mockResolvedValue("/dl");
    await fire({ kind: "offer", direction: "receive" });
    await fire({ kind: "progress", file: "a.bin", done: 10, total: 100 });
    expect(toast.loading).toHaveBeenLastCalledWith(expect.anything(), {
      id: "zmodem-p1",
    });
    await fire({ kind: "done", files: ["a.bin"] });
    expect(toast.success).toHaveBeenCalledWith("Received a.bin", {
      id: "zmodem-p1",
    });
  });

  it("says why a transfer failed", async () => {
    vi.mocked(open).mockResolvedValue(["/a.txt"]);
    await fire({ kind: "offer", direction: "send" });
    await fire({ kind: "failed", error: "The connection closed" });
    expect(toast.error).toHaveBeenCalledWith(
      "Sending failed: The connection closed",
      { id: "zmodem-p1" },
    );
  });

  it("shows a failure that comes before the answer is taken", async () => {
    vi.mocked(open).mockResolvedValue(["/huge.iso"]);
    let taken = () => {};
    vi.mocked(invoke).mockImplementationOnce(
      () => new Promise<void>((r) => (taken = r)),
    );
    const offer = fire({ kind: "offer", direction: "send" });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    await fire({ kind: "failed", error: "/huge.iso is over 4 GB" });
    taken();
    await offer;
    expect(toast.error).toHaveBeenCalledWith(
      "Sending failed: /huge.iso is over 4 GB",
      { id: "zmodem-p1" },
    );
    const lastLoading = vi
      .mocked(toast.loading)
      .mock.invocationCallOrder.at(-1);
    const error = vi.mocked(toast.error).mock.invocationCallOrder[0];
    expect(lastLoading ?? 0).toBeLessThan(error);
  });

  it("says so when the answer comes too late", async () => {
    vi.mocked(open).mockResolvedValue("/dl");
    vi.mocked(invoke).mockRejectedValueOnce("No transfer is waiting");
    await fire({ kind: "offer", direction: "receive" });
    expect(toast.error).toHaveBeenCalledWith(
      "Receiving failed: No transfer is waiting",
      { id: "zmodem-p1" },
    );
  });

  it("turns the transfer down when the picker can't open", async () => {
    vi.mocked(open).mockRejectedValueOnce(new Error("a dialog is open"));
    await fire({ kind: "offer", direction: "receive" });
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      paths: null,
    });
  });

  it("cancels the session's transfer", async () => {
    const { cancelZmodem } = await import("./zmodem");
    cancelZmodem("p1");
    expect(invoke).toHaveBeenCalledWith("zmodem_cancel", { sessionId: "p1" });
  });
});
