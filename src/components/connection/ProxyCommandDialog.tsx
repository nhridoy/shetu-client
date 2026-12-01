import { Button } from "@/components/ui/Button";
import Modal from "@/components/ui/Modal";
import {
  answerProxyCommand,
  useProxyCommandAsks,
} from "@/lib/terminal/proxyCommand";

/** Asks once per device (and again after a change) before a synced proxy command runs. */
export default function ProxyCommandDialog() {
  const ask = useProxyCommandAsks((s) => s.queue[0]);
  if (!ask) return null;
  return (
    <Modal
      open
      onClose={() => answerProxyCommand(false)}
      title="Run a proxy command?"
      maxWidth="max-w-md"
      zClass="z-[60]"
    >
      <div className="space-y-4">
        <p className="text-sm text-dark-300">
          {`Connecting to ${ask.host} runs this command on this device (proxy "${ask.proxy}"):`}
        </p>
        <pre className="whitespace-pre-wrap break-all rounded-lg bg-dark-800 p-3 font-mono text-xs text-white">
          {ask.command}
        </pre>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => answerProxyCommand(false)}>
            Cancel
          </Button>
          <Button onClick={() => answerProxyCommand(true)}>
            Run and connect
          </Button>
        </div>
      </div>
    </Modal>
  );
}
