import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { toast } from "sonner";
import { TransferToast } from "@/lib/sftp/transferToast";

/** What the backend says about a transfer `sz` or `rz` started in a terminal. */
type ZmodemEvent = { sessionId: string } & (
  | { kind: "offer"; direction: "receive" | "send" }
  | { kind: "progress"; file: string; done: number; total: number | null }
  | { kind: "done"; files: string[] }
  | { kind: "failed"; error: string }
);

export function cancelZmodem(sessionId: string) {
  void invoke("zmodem_cancel", { sessionId });
}

const names = (files: string[]) =>
  files.length === 1 ? files[0] : `${files.length} files`;

/** Asks where to save, or what to send, for each transfer and shows how it goes. */
export function listenForZmodem(): Promise<() => void> {
  /** Running transfers by session: their direction and start. */
  const running = new Map<string, { receiving: boolean; at: number }>();
  return listen<ZmodemEvent>("zmodem", async ({ payload: e }) => {
    const id = `zmodem-${e.sessionId}`;
    const onCancel = () => cancelZmodem(e.sessionId);
    if (e.kind === "offer") {
      const receiving = e.direction === "receive";
      const picked = await open(
        receiving
          ? { directory: true, title: "Save the files being sent to…" }
          : { multiple: true, title: "Choose files to send" },
      ).catch(() => null);
      const paths =
        picked === null ? null : Array.isArray(picked) ? picked : [picked];
      // Shown first: a failure can arrive while the answer is still on its way.
      if (paths) {
        running.set(e.sessionId, { receiving, at: Date.now() });
        toast.loading(receiving ? "Receiving files…" : "Sending files…", {
          id,
          action: { label: "Cancel", onClick: onCancel },
        });
      }
      try {
        await invoke("zmodem_answer", { sessionId: e.sessionId, paths });
      } catch (error) {
        if (!running.delete(e.sessionId)) return;
        toast.error(
          `${receiving ? "Receiving" : "Sending"} failed: ${String(error)}`,
          { id },
        );
      }
      return;
    }
    const transfer = running.get(e.sessionId);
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
    running.delete(e.sessionId);
    const verb = transfer.receiving ? "Received" : "Sent";
    if (e.kind === "done") toast.success(`${verb} ${names(e.files)}`, { id });
    else
      toast.error(
        `${transfer.receiving ? "Receiving" : "Sending"} failed: ${e.error}`,
        { id },
      );
  });
}
