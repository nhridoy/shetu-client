import { PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";
import { DragDropProvider, KeyboardSensor } from "@dnd-kit/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import UnsavedChangesDialog from "@/components/common/UnsavedChangesDialog";
import CommandPalette from "@/components/layout/palette/CommandPalette";
import AppSidebar from "@/components/layout/shell/AppSidebar";
import Header from "@/components/layout/shell/Header";

import SettingsView from "@/components/settings/SettingsView";
import Modal from "@/components/ui/Modal";
import WorkspaceForm from "@/components/workspaces/forms/WorkspaceForm";
import { useLayoutDragDrop } from "@/hooks/layout/useLayoutDragDrop";
import { useWindowCloseGuard } from "@/hooks/layout/useWindowCloseGuard";
import { useAppLock } from "@/hooks/useAppLock";
import { useModal } from "@/hooks/useModal";
import { useShortcut } from "@/hooks/useShortcut";
import { autoStartOnUnlock } from "@/lib/forwarding/autoStart";
import { startPresenceReporter } from "@/lib/teams/presenceReporter";
import {
  restoreLastSession,
  startSessionPersistence,
} from "@/lib/terminal/sessionRestore";
import {
  isModalOpen,
  listenAppActions,
  type MenuActionId,
} from "@/lib/window/menuActions";
import { useAuthStore } from "@/stores/auth/authStore";
import { useHostStore } from "@/stores/hosts/hostStore";
import { useIdentityStore } from "@/stores/identities/identityStore";
import { useKeyStore } from "@/stores/keys/keyStore";
import { useSessionStore } from "@/stores/sessions/sessionStore";
import { useTabGroupStore } from "@/stores/sessions/tabGroupStore";
import { useSnippetStore } from "@/stores/snippets/snippetStore";
import { useStorageAccountStore } from "@/stores/storage/storageAccountStore";
import {
  SYNC_COMPLETED_EVENT,
  TEAM_ACCESS_REVOKED_EVENT,
  TEAM_SYNC_COMPLETED_EVENT,
  useSyncStore,
} from "@/stores/sync/syncStore";
import { useSharedVaultStore } from "@/stores/teams/sharedVaultStore";
import { useTeamStore } from "@/stores/teams/teamStore";
import {
  serializePresetRoot,
  serializeWorkspaceLayout,
  useTerminalStore,
} from "@/stores/terminal/terminalStore";
import { useUnsavedChanges } from "@/stores/ui/unsavedChangesStore";
import { useVaultStore } from "@/stores/vault/vaultStore";
import { useWorkspaceStore } from "@/stores/workspaces/workspaceStore";

export default function Layout() {
  const location = useLocation();
  const navigate = useNavigate();
  const { fetchHosts, fetchGroups } = useHostStore();
  const { currentVaultId, fetchVaults } = useVaultStore();
  const defaultPersonalVaultId = useVaultStore(
    (state) =>
      state.vaults.find((vault) => vault.isDefault && !vault.isShared)?.id,
  );
  const isUnlocked = useAuthStore((state) => state.isUnlocked);
  const serverAuthenticated = useAuthStore(
    (state) => state.serverAuthenticated,
  );
  const startSync = useSyncStore((state) => state.start);
  const requestSync = useSyncStore((state) => state.requestSync);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [isMobile, setIsMobile] = useState(false);
  const [activeView, setActiveView] = useState("vault");
  const showTerminalTab = (tabId: string) => {
    setActiveView(tabId);
    navigate("/terminal");
  };

  // Ask before leaving a dirty editor; `go` runs only after the user agrees.
  const guarded = (go: () => void) =>
    void useUnsavedChanges
      .getState()
      .confirmLeave()
      .then((ok) => ok && go());

  useWindowCloseGuard();
  useAppLock();

  const workspaceModal = useModal();
  const presetModal = useModal();
  const settingsModal = useModal();
  // Not over Save Workspace / Save Preset: those paint above Settings, so it would
  // take the keyboard while hidden behind them.
  const openSettings = () => {
    if (!workspaceModal.open && !presetModal.open) settingsModal.show();
  };
  useShortcut("app.settings", openSettings);
  const activeTabId = useTerminalStore((s) => s.activeTabId);
  // Settings is a dialog over the page; a shortcut or palette action that changes
  // the page or the active terminal tab closes it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs per view change
  useEffect(
    () => settingsModal.hide(),
    [location.pathname, activeView, activeTabId],
  );
  const [presetTargetTabId, setPresetTargetTabId] = useState<string | null>(
    null,
  );

  const isVaultPage = [
    "/hosts",
    "/workspaces",
    "/snippets",
    "/keys",
    "/history",
    "/teams",
  ].includes(location.pathname);

  useEffect(() => {
    if (location.pathname === "/sftp") {
      setActiveView("sftp");
    } else if (location.pathname === "/editor") {
      setActiveView("editor");
    } else if (location.pathname === "/terminal") {
      // Also follows Next/Previous Tab shortcuts, which change the store only.
      setActiveView(activeTabId ?? "terminal");
    } else if (isVaultPage) {
      setActiveView("vault");
    }
  }, [location.pathname, isVaultPage, activeTabId]);

  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 1024);
    checkMobile();
    window.addEventListener("resize", checkMobile);
    return () => window.removeEventListener("resize", checkMobile);
  }, []);

  useEffect(() => {
    // Vaults are loaded once: switching vaults never changes the vault list
    // (store mutations update it in memory), so it must not refire per switch.
    if (isUnlocked) void fetchVaults();
  }, [fetchVaults, isUnlocked]);

  useEffect(() => {
    if (!isUnlocked || !defaultPersonalVaultId) return;
    void useSessionStore.getState().fetchSessions();
    const timer = window.setInterval(
      () => {
        void useSessionStore.getState().fetchSessions();
      },
      60 * 60 * 1000,
    );
    return () => window.clearInterval(timer);
  }, [isUnlocked, defaultPersonalVaultId]);

  // Keep the open tabs saved, and reopen the last ones once after unlock.
  const accountId = useAuthStore(
    (state) => state.user?.id ?? state.localAccessAccountId,
  );
  useEffect(() => {
    if (!isUnlocked || !accountId) return;
    return startSessionPersistence(accountId);
  }, [isUnlocked, accountId]);
  const restoredSession = useRef(false);
  useEffect(() => {
    if (!isUnlocked || !accountId || !currentVaultId || restoredSession.current)
      return;
    restoredSession.current = true;
    void restoreLastSession(accountId, currentVaultId);
    void autoStartOnUnlock(accountId);
  }, [isUnlocked, accountId, currentVaultId]);

  useEffect(() => {
    if (!isUnlocked) return;
    void fetchHosts(currentVaultId || undefined);
    void fetchGroups(currentVaultId || undefined);
    // The palette lists snippets from any view, even before (or without) a sync.
    void useSnippetStore.getState().fetchSnippets(currentVaultId || undefined);
  }, [currentVaultId, fetchHosts, fetchGroups, isUnlocked]);

  useEffect(() => {
    if (!isUnlocked || !currentVaultId) return;
    return startSync(currentVaultId);
  }, [isUnlocked, currentVaultId, startSync]);

  useEffect(() => {
    if (isUnlocked && serverAuthenticated && currentVaultId) {
      void requestSync(currentVaultId);
    }
  }, [isUnlocked, serverAuthenticated, currentVaultId, requestSync]);

  // Tells teammates which shared hosts this device is on (Settings → Security can turn it off).
  useEffect(
    () =>
      isUnlocked && serverAuthenticated ? startPresenceReporter() : undefined,
    [isUnlocked, serverAuthenticated],
  );

  useEffect(() => {
    if (!currentVaultId) return;
    const onSyncCompleted = (event: Event) => {
      const vaultId = (event as CustomEvent<{ vaultId: string }>).detail
        ?.vaultId;
      if (vaultId !== currentVaultId) return;
      void Promise.allSettled([
        fetchVaults(),
        fetchHosts(currentVaultId),
        fetchGroups(currentVaultId),
        useKeyStore.getState().fetchKeys(currentVaultId),
        useSnippetStore.getState().fetchSnippets(currentVaultId),
        useIdentityStore.getState().fetchIdentities(currentVaultId),
        useStorageAccountStore.getState().fetchStorageAccounts(currentVaultId),
        useWorkspaceStore.getState().fetchWorkspaces(currentVaultId),
        useTabGroupStore.getState().fetchTabGroups(currentVaultId),
      ]);
    };
    window.addEventListener(SYNC_COMPLETED_EVENT, onSyncCompleted);
    return () =>
      window.removeEventListener(SYNC_COMPLETED_EVENT, onSyncCompleted);
  }, [currentVaultId, fetchVaults, fetchHosts, fetchGroups]);

  useEffect(() => {
    const onTeamSyncCompleted = (event: Event) => {
      void (async () => {
        const teamStore = useTeamStore.getState();
        const listedBefore = new Set(
          useVaultStore.getState().vaults.map((vault) => vault.id),
        );
        await Promise.all([
          fetchVaults(),
          teamStore.fetchTeams(),
          teamStore.fetchMyInvites(),
        ]);
        const rotatedVaultIds = (
          event as CustomEvent<{ rotatedVaultIds?: string[] }>
        ).detail?.rotatedVaultIds;
        for (const vaultId of rotatedVaultIds ?? []) {
          void requestSync(vaultId);
        }
        // Newly shared, or no longer held back by a team policy: fetch its items now.
        for (const vault of useVaultStore.getState().vaults)
          if (!listedBefore.has(vault.id)) void requestSync(vault.id);
        const refreshedTeamStore = useTeamStore.getState();
        const teamId = refreshedTeamStore.selectedTeam?.id;
        if (teamId) {
          await refreshedTeamStore.fetchTeamDetails(teamId).catch(() => {});
          await useSharedVaultStore.getState().fetchSharedVaults(teamId);
        }
      })();
    };
    window.addEventListener(TEAM_SYNC_COMPLETED_EVENT, onTeamSyncCompleted);
    return () =>
      window.removeEventListener(
        TEAM_SYNC_COMPLETED_EVENT,
        onTeamSyncCompleted,
      );
  }, [fetchVaults, requestSync]);

  useEffect(() => {
    const onRevoked = () => void fetchVaults();
    window.addEventListener(TEAM_ACCESS_REVOKED_EVENT, onRevoked);
    return () =>
      window.removeEventListener(TEAM_ACCESS_REVOKED_EVENT, onRevoked);
  }, [fetchVaults]);

  // One handler for the macOS menu bar and in-app shortcuts (see menuActions).
  const appActionRef = useRef<(id: MenuActionId) => void>(() => {});
  // Updated after commit so the menu only ever sees committed route state.
  useLayoutEffect(() => {
    appActionRef.current = (id) => {
      if (id === "settings") openSettings();
      else if (id === "new-tab")
        guarded(() =>
          showTerminalTab(useTerminalStore.getState().addEmptyTab()),
        );
      else if (
        id === "close-tab" &&
        location.pathname === "/terminal" &&
        // Never close a live session hidden behind a dialog.
        !isModalOpen()
      ) {
        guarded(() => {
          const next = useTerminalStore.getState().closeActivePane();
          if (next) showTerminalTab(next);
          else {
            setActiveView("vault");
            navigate("/hosts");
          }
        });
      }
      // "quick-connect" is handled by QuickConnect itself.
    };
  });
  useEffect(() => listenAppActions((id) => appActionRef.current(id)), []);

  const { handleDragStart, handleDragOver, handleDragEnd } = useLayoutDragDrop({
    setActiveView,
  });

  const handlePresetFormSubmit = async (name: string) => {
    if (presetTargetTabId) {
      const tab = useTerminalStore
        .getState()
        .tabs.find((t) => t.id === presetTargetTabId);
      if (tab) {
        const created = await useTabGroupStore
          .getState()
          .createTabGroup(
            name,
            serializePresetRoot(tab.root),
            currentVaultId || undefined,
          );
        if (!created)
          throw new Error(
            useTabGroupStore.getState().error ?? "Could not save preset",
          );
        useTerminalStore
          .getState()
          .setPresetForTab(presetTargetTabId, created.id, created.name);
        return;
      }
    }
    throw new Error("Tab is no longer available");
  };

  return (
    <DragDropProvider
      sensors={(defaults) => [
        ...defaults.filter(
          (sensor) => sensor !== PointerSensor && sensor !== KeyboardSensor,
        ),
        PointerSensor.configure({
          activationConstraints: (event) => {
            if (event.pointerType === "touch") {
              return [
                new PointerActivationConstraints.Delay({
                  value: 250,
                  tolerance: 5,
                }),
              ];
            }
            return [new PointerActivationConstraints.Distance({ value: 5 })];
          },
        }),
      ]}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
    >
      <div className="min-h-screen bg-dark-950">
        <Header
          activeView={activeView}
          setActiveView={setActiveView}
          sidebarOpen={sidebarOpen}
          setSidebarOpen={setSidebarOpen}
          onOpenSettings={openSettings}
          onSaveWorkspace={() => {
            const currentTabs = useTerminalStore.getState().tabs;
            const payload = serializeWorkspaceLayout(currentTabs);
            if (payload.tabs.length === 0) return;
            workspaceModal.show();
          }}
          onSavePreset={(tabId) => {
            setPresetTargetTabId(tabId);
            presetModal.show();
          }}
          onSavePresetChanges={(tabId) => {
            void useTerminalStore
              .getState()
              .saveCurrentPreset(tabId)
              .then(
                () => toast.success("Preset saved"),
                (error) =>
                  toast.error(
                    error instanceof Error ? error.message : String(error),
                  ),
              );
          }}
        />

        {isVaultPage && (
          <AppSidebar
            isOpen={sidebarOpen}
            isMobile={isMobile}
            onClose={() => setSidebarOpen(false)}
            onOpenSettings={openSettings}
          />
        )}

        {isVaultPage && isMobile && sidebarOpen && (
          <button
            type="button"
            aria-label="Close sidebar"
            className="fixed bottom-0 left-0 right-0 z-30 top-[var(--toolbar-height)] bg-black/50 lg:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}

        <main
          className={`pt-[var(--toolbar-height)] h-screen flex flex-col ${
            isVaultPage ? "lg:ml-56" : ""
          } ${isVaultPage && isMobile && sidebarOpen ? "ml-56" : ""}`}
        >
          <Outlet />
        </main>

        {/* Before the other dialogs, so one opened over Settings paints above it. */}
        {settingsModal.open && (
          <Modal
            bare
            ariaLabel="Settings"
            maxWidth="max-w-5xl"
            onClose={settingsModal.hide}
          >
            <SettingsView onClose={settingsModal.hide} />
          </Modal>
        )}
        {workspaceModal.open && (
          <WorkspaceForm
            title="Save Workspace"
            submitLabel="Save"
            onSubmit={(name) =>
              useTerminalStore
                .getState()
                .saveAsNewWorkspace(name, currentVaultId || undefined)
            }
            onClose={() => workspaceModal.hide()}
          />
        )}

        {presetModal.open && (
          <WorkspaceForm
            title="Save Quick Preset"
            submitLabel="Save"
            initialName=""
            onSubmit={handlePresetFormSubmit}
            onClose={() => {
              presetModal.hide();
              setPresetTargetTabId(null);
            }}
          />
        )}
      </div>
      <UnsavedChangesDialog />
      {/* Opened with Ctrl/Cmd+K from any view; no on-screen trigger. */}
      <CommandPalette
        onNavigate={(path) => guarded(() => navigate(path))}
        onConnect={(host) =>
          guarded(() =>
            showTerminalTab(
              useTerminalStore.getState().openConnection(host.id, host.name, {
                hostAddress: host.address,
                hostPort: host.port ?? undefined,
                hostUsername: host.username,
                authType: host.authType,
                keyId: host.keyId ?? undefined,
              }),
            ),
          )
        }
        onConnectLocal={(shell) =>
          guarded(() =>
            showTerminalTab(
              useTerminalStore
                .getState()
                .openConnection(`local_${Date.now()}`, "Local", {
                  connectionType: "local",
                  shell,
                }),
            ),
          )
        }
      />
    </DragDropProvider>
  );
}
