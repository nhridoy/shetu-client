import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import GroupForm from "@/components/hosts/forms/GroupForm";
import HostForm, { type HostData } from "@/components/hosts/forms/HostForm";
import ExportModal from "@/components/hosts/modals/ExportModal";
import ImportModal from "@/components/hosts/modals/ImportModal";
import HostsPanel from "@/components/hosts/panels/HostsPanel";
import { useModal } from "@/hooks/useModal";
import { useNewParam } from "@/hooks/useNewParam";
import { openGroupId } from "@/lib/hosts/helpers";
import { type Host, useHostStore } from "@/stores/hosts/hostStore";
import { useTerminalStore } from "@/stores/terminal/terminalStore";
import { useUnsavedChanges } from "@/stores/ui/unsavedChangesStore";
import { useVaultStore } from "@/stores/vault/vaultStore";

type Panel =
  | { kind: "host"; id?: string; defaultGroupId?: string; host?: Host }
  | { kind: "group"; id?: string; parentId?: string | null };

/** Resolves false when the user keeps editing the open panel. */
const confirmLeave = () => useUnsavedChanges.getState().confirmLeave();

export default function HostsPage() {
  const { groups, deleteHost, deleteGroup } = useHostStore();
  const { addTab } = useTerminalStore();
  const navigate = useNavigate();

  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const openGroup = openGroupId(groups, selectedGroupId);
  const [panel, setPanel] = useState<Panel | null>(null);
  // Bumped on every open so the form remounts with a fresh baseline.
  const [panelKey, setPanelKey] = useState(0);
  const importModal = useModal();
  const exportModal = useModal();

  const openSeq = useRef(0);
  const openPanel = async (next: Panel | (() => Promise<Panel | null>)) => {
    const seq = ++openSeq.current;
    const resolved = typeof next === "function" ? await next() : next;
    if (!resolved) return;
    // Ask after loading so edits typed meanwhile are covered; drop superseded opens.
    if (seq !== openSeq.current || !(await confirmLeave())) return;
    if (seq !== openSeq.current) return;
    setPanel(resolved);
    setPanelKey((k) => k + 1);
  };
  useNewParam({
    host: () => openPanel({ kind: "host" }),
    group: () => openPanel({ kind: "group", parentId: null }),
  });
  const closePanel = () => {
    openSeq.current++; // drop an edit-host open still loading
    setPanel(null);
  };
  // A save that finishes after its panel was replaced must not close the new one.
  const shownPanel = useRef(panel);
  shownPanel.current = panel;
  const closeOwn = (own: Panel) => () => {
    if (shownPanel.current === own) closePanel();
  };
  // A draft from another vault would save its credentials into this one.
  const vaultId = useVaultStore((s) => s.currentVaultId);
  const panelVaultId = useRef(vaultId);
  useEffect(() => {
    if (vaultId === panelVaultId.current) return;
    panelVaultId.current = vaultId;
    openSeq.current++;
    setPanel(null);
  }, [vaultId]);
  const editHost = (host: Host) =>
    openPanel(async () => {
      const full = await useHostStore
        .getState()
        .getDecryptedHost(host.id)
        .catch(() => null);
      // The list row lacks address/credentials; editing it would save blanks.
      if (!full) toast.error("Couldn't read this host");
      return full && { kind: "host", id: host.id, host: full };
    });
  const editingGroup =
    panel?.kind === "group" && panel.id
      ? groups.find((g) => g.id === panel.id)
      : undefined;

  const handleConnect = async (host: Host) => {
    if (!(await confirmLeave())) return;
    openSeq.current++;
    addTab(host.id, host.name, {
      hostAddress: host.address,
      hostPort: host.port ?? undefined,
      hostUsername: host.username,
      authType: host.authType,
      keyId: host.keyId ?? undefined,
    });
    navigate("/terminal");
  };

  return (
    <div className="relative flex flex-1 min-h-0 overflow-hidden">
      <div className="flex-1 min-w-0 overflow-y-auto">
        <HostsPanel
          // Remount per group so search and tag filters reset.
          key={openGroup ?? "all"}
          selectedGroupId={openGroup}
          onSelectGroup={setSelectedGroupId}
          onNewGroup={(parentId) =>
            openPanel({ kind: "group", parentId: parentId ?? null })
          }
          onNewHost={(groupId) =>
            openPanel({ kind: "host", defaultGroupId: groupId })
          }
          onImport={importModal.show}
          onExport={exportModal.show}
          onEditGroup={(group) => openPanel({ kind: "group", id: group.id })}
          onEditHost={editHost}
          // With a panel open, a card click switches the panel instead of connecting.
          onConnect={panel ? editHost : handleConnect}
          onDeleteGroup={(id) => {
            deleteGroup(id);
            if (selectedGroupId === id) setSelectedGroupId(null);
            if (panel?.kind === "group" && panel.id === id) closePanel();
          }}
          onDeleteHost={(id) => {
            deleteHost(id);
            if (panel?.kind === "host" && panel.id === id) closePanel();
          }}
        />
      </div>

      {panel?.kind === "host" && (
        <HostForm
          key={panelKey}
          host={
            panel.host
              ? ({
                  id: panel.host.id,
                  name: panel.host.name,
                  address: panel.host.address,
                  port: panel.host.port,
                  username: panel.host.username ?? "",
                  authType: panel.host.authType || "password",
                  password: panel.host.password,
                  keyId: panel.host.keyId || undefined,
                  jumpChain: panel.host.jumpChain ?? null,
                  proxy: panel.host.proxy ?? null,
                  keepaliveSecs: panel.host.keepaliveSecs,
                  forwardAgent: panel.host.forwardAgent,
                  env: panel.host.env,
                  startup: panel.host.startup,
                  color: panel.host.color,
                  groupId: panel.host.groupId || undefined,
                  tags: panel.host.tags,
                  protocol: panel.host.protocol,
                  serial: panel.host.serial,
                } satisfies HostData)
              : undefined
          }
          defaultGroupId={panel.defaultGroupId}
          onClose={closeOwn(panel)}
        />
      )}

      {importModal.open && (
        <ImportModal groupId={openGroup} onClose={importModal.hide} />
      )}
      {exportModal.open && (
        <ExportModal groupId={openGroup} onClose={exportModal.hide} />
      )}

      {panel?.kind === "group" && (!panel.id || editingGroup) && (
        <GroupForm
          key={panelKey}
          group={
            editingGroup
              ? {
                  ...editingGroup,
                  parentId: editingGroup.parentId ?? undefined,
                }
              : undefined
          }
          // Re-checked on every render: the parent can be deleted while the form is open.
          defaultParentId={
            openGroupId(groups, panel.parentId ?? null) ?? undefined
          }
          onClose={closeOwn(panel)}
        />
      )}
    </div>
  );
}
