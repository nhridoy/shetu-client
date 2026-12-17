import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { toast } from "sonner";
import { TransferToast } from "@/lib/sftp/transferToast";
import { useAuthStore } from "@/stores/auth/authStore";

/** What the backend says about a transfer `sz` or `rz` started in a terminal. */
type ZmodemEvent = { sessionId: string; transfer: number } & (
  | { kind: "offer"; direction: "receive" | "send" }
  | { kind: "progress"; file: string; done: number; total: number | null }
  | { kind: "done"; files: string[]; skipped?: string[] }
  | { kind: "failed"; error: string }
);

export function cancelZmodem(sessionId: string, transfer: number) {
  invoke("zmodem_cancel", { sessionId, transfer }).catch((error) =>
    toast.error(`Couldn't cancel the transfer: ${String(error)}`),
  );
}

const names = (files: string[]) =>
  files.length === 1 ? files[0] : `${files.length} files`;

/** Whoever is at a locked app hasn't unlocked it: no picker for them. */
const locked = () => useAuthStore.getState().appLocked;

/** Asks where to save, or what to send, for each transfer and shows how it goes. */
export function listenForZmodem(): Promise<() => void> {
  /** Running transfers by id: their direction and start. */
  const running = new Map<number, { receiving: boolean; at: number }>();
  return listen<ZmodemEvent>("zmodem", async ({ payload: e }) => {
    const id = `zmodem-${e.transfer}`;
    const onCancel = () => cancelZmodem(e.sessionId, e.transfer);
    if (e.kind === "offer") {
      const receiving = e.direction === "receive";
      const picked = locked()
        ? null
        : await open(
            receiving
              ? { directory: true, title: "Save the files being sent to…" }
              : { multiple: true, title: "Choose files to send" },
          ).catch(() => null);
      // Locked while the picker was open: what was picked doesn't count.
      const paths =
        picked === null || locked()
          ? null
          : Array.isArray(picked)
            ? picked
            : [picked];
      // Shown first: a failure can arrive while the answer is still on its way.
      if (paths) {
        running.set(e.transfer, { receiving, at: Date.now() });
        toast.loading(receiving ? "Receiving files…" : "Sending files…", {
          id,
          // Stays up: Sonner closes it otherwise, and a failed Cancel may need a retry.
          action: {
            label: "Cancel",
            onClick: (click) => {
              click.preventDefault();
              onCancel();
            },
          },
        });
      }
      try {
        await invoke("zmodem_answer", {
          sessionId: e.sessionId,
          transfer: e.transfer,
          paths,
        });
      } catch (error) {
        if (!running.delete(e.transfer)) return;
        toast.error(
          `${receiving ? "Receiving" : "Sending"} failed: ${String(error)}`,
          { id },
        );
      }
      return;
    }
    const transfer = running.get(e.transfer);
    // A transfer turned down in the picker ends without a word.
    if (!transfer) return;
    if (e.kind === "progress") {
      toast.loading(
        <TransferToast
          label={transfer.receiving ? "Receiving " : "Sending "}
          fileNames={[e.file]}
          loaded={e.done}
          total={e.total ?? 0}
          isSingle
          startedAt={transfer.at}
          onCancel={onCancel}
        />,
        { id },
      );
      return;
    }
    running.delete(e.transfer);
    const verb = transfer.receiving ? "Received" : "Sent";
    if (e.kind === "failed") {
      toast.error(
        `${transfer.receiving ? "Receiving" : "Sending"} failed: ${e.error}`,
        { id },
      );
      return;
    }
    const skipped = e.skipped ?? [];
    if (!skipped.length) toast.success(`${verb} ${names(e.files)}`, { id });
    else
      toast.warning(
        `${e.files.length ? `${verb} ${names(e.files)}; the` : "The"} other side skipped ${names(skipped)}`,
        { id },
      );
  });
}
