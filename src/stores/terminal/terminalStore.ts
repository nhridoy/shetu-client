import { create } from "zustand";
import {
  countLeaves as countLeavesUtil,
  type DropSide,
  findAllLeaves,
  findFirstLeafId,
  findLeaf as findLeafUtil,
  recomputeSizes as recomputeSizesUtil,
  removeNode,
  replaceNode,
  sideToDirection,
  sourceFirstFromSide,
} from "@/lib/common/treeUtils";
import { useHostStore } from "@/stores/hosts/hostStore";
import { useTabGroupStore } from "@/stores/sessions/tabGroupStore";
import { useWorkspaceStore } from "@/stores/workspaces/workspaceStore";

type ConnectionStatus =
  | "connected"
  | "connecting"
  | "disconnected"
  | "error"
  | "reconnecting"
  | "failed";

export interface ReconnectState {
  attempt: number;
  maxAttempts: number;
  countdown: number;
}

export interface LeafNode {
  type: "leaf";
  id: string;
  hostId?: string;
  /** The saved host a "Missing host" pane stands for, so saving keeps it for later. */
  missingHost?: { id: string; name: string; title: string };
  hostName: string;
  hostAddress?: string;
  hostPort?: number;
  hostUsername?: string;
  authType?: "inherit" | "password" | "key" | "both" | "none" | "identity";
  keyId?: string;
  connectionType?: "ssh" | "local" | "telnet" | "serial";
  shell?: string;
  /** Restored from a saved session or workspace: connects without asking questions. */
  automatic?: boolean;
  title: string;
  connectionStatus: ConnectionStatus;
  reconnect: ReconnectState | null;
  lastConnected?: string;
  size: number;
}

export interface SplitNode {
  type: "split";
  id: string;
  direction: "horizontal" | "vertical";
  children: PaneNode[];
  size: number;
}

export type PaneNode = LeafNode | SplitNode;

export interface WorkspaceLayout {
  tabs: Array<{
    title: string;
    root: PaneNode;
  }>;
}

export interface TerminalTab {
  id: string;
  root: PaneNode;
  activePaneId: string | null;
  focusedPaneId: string | null;
  isActive: boolean;
  title: string;
  activePresetId: string | null;
  activePresetName: string | null;
  savedPresetSnapshot: string;
  presetDirty: boolean;
  /** Input typed in one pane also goes to the tab's other connected panes. */
  broadcast?: boolean;
  /** Panes that receive broadcast input; one that connects later joins at the next line. */
  broadcastReady?: string[];
}

export const findLeaf = findLeafUtil;

/** Panes that also receive input typed in `sourcePaneId` (empty unless the tab broadcasts). */
export function broadcastTargets(
  tab: TerminalTab,
  sourcePaneId: string,
): string[] {
  if (!tab.broadcast) return [];
  return connectedPanes(tab).filter(
    (id) => id !== sourcePaneId && tab.broadcastReady?.includes(id),
  );
}

function connectedPanes(tab: TerminalTab): string[] {
  return findAllLeaves(tab.root)
    .filter((l) => l.connectionStatus === "connected")
    .map((l) => l.id);
}

export function computeTabSnapshot(root: PaneNode): string {
  return JSON.stringify(serializePresetRoot(root));
}

export function serializePresetRoot(node: PaneNode): PaneNode {
  if (node.type === "split") {
    return {
      type: "split",
      id: node.id,
      direction: node.direction,
      size: node.size,
      children: node.children.map(serializePresetRoot),
    };
  }
  return {
    type: "leaf",
    id: node.id,
    hostId: node.hostId ?? node.missingHost?.id,
    hostName: node.missingHost?.name ?? node.hostName,
    connectionType: node.connectionType,
    shell: node.connectionType === "local" ? node.shell : undefined,
    title: node.missingHost?.title ?? node.title,
    connectionStatus: "disconnected",
    reconnect: null,
    size: node.size,
  };
}

