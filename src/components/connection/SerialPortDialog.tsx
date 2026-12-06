import { useState } from "react";
import { Button } from "@/components/ui/Button";
import Modal from "@/components/ui/Modal";
import {
  answerSerialPort,
  useSerialPortAsks,
} from "@/lib/terminal/serialPortAsk";

/** Picks this computer's port for a Serial host; the choice stays on this device. */
export default function SerialPortDialog() {
  const ask = useSerialPortAsks((s) => s.queue[0]);
  if (!ask) return null;
  return (
    <Modal
      onClose={() => answerSerialPort(null)}
      title={`Serial port for ${ask.host}`}
      zClass="z-[60]"
    >
      <PortForm
        key={ask.id}
        ports={ask.ports}
        missing={ask.missing}
        current={ask.current}
      />
    </Modal>
  );
}

function PortForm({
  ports,
  missing,
  current,
}: {
  ports: { path: string; description?: string | null }[];
  missing?: string;
  current?: string;
}) {
  const [path, setPath] = useState(current ?? ports[0]?.path ?? "");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (path.trim()) answerSerialPort(path.trim());
      }}
    >
      <p className="text-sm text-dark-300">
        {missing && `${missing} isn't on this computer. `}
        Pick this computer's port; Shetu remembers it on this computer only.
      </p>
      {ports.length > 0 ? (
        <div className="mt-3 space-y-1" role="radiogroup">
          {ports.map((p) => (
            <label
              key={p.path}
              className="flex items-center gap-2 text-sm text-white"
            >
              <input
                type="radio"
                name="serial-port"
                checked={path === p.path}
                onChange={() => setPath(p.path)}
                className="accent-primary-500"
              />
              <span className="font-mono">{p.path}</span>
              {p.description && (
                <span className="text-dark-400">{p.description}</span>
              )}
            </label>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-sm text-dark-400">
          No serial ports found. Plug the adapter in, or type its path.
        </p>
      )}
      <label className="mt-3 block">
        <span className="text-xs text-dark-400">Port</span>
        <input
          type="text"
          autoComplete="off"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/dev/ttyUSB0 or COM3"
          className="mt-1 w-full rounded-lg bg-dark-800 px-3 py-2 font-mono text-sm text-white outline-none"
        />
      </label>
      <div className="mt-5 flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={() => answerSerialPort(null)}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={!path.trim()}>
          Connect
        </Button>
      </div>
    </form>
  );
}
