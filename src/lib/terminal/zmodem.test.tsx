import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  locked: false,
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
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: { getState: () => ({ appLocked: m.locked }) },
}));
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
  m.handler?.({ payload: { sessionId: "p1", transfer: 7, ...payload } });

beforeEach(async () => {
  vi.clearAllMocks();
  m.locked = false;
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
      transfer: 7,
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
      transfer: 7,
      paths: ["/a.txt", "/b.txt"],
    });
  });

  it("turns the transfer down when the picker is closed, without a toast", async () => {
    vi.mocked(open).mockResolvedValue(null);
    await fire({ kind: "offer", direction: "receive" });
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      transfer: 7,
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
      id: "zmodem-7",
    });
    await fire({ kind: "done", files: ["a.bin"] });
    expect(toast.success).toHaveBeenCalledWith("Received a.bin", {
      id: "zmodem-7",
    });
  });

  it("says why a transfer failed", async () => {
    vi.mocked(open).mockResolvedValue(["/a.txt"]);
    await fire({ kind: "offer", direction: "send" });
    await fire({ kind: "failed", error: "The connection closed" });
    expect(toast.error).toHaveBeenCalledWith(
      "Sending failed: The connection closed",
      { id: "zmodem-7" },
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
      { id: "zmodem-7" },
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
      { id: "zmodem-7" },
    );
  });

  it("turns the transfer down when the picker can't open", async () => {
    vi.mocked(open).mockRejectedValueOnce(new Error("a dialog is open"));
    await fire({ kind: "offer", direction: "receive" });
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      transfer: 7,
      paths: null,
    });
  });

  it("cancels the session's transfer", async () => {
    const { cancelZmodem } = await import("./zmodem");
    cancelZmodem("p1", 7);
    expect(invoke).toHaveBeenCalledWith("zmodem_cancel", {
      sessionId: "p1",
      transfer: 7,
    });
  });

  it("keeps the first toast up when its Cancel is clicked", async () => {
    vi.mocked(open).mockResolvedValue("/dl");
    await fire({ kind: "offer", direction: "receive" });
    const options = vi.mocked(toast.loading).mock.calls[0][1] as unknown as {
      action: { onClick: (e: { preventDefault: () => void }) => void };
    };
    const preventDefault = vi.fn();
    options.action.onClick({ preventDefault });
    // Sonner closes a toast whose action doesn't prevent it; Cancel may need a retry.
    expect(preventDefault).toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("zmodem_cancel", {
      sessionId: "p1",
      transfer: 7,
    });
  });

  it("says so when Cancel fails", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("the app is shutting down");
    const { cancelZmodem } = await import("./zmodem");
    cancelZmodem("p1", 7);
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't cancel the transfer: the app is shutting down",
      ),
    );
  });

  it("opens no picker while the app is locked", async () => {
    m.locked = true;
    await fire({ kind: "offer", direction: "send" });
    expect(open).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      transfer: 7,
      paths: null,
    });
  });

  it("drops what was picked if the app locked meanwhile", async () => {
    vi.mocked(open).mockImplementationOnce(async () => {
      m.locked = true;
      return ["/home/me/.ssh/id_ed25519"];
    });
    await fire({ kind: "offer", direction: "send" });
    expect(invoke).toHaveBeenCalledWith("zmodem_answer", {
      sessionId: "p1",
      transfer: 7,
      paths: null,
    });
    expect(toast.loading).not.toHaveBeenCalled();
  });

  it("says which files the other side skipped", async () => {
    vi.mocked(open).mockResolvedValue(["/a.txt", "/b.txt"]);
    await fire({ kind: "offer", direction: "send" });
    await fire({ kind: "done", files: ["b.txt"], skipped: ["a.txt"] });
    expect(toast.warning).toHaveBeenCalledWith(
      "Sent b.txt; the other side skipped a.txt",
      { id: "zmodem-7" },
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("keeps a late answer for an old transfer off a newer one", async () => {
    let pick: (v: string[]) => void = () => {};
    vi.mocked(open)
      .mockImplementationOnce(() => new Promise((r) => (pick = r)))
      .mockResolvedValueOnce(["/new.txt"]);
    const old = fire({ kind: "offer", direction: "send", transfer: 1 });
    await fire({ kind: "offer", direction: "send", transfer: 2 });
    vi.mocked(invoke).mockRejectedValueOnce("This transfer has ended");
    pick(["/old.txt"]);
    await old;
    expect(toast.error).toHaveBeenCalledWith(
      "Sending failed: This transfer has ended",
      { id: "zmodem-1" },
    );
    await fire({ kind: "done", files: ["new.txt"], transfer: 2 });
    expect(toast.success).toHaveBeenCalledWith("Sent new.txt", {
      id: "zmodem-2",
    });
  });
});