function restoreSavedPane(
  node: PaneNode,
  availableHostIds: Set<string>,
): PaneNode {
  if (node.type === "split") {
    return {
      ...node,
      id: nextPaneId(),
      children: node.children.map((child) =>
        restoreSavedPane(child, availableHostIds),
      ),
    };
  }
  const saved = serializePresetRoot(node) as LeafNode;
  const missing =
    saved.hostId &&
    saved.connectionType !== "local" &&
    !availableHostIds.has(saved.hostId);
  return missing
    ? {
        ...saved,
        id: nextPaneId(),
        hostId: undefined,
        missingHost: {
          id: saved.hostId as string,
          name: saved.hostName,
          title: saved.title,
        },
        hostName: `Missing host: ${saved.hostName || saved.hostId}`,
        title: `Missing host: ${saved.hostName || saved.hostId}`,
      }
    : { ...saved, id: nextPaneId(), automatic: true };
}

export function serializeWorkspaceLayout(tabs: TerminalTab[]): {
  tabs: Array<{ title: string; root: PaneNode }>;
  hostIds: string[];
} {
  const hostIds = new Set<string>();
  for (const tab of tabs) {
    collectHostIds(tab.root, hostIds);
  }
  return {
    tabs: tabs.map((t) => ({
      title: t.title,
      root: serializePresetRoot(t.root),
    })),
    hostIds: [...hostIds],
  };
}

function canonicalPane(node: PaneNode): Record<string, unknown> {
  if (node.type === "split") {
    return {
      type: "split",
      direction: node.direction,
      size: node.size,
      children: node.children.map(canonicalPane),
    };
  }
  return {
    type: "leaf",
    hostId: node.hostId,
    hostName: node.hostName,
    connectionType: node.connectionType,
    shell: node.connectionType === "local" ? node.shell : undefined,
    title: node.title,
    size: node.size,
  };
}

export function workspaceLayoutSnapshot(tabs: TerminalTab[]): string {
  return JSON.stringify(
    tabs.map((tab) => ({ title: tab.title, root: canonicalPane(tab.root) })),
  );
}

function collectHostIds(node: PaneNode, out: Set<string>) {
  if (node.type === "leaf") {
    if (node.hostId) out.add(node.hostId);
  } else {
    for (const child of node.children) collectHostIds(child, out);
  }
}

interface ConnectOptions {
  hostAddress?: string;
  hostPort?: number;
  hostUsername?: string;
  authType?: "inherit" | "password" | "key" | "both" | "none" | "identity";
  keyId?: string;
  connectionType?: "ssh" | "local" | "telnet" | "serial";
  shell?: string;
}

interface TerminalState {
  tabs: TerminalTab[];
  activeTabId: string | null;
  activeWorkspaceId: string | null;
  activeWorkspaceName: string | null;
  isDirty: boolean;
  savedSnapshot: string;

  addTab: (hostId: string, hostName: string, options?: ConnectOptions) => void;
  addEmptyTab: () => string;
  /** Connects in the active pane if it is empty, else in a new tab. Returns the tab id. */
  openConnection: (
    hostId: string,
    hostName: string,
    options?: ConnectOptions,
  ) => string;
  connectPane: (
    tabId: string,
    paneId: string,
    hostId: string,
    hostName: string,
    options?: ConnectOptions,
  ) => void;
  connectActivePane: (
    tabId: string,
    hostId: string,
    hostName: string,
    options?: ConnectOptions,
  ) => void;
  splitPane: (
    tabId: string,
    paneId: string,
    direction: "horizontal" | "vertical",
  ) => string;
  removePane: (tabId: string, paneId: string) => void;
  /** Closes the active tab's active pane (the tab too, if it was the last pane). Returns the new active tab id. */
  closeActivePane: () => string | null;
  setActivePane: (tabId: string, paneId: string) => void;
  toggleBroadcast: (tabId: string) => void;
  /** Lets panes that connected since the last line start receiving broadcast input. */
  syncBroadcastPanes: (tabId: string) => void;
  setFocusedPane: (tabId: string, paneId: string | null) => void;
  setActiveTab: (id: string) => void;
  updatePaneConnectionStatus: (
    tabId: string,
    paneId: string,
    status: ConnectionStatus,
  ) => void;
  updatePaneReconnectState: (
    tabId: string,
    paneId: string,
    reconnect: ReconnectState | null,
  ) => void;
  updatePaneTitle: (tabId: string, paneId: string, title: string) => void;
  setPaneSizes: (tabId: string, splitId: string, sizes: number[]) => void;
  removeTab: (id: string) => void;
  closeAllTabs: () => void;
  reorderTabs: (draggedId: string, targetId: string, before: boolean) => void;
  setTabOrder: (ids: string[]) => void;
  movePane: (
    tabId: string,
    sourcePaneId: string,
    targetPaneId: string,
    side: "left" | "right" | "top" | "bottom",
  ) => void;
  mergeTabIntoPane: (
    sourceTabId: string,
    targetTabId: string,
    targetPaneId: string,
    side: "left" | "right" | "top" | "bottom",
  ) => void;
  launchWorkspace: (
    layout: WorkspaceLayout,
    workspaceId?: string,
    workspaceName?: string,
  ) => void;
  restorePreset: (
    preset: { id?: string; name?: string; layout: string },
    tabId: string,
  ) => void;
  saveCurrentPreset: (tabId: string) => Promise<void>;
  setPresetForTab: (
    tabId: string,
    presetId: string,
    presetName: string,
  ) => void;
  saveCurrentWorkspace: () => Promise<void>;
  saveAsNewWorkspace: (name: string, vaultId?: string) => Promise<void>;
}

