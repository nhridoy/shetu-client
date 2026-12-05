import {
  GlobeHemisphereWestIcon,
  PlusIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import ProxyModal from "@/components/proxies/ProxyModal";
import { Button } from "@/components/ui/Button";
import ConfirmDeleteDialog from "@/components/ui/ConfirmDeleteDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { PROXY_KIND_LABELS } from "@/lib/schema/proxies/proxyFormSchema";
import {
  type ProxyView,
  type SavedProxy,
  useProxyStore,
} from "@/stores/proxies/proxyStore";
import { useVaultStore } from "@/stores/vault/vaultStore";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Delete warning for a proxy in use; empty when nothing uses it. */
export function proxyUsageMessage(hosts: number, groups: number): string {
  const parts = [
    hosts && plural(hosts, "host"),
    groups && plural(groups, "group"),
  ].filter(Boolean);
  if (parts.length === 0) return "";
  return `Used by ${parts.join(" and ")}. They won't connect until you pick another proxy.`;
}

const summary = (view: ProxyView) =>
  view.kind === "command"
    ? view.command
    : `${PROXY_KIND_LABELS[view.kind]} · ${view.host}:${view.port}`;

export default function ProxyList() {
  const currentVaultId = useVaultStore((s) => s.currentVaultId);
  // Another vault's rows can linger while this vault's list loads.
  const all = useProxyStore((s) => s.proxies);
  const proxies = useMemo(
    () => all.filter((p) => p.vaultId === currentVaultId),
    [all, currentVaultId],
  );
  const [summaries, setSummaries] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<SavedProxy | "new" | null>(null);
  const [deleting, setDeleting] = useState<{
    proxy: SavedProxy;
    message: string;
  } | null>(null);

  useEffect(() => {
    void useProxyStore.getState().fetchProxies(currentVaultId ?? undefined);
  }, [currentVaultId]);

  useEffect(() => {
    let live = true;
    void Promise.all(
      proxies.map(async (p) => {
        const view = await useProxyStore
          .getState()
          .getDecryptedProxy(p.id)
          .catch(() => null);
        return [p.id, view ? summary(view) : ""] as const;
      }),
    ).then((pairs) => live && setSummaries(Object.fromEntries(pairs)));
    return () => {
      live = false;
    };
  }, [proxies]);

  const askDelete = async (proxy: SavedProxy) => {
    const usage = await useProxyStore
      .getState()
      .proxyUsage(proxy.id, proxy.vaultId)
      .catch(() => null);
    const warning = usage
      ? proxyUsageMessage(usage.hosts, usage.groups)
      : "Couldn't check what uses it; hosts or groups that do won't connect until you pick another proxy.";
    setDeleting({
      proxy,
      message: `Delete proxy '${proxy.name}'?${warning ? ` ${warning}` : ""}`,
    });
  };

  return (
    <div>
      <SectionHeader
        title="Proxies"
        level="h3"
        className="text-sm tracking-wider uppercase text-dark-400 mb-3"
      >
        <Button
          type="button"
          onClick={() => setEditing("new")}
          variant="secondary"
          size="sm"
        >
          <PlusIcon className="w-3 h-3" weight="bold" />
          New proxy
        </Button>
      </SectionHeader>

      {proxies.length === 0 ? (
        <EmptyState
          icon={GlobeHemisphereWestIcon}
          title="No proxies"
          description="Save a SOCKS5, HTTP or command proxy once and pick it on hosts and groups"
        />
      ) : (
        <div className="grid grid-cols-3 gap-2">
          {proxies.map((proxy) => (
            <div
              key={proxy.id}
              className="relative rounded-lg border border-primary-500/10 bg-dark-800/50 hover:bg-dark-800 group"
            >
              <button
                type="button"
                onClick={() => setEditing(proxy)}
                className="w-full p-3 text-left"
              >
                <span className="block text-sm font-medium text-white truncate">
                  {proxy.name}
                </span>
                <span className="block mt-1 text-xs truncate text-dark-500">
                  {summaries[proxy.id] ?? ""}
                </span>
              </button>
              <Button
                type="button"
                onClick={() => void askDelete(proxy)}
                variant="ghost"
                size="icon-sm"
                className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-red-500"
                title="Delete proxy"
              >
                <TrashIcon className="w-3 h-3" weight="bold" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <ProxyModal
          proxy={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {}}
        />
      )}

      <ConfirmDeleteDialog
        open={deleting !== null}
        message={deleting?.message ?? ""}
        onConfirm={() => {
          const id = deleting?.proxy.id;
          setDeleting(null);
          if (id) void useProxyStore.getState().deleteProxy(id);
        }}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