let tabCounter = 0;
let paneCounter = 0;
function nextTabId() {
  return `tab-${++tabCounter}-${Date.now()}`;
}
function nextPaneId() {
  return `pane-${++paneCounter}-${Date.now()}`;
}

function makeEmptyLeaf(): LeafNode {
  return {
    type: "leaf",
    id: nextPaneId(),
    hostName: "",
    title: "Empty",
    connectionStatus: "disconnected",
    reconnect: null,
    size: 100,
  };
}

function findTab(tabs: TerminalTab[], tabId: string): TerminalTab | undefined {
  return tabs.find((t) => t.id === tabId);
}

export const useTerminalStore = create<TerminalState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  activeWorkspaceId: null,
  activeWorkspaceName: null,
  isDirty: false,
  savedSnapshot: "",

  addTab: (hostId, hostName, options) => {
    const leaf: LeafNode = {
      type: "leaf",
      id: nextPaneId(),
      hostId,
      hostName,
      hostAddress: options?.hostAddress,
      hostPort: options?.hostPort,
      hostUsername: options?.hostUsername,
      authType: options?.authType,
      keyId: options?.keyId,
      connectionType: options?.connectionType,
      shell: options?.shell,
      title: hostName,
      connectionStatus: "connecting",
      reconnect: null,
      size: 100,
    };
    const tabId = nextTabId();
    const tab: TerminalTab = {
      id: tabId,
      root: leaf,
      activePaneId: leaf.id,
      focusedPaneId: null,
      isActive: true,
      title: hostName,
      activePresetId: null,
      activePresetName: null,
      savedPresetSnapshot: "",
      presetDirty: false,
    };
    set((s) => ({
      tabs: [...s.tabs.map((t) => ({ ...t, isActive: false })), tab],
      activeTabId: tabId,
    }));
  },

  addEmptyTab: () => {
    const leaf = makeEmptyLeaf();
    const tabId = nextTabId();
    const tab: TerminalTab = {
      id: tabId,
      root: leaf,
      activePaneId: leaf.id,
      focusedPaneId: null,
      isActive: true,
      title: "New Tab",
      activePresetId: null,
      activePresetName: null,
      savedPresetSnapshot: "",
      presetDirty: false,
    };
    set((s) => ({
      tabs: [...s.tabs.map((t) => ({ ...t, isActive: false })), tab],
      activeTabId: tabId,
    }));
    return tabId;
  },

  openConnection: (hostId, hostName, options) => {
    const { tabs, activeTabId } = get();
    const tab = activeTabId ? findTab(tabs, activeTabId) : undefined;
    const pane = tab?.activePaneId
      ? findLeafUtil(tab.root, tab.activePaneId)
      : null;
    if (tab && pane && !pane.hostId) {
      get().connectActivePane(tab.id, hostId, hostName, options);
      return tab.id;
    }
    get().addTab(hostId, hostName, options);
    return get().activeTabId as string;
  },

  connectPane: (tabId, paneId, hostId, hostName, options) => {
    set((s) => ({
      tabs: s.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const leaf = findLeafUtil(tab.root, paneId);
        if (!leaf) return tab;
        const updated: LeafNode = {
          ...leaf,
          hostId,
          hostName,
          hostAddress: options?.hostAddress,
          hostPort: options?.hostPort,
          hostUsername: options?.hostUsername,
          authType: options?.authType,
          keyId: options?.keyId,
          connectionType: options?.connectionType,
          shell: options?.shell,
          title: hostName,
          connectionStatus: "connecting",
          reconnect: null,
        };
        return {
          ...tab,
          root: replaceNode(tab.root, paneId, updated),
          title: countLeavesUtil(tab.root) === 1 ? hostName : tab.title,
        };
      }),
    }));
  },

  connectActivePane: (tabId, hostId, hostName, options) => {
    const { tabs } = get();
    const tab = findTab(tabs, tabId);
    if (!tab?.activePaneId) return;
    get().connectPane(tabId, tab.activePaneId, hostId, hostName, options);
  },

  splitPane: (tabId, paneId, direction) => {
    const newPaneId = nextPaneId();
    set((s) => ({
      tabs: s.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const leaf = findLeafUtil(tab.root, paneId);
        if (!leaf) return tab;
        const newLeaf: LeafNode = {
          type: "leaf",
          id: newPaneId,
          hostName: "",
          title: "Empty",
          connectionStatus: "disconnected",
          reconnect: null,
          size: 50,
        };
        const existingLeaf: LeafNode = { ...leaf, size: 50 };
        const split: SplitNode = {
          type: "split",
          id: nextPaneId(),
          direction,
          children: [existingLeaf, newLeaf],
          size: leaf.size,
        };
        return {
          ...tab,
          root: replaceNode(tab.root, paneId, split),
          activePaneId: newPaneId,
        };
      }),
      activeTabId: tabId,
    }));
    return newPaneId;
  },

  closeActivePane: () => {
    const { activeTabId, tabs } = get();
    const paneId = tabs.find((t) => t.id === activeTabId)?.activePaneId;
    if (!activeTabId || !paneId) return null;
    get().removePane(activeTabId, paneId);
    return get().activeTabId;
  },
  removePane: (tabId, paneId) => {
    set((s) => {
      const tab = findTab(s.tabs, tabId);
      if (!tab) return s;
      const newRoot = removeNode(tab.root, paneId);
      if (!newRoot) {
        const remaining = s.tabs.filter((t) => t.id !== tabId);
        return {
          tabs: remaining,
          activeTabId:
            s.activeTabId === tabId
              ? (remaining.at(-1)?.id ?? null)
              : s.activeTabId,
        };
      }
      const re = recomputeSizesUtil(newRoot);
      return {
        tabs: s.tabs.map((t) => {
          if (t.id !== tabId) return t;
          const fallbackActive = findFirstLeafId(re);
          return {
            ...t,
            root: re,
            activePaneId:
              t.activePaneId === paneId ? fallbackActive : t.activePaneId,
            focusedPaneId: t.focusedPaneId === paneId ? null : t.focusedPaneId,
          };
        }),
      };
    });
  },

  toggleBroadcast: (tabId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? { ...t, broadcast: !t.broadcast, broadcastReady: connectedPanes(t) }
          : t,
      ),
    })),

  syncBroadcastPanes: (tabId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId && t.broadcast
          ? { ...t, broadcastReady: connectedPanes(t) }
          : t,
      ),
    })),

  setActivePane: (tabId, paneId) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, activePaneId: paneId } : t,
      ),
      activeTabId: tabId,
    }));
  },

  setFocusedPane: (tabId, paneId) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, focusedPaneId: paneId } : t,
      ),
    }));
  },

  setActiveTab: (id) => {
    set((s) => ({
      tabs: s.tabs.map((t) => ({ ...t, isActive: t.id === id })),
      activeTabId: id,
    }));
  },

  updatePaneConnectionStatus: (tabId, paneId, status) => {
    set((s) => ({
      tabs: s.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const leaf = findLeafUtil(tab.root, paneId);
        if (!leaf) return tab;
        return {
          ...tab,
          root: replaceNode(tab.root, paneId, {
            ...leaf,
            connectionStatus: status,
          }),
          // A dropped connection missed input; it rejoins broadcast at the next line end.
          broadcastReady:
            status === "connected"
              ? tab.broadcastReady
              : tab.broadcastReady?.filter((id) => id !== paneId),
        };
      }),
    }));
  },

  updatePaneReconnectState: (tabId, paneId, reconnect) => {
    set((s) => ({
      tabs: s.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const leaf = findLeafUtil(tab.root, paneId);
        if (!leaf) return tab;
        return {
          ...tab,
          root: replaceNode(tab.root, paneId, {
            ...leaf,
            reconnect,
          }),
        };
      }),
    }));
  },

  updatePaneTitle: (tabId, paneId, title) => {
    set((s) => ({
      tabs: s.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const leaf = findLeafUtil(tab.root, paneId);
        if (!leaf) return tab;
        return {
          ...tab,
          root: replaceNode(tab.root, paneId, { ...leaf, title }),
        };
      }),
    }));
  },

  setPaneSizes: (tabId, splitId, sizes) => {
    set((s) => ({
      tabs: s.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        function apply(node: PaneNode): PaneNode {
          if (node.type === "leaf") return node;
          if (node.id === splitId) {
            return {
              ...node,
              children: node.children.map((c, i) => ({
                ...c,
                size: sizes[i] ?? c.size,
              })),
            };
          }
          return { ...node, children: node.children.map(apply) };
        }
        return { ...tab, root: apply(tab.root) };
      }),
    }));
  },

  removeTab: (id) => {
    set((s) => {
      const remaining = s.tabs.filter((t) => t.id !== id);
      return {
        tabs: remaining,
        activeTabId:
          s.activeTabId === id ? (remaining.at(-1)?.id ?? null) : s.activeTabId,
      };
    });
  },

  closeAllTabs: () => {
    set({ tabs: [], activeTabId: null });
  },

  reorderTabs: (draggedId, targetId, before) => {
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === draggedId);
      if (idx === -1) return s;
      const tab = s.tabs[idx];
      const rest = s.tabs.filter((t) => t.id !== draggedId);
      const targetIdx = rest.findIndex((t) => t.id === targetId);
      if (targetIdx === -1) return { tabs: [...rest, tab] };
      rest.splice(before ? targetIdx : targetIdx + 1, 0, tab);
      return { tabs: rest };
    });
  },

  setTabOrder: (ids) => {
    set((s) => {
      const map = new Map(s.tabs.map((t) => [t.id, t]));
      return {
        tabs: ids.map((id) => map.get(id)).filter((t): t is TerminalTab => !!t),
      };
    });
  },

  movePane: (tabId, sourcePaneId, targetPaneId, side) => {
    set((s) => ({
      tabs: s.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const sourceLeaf = findLeafUtil(tab.root, sourcePaneId);
        if (!sourceLeaf) return tab;
        const withoutSource = removeNode(tab.root, sourcePaneId);
        if (!withoutSource) return tab;
        const targetLeaf = findLeafUtil(withoutSource, targetPaneId);
        if (!targetLeaf) return tab;
        const direction = sideToDirection(side as DropSide);
        const sourceFirst = sourceFirstFromSide(side as DropSide);
        const newSplit: SplitNode = {
          type: "split",
          id: nextPaneId(),
          direction,
          children: sourceFirst
            ? [
                { ...sourceLeaf, size: 50 },
                { ...targetLeaf, size: 50 },
              ]
            : [
                { ...targetLeaf, size: 50 },
                { ...sourceLeaf, size: 50 },
              ],
          size: targetLeaf.size,
        };
        return {
          ...tab,
          root: replaceNode(withoutSource, targetPaneId, newSplit),
          activePaneId: sourceLeaf.id,
        };
      }),
    }));
  },

  mergeTabIntoPane: (sourceTabId, targetTabId, targetPaneId, side) => {
    set((s) => {
      const sourceTab = findTab(s.tabs, sourceTabId);
      const targetTab = findTab(s.tabs, targetTabId);
      if (!sourceTab || !targetTab) return s;
      const targetLeaf = findLeafUtil(targetTab.root, targetPaneId);
      if (!targetLeaf) return s;
      const direction = sideToDirection(side as DropSide);
      const sourceFirst = sourceFirstFromSide(side as DropSide);
      const newSplit: SplitNode = {
        type: "split",
        id: nextPaneId(),
        direction,
        children: sourceFirst
          ? [
              { ...sourceTab.root, size: 50 },
              { ...targetLeaf, size: 50 },
            ]
          : [
              { ...targetLeaf, size: 50 },
              { ...sourceTab.root, size: 50 },
            ],
        size: targetLeaf.size,
      };
      const remainingTabs = s.tabs.filter((t) => t.id !== sourceTabId);
      return {
        tabs: remainingTabs.map((t) =>
          t.id === targetTabId
            ? {
                ...t,
                root: replaceNode(t.root, targetPaneId, newSplit),
              }
            : t,
        ),
        activeTabId: targetTabId,
      };
    });
  },

  launchWorkspace: (layout, workspaceId, workspaceName) => {
    const availableHostIds = new Set(
      useHostStore.getState().hosts.map((host) => host.id),
    );
    const tabs: TerminalTab[] = layout.tabs.map((t, i) => {
      const tabId = nextTabId();
      const root = restoreSavedPane(t.root, availableHostIds);
      return {
        id: tabId,
        root,
        activePaneId: findFirstLeafId(root),
        focusedPaneId: null,
        isActive: i === layout.tabs.length - 1,
        title: t.title,
        activePresetId: null,
        activePresetName: null,
        savedPresetSnapshot: "",
        presetDirty: false,
      };
    });
    const activeTabId = tabs.at(-1)?.id ?? null;
    set({
      tabs,
      activeTabId,
      activeWorkspaceId: workspaceId ?? null,
      activeWorkspaceName: workspaceName ?? null,
      savedSnapshot: workspaceLayoutSnapshot(tabs),
      isDirty: false,
    });
  },

  restorePreset: (preset, tabId) => {
    let root: PaneNode;
    try {
      const availableHostIds = new Set(
        useHostStore.getState().hosts.map((host) => host.id),
      );
      root = restoreSavedPane(JSON.parse(preset.layout), availableHostIds);
    } catch {
      return;
    }
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t;
        return {
          ...t,
          root,
          activePaneId: findFirstLeafId(root),
          focusedPaneId: null,
          activePresetId: preset.id ?? null,
          activePresetName: preset.name ?? null,
          savedPresetSnapshot: computeTabSnapshot(root),
          presetDirty: false,
        };
      }),
    }));
  },

  saveCurrentPreset: async (tabId) => {
    const { tabs } = get();
    const tab = findTab(tabs, tabId);
    if (!tab?.activePresetId) return;
    const snapshot = computeTabSnapshot(tab.root);
    await useTabGroupStore
      .getState()
      .updateTabGroup(tab.activePresetId, serializePresetRoot(tab.root));
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? { ...t, savedPresetSnapshot: snapshot, presetDirty: false }
          : t,
      ),
    }));
  },

  setPresetForTab: (tabId, presetId, presetName) => {
    const tab = findTab(get().tabs, tabId);
    if (!tab) return;
    const snapshot = computeTabSnapshot(tab.root);
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              activePresetId: presetId,
              activePresetName: presetName,
              savedPresetSnapshot: snapshot,
              presetDirty: false,
            }
          : t,
      ),
    }));
  },

  saveCurrentWorkspace: async () => {
    const { tabs, activeWorkspaceId } = get();
    if (!activeWorkspaceId) return;
    const layout = serializeWorkspaceLayout(tabs);
    const snapshot = workspaceLayoutSnapshot(tabs);
    await useWorkspaceStore
      .getState()
      .updateWorkspace(activeWorkspaceId, layout);
    set({ savedSnapshot: snapshot, isDirty: false });
  },
  saveAsNewWorkspace: async (name, vaultId) => {
    const { tabs } = get();
    if (tabs.length === 0)
      throw new Error("Open a terminal tab before saving a workspace");
    const layout = serializeWorkspaceLayout(tabs);
    const snapshot = workspaceLayoutSnapshot(tabs);
    const created = await useWorkspaceStore
      .getState()
      .createWorkspace(name, layout, vaultId);
    if (!created)
      throw new Error(
        useWorkspaceStore.getState().error ?? "Could not save workspace",
      );
    set({
      savedSnapshot: snapshot,
      isDirty: false,
      activeWorkspaceId: created.id,
      activeWorkspaceName: created.name,
    });
  },
}));
