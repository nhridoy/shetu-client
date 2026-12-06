import { zodResolver } from "@hookform/resolvers/zod";
import {
  ArrowsLeftRightIcon,
  GlobeIcon,
  KeyIcon,
  PlayIcon,
  SlidersHorizontalIcon,
  TerminalWindowIcon,
} from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import SidePanel from "@/components/common/SidePanel";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { FormBase } from "@/components/ui/forms/FormBase";
import { FormInput } from "@/components/ui/forms/FormInput";
import { FormSelect } from "@/components/ui/forms/FormSelect";
import Input from "@/components/ui/Input";
import { getDeviceId } from "@/lib/common/device";
import { deriveAuthType, loadedCredentials } from "@/lib/hosts/credentials";
import {
  fetchInheritedDefaults,
  type InheritedDefaults,
} from "@/lib/hosts/inherited";
import { portLine } from "@/lib/hosts/inheritedLabels";
import {
  type HostFormValues,
  hostFormDefaultValues,
  hostFormSchema,
  isBlank,
  jumpChainFromForm,
  proxyFromForm,
} from "@/lib/schema/hosts/hostFormSchema";
import { parseTags } from "@/lib/snippets/parseTags";
import { recordAgentForwarding } from "@/lib/terminal/agentForwarding";
import {
  rememberSerialPort,
  type SerialPortView,
  serialPortChoice,
} from "@/lib/terminal/serialPortAsk";
import {
  type HostProtocol,
  type HostProxy,
  hostProtocol,
  type SerialSettings,
  type Startup,
  useHostStore,
} from "@/stores/hosts/hostStore";
import { useKeyStore } from "@/stores/keys/keyStore";
import { useSnippetStore } from "@/stores/snippets/snippetStore";
import { useUnsavedChanges } from "@/stores/ui/unsavedChangesStore";
import { useVaultStore } from "@/stores/vault/vaultStore";
import ConnectionOptionsFields, {
  EnvAddButton,
  useEnvArray,
} from "./ConnectionOptionsFields";
import CredentialsFields from "./CredentialsFields";
import { JumpHostsField } from "./JumpChainEditor";
import { ProxyField } from "./ProxyField";
import { useCardSummaries } from "./useCardSummaries";

export interface HostData {
  id: string;
  name: string;
  address: string;
  port: number | null;
  username: string;
  authType: "inherit" | "password" | "key" | "both" | "none" | "identity";
  identityId?: string | null;
  password?: string;
  keyId?: string | null;
  jumpChain?: string[] | null;
  proxy?: HostProxy;
  color?: string;
  groupId?: string;
  tags?: string[];
  keepaliveSecs?: number | null;
  forwardAgent?: boolean | null;
  env?: { name: string; value: string }[];
  startup?: Startup;
  protocol?: HostProtocol;
  serial?: SerialSettings;
}

interface HostFormProps {
  host?: HostData;
  defaultGroupId?: string;
  onClose: () => void;
}

function startupFromForm(data: HostFormValues): HostData["startup"] {
  if (data.startupMode === "inherit") return null;
  if (data.startupMode === "snippet" && data.startupSnippetId)
    return { snippetId: data.startupSnippetId };
  const command = data.startupCommand?.trim();
  if (data.startupMode === "command" && command) return { command };
  return { none: true };
}

const FORWARD = { inherit: null, on: true, off: false } as const;

const CREDENTIAL_FIELDS = ["password", "keyId", "identityId"] as const;

const BAUDS = [
  1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600,
];
const option = (v: string) => ({
  value: v,
  label: v.charAt(0).toUpperCase() + v.slice(1),
});

const PROTOCOLS: { value: HostProtocol; label: string }[] = [
  { value: "ssh", label: "SSH" },
  { value: "telnet", label: "Telnet" },
  { value: "serial", label: "Serial" },
];
const DEFAULT_PORTS: Partial<Record<string, number>> = { ssh: 22, telnet: 23 };

/** The group whose jump chain or proxy a Telnet host can't use. */
function telnetRouteGroup(
  i: InheritedDefaults | undefined,
): string | undefined {
  if (i?.jumpChainFrom && i.jumpChain?.length) return i.jumpChainFrom;
  if (i?.proxyFrom && i.proxyId) return i.proxyFrom;
  return undefined;
}

/** The proxy the host would use from its groups. */
function inheritedProxyLine(i: InheritedDefaults | undefined): string {
  if (!i?.proxyFrom) return "No group sets a proxy";
  const name = i.proxyId ? (i.proxyName ?? "missing proxy") : "no proxy";
  return `From group "${i.proxyFrom}": ${name}`;
}

/** What the host inherits; a chain through this host stops before it. */
function inheritedJumpLine(
  i: InheritedDefaults | undefined,
  names: Map<string, string>,
  hostId: string | undefined,
): string {
  if (!i?.jumpChain || !i.jumpChainFrom)
    return "No group sets jump hosts — connects directly";
  const at = hostId ? i.jumpChain.indexOf(hostId) : -1;
  const ids = at >= 0 ? i.jumpChain.slice(0, at) : i.jumpChain;
  const route = ids.length
    ? ids.map((id) => names.get(id) ?? "missing host").join(" → ")
    : "no jump host";
  return `From group "${i.jumpChainFrom}": ${route}`;
}

export default function HostForm({
  host,
  defaultGroupId,
  onClose,
}: HostFormProps) {
  const { createHost, updateHost, groups, hosts } = useHostStore();
  const { currentVaultId } = useVaultStore();
  const fetchSnippets = useSnippetStore((s) => s.fetchSnippets);
  const fetchKeys = useKeyStore((s) => s.fetchKeys);
  const [isPending, startTransition] = useTransition();
  useEffect(() => {
    fetchKeys(currentVaultId ?? undefined);
  }, [fetchKeys, currentVaultId]);

  useEffect(() => {
    fetchSnippets(currentVaultId ?? undefined);
  }, [fetchSnippets, currentVaultId]);

  const [inherited, setInherited] = useState<InheritedDefaults>();
  const initialGroupId = host?.groupId || defaultGroupId || "";
  const isNew = !host;
  const {
    control,
    handleSubmit,
    watch,
    reset,
    resetField,
    setValue,
    getValues,
    formState: { isDirty, dirtyFields },
  } = useForm<HostFormValues>({
    resolver: zodResolver(hostFormSchema),
    defaultValues: {
      protocol: host ? hostProtocol(host) : hostFormDefaultValues.protocol,
      name: host?.name || hostFormDefaultValues.name,
      address: host?.address || hostFormDefaultValues.address,
      port: host?.port ?? hostFormDefaultValues.port,
      username: host?.username || hostFormDefaultValues.username,
      authType: host?.authType ?? "",
      ...loadedCredentials(host?.authType, host ?? {}),
      jumpMode: host
        ? host.jumpChain == null
          ? "inherit"
          : host.jumpChain.length
            ? "custom"
            : "none"
        : // Inherit even without a group: [] would opt out of a group chain set later.
          "inherit",
      jumpChain: host?.jumpChain ?? [],
      proxyMode: !host?.proxy
        ? "inherit"
        : "none" in host.proxy
          ? "none"
          : "saved",
      proxyId: host?.proxy && "id" in host.proxy ? host.proxy.id : "",
      color: host?.color || hostFormDefaultValues.color,
      groupId: initialGroupId,
      tags: host?.tags ? parseTags(host.tags) : hostFormDefaultValues.tags,
      keepaliveSecs: host?.keepaliveSecs ?? "",
      forwardAgentMode: host
        ? host.forwardAgent == null
          ? "inherit"
          : host.forwardAgent
            ? "on"
            : "off"
        : initialGroupId
          ? "inherit"
          : "off",
      env: host?.env ?? [],
      startupMode: !host
        ? initialGroupId
          ? "inherit"
          : "none"
        : !host.startup
          ? "inherit"
          : "none" in host.startup
            ? "none"
            : "snippetId" in host.startup
              ? "snippet"
              : "command",
      startupSnippetId:
        host?.startup && "snippetId" in host.startup
          ? host.startup.snippetId
          : "",
      startupCommand:
        host?.startup && "command" in host.startup ? host.startup.command : "",
      serialPath: host?.serial?.path ?? "",
      serialBaud: host?.serial?.baud ?? "",
      serialDataBits: String(
        host?.serial?.dataBits ?? 8,
      ) as HostFormValues["serialDataBits"],
      serialParity: host?.serial?.parity ?? "none",
      serialStopBits: String(
        host?.serial?.stopBits ?? 1,
      ) as HostFormValues["serialStopBits"],
      serialFlow: host?.serial?.flow ?? "none",
    },
  });
  const groupId = watch("groupId") ?? "";
  const protocol = watch("protocol");
  const ssh = protocol === "ssh";
  const savedParity = host?.serial?.parity;
  const [serialPorts, setSerialPorts] = useState<SerialPortView[]>([]);
  useEffect(() => {
    if (protocol !== "serial") return;
    let stale = false;
    invoke<SerialPortView[] | undefined>("serial_ports").then(
      (ports) => {
        if (!stale) setSerialPorts(ports ?? []);
      },
      () => {},
    );
    return () => {
      stale = true;
    };
  }, [protocol]);

  // Fields the user picked themselves; group changes never overwrite them.
  const userSet = useRef(new Set<string>());
  useEffect(() => {
    const sub = watch((_, { name, type }) => {
      if (type === "change" && name) userSet.current.add(name);
    });
    return () => sub.unsubscribe();
  }, [watch]);

  useEffect(() => {
    let stale = false;
    // Drop the previous group's values until the new ones arrive.
    setInherited(undefined);
    const apply = (d: InheritedDefaults | undefined) => {
      if (!stale) setInherited(d);
    };
    // Untouched mode defaults follow the group right away, not after the lookup,
    // so a save before it resolves doesn't store explicit none/off.
    if (isNew) {
      const defaults = {
        startupMode: groupId ? "inherit" : "none",
        forwardAgentMode: groupId ? "inherit" : "off",
      } as const;
      // resetField moves the baseline too, so these defaults never count as edits.
      for (const [name, value] of Object.entries(defaults))
        if (!userSet.current.has(name))
          resetField(name as keyof typeof defaults, { defaultValue: value });
    }
    if (groupId && currentVaultId)
      fetchInheritedDefaults(groupId, currentVaultId).then(apply, () =>
        apply(undefined),
      );
    else apply(undefined);
    return () => {
      stale = true;
    };
  }, [groupId, currentVaultId, isNew, resetField]);

  // The group list holds names only; a group's jump chain is in its encrypted payload.
  const [routingGroups, setRoutingGroups] = useState<string[]>([]);
  const hostNames = new Map(hosts.map((h) => [h.id, h.name]));
  // Switching an SSH host away breaks what routes through it or forwards over it.
  const editedId = host?.id;
  const leavingSsh = !!host && hostProtocol(host) === "ssh" && !ssh;
  const jumpUsers =
    leavingSsh && editedId
      ? [
          ...hosts
            .filter((h) => h.id !== editedId && h.jumpChain?.includes(editedId))
            .map((h) => h.name),
          ...routingGroups.map((name) => `group "${name}"`),
        ]
      : [];
  useEffect(() => {
    const id = editedId;
    if (!leavingSsh || !id) return;
    let stale = false;
    const { getDecryptedGroup } = useHostStore.getState();
    Promise.all(
      groups.map((g) => getDecryptedGroup(g.id).catch(() => null)),
    ).then((full) => {
      if (!stale)
        setRoutingGroups(
          full.flatMap((g) => (g?.jumpChain?.includes(id) ? [g.name] : [])),
        );
    });
    return () => {
      stale = true;
    };
  }, [leavingSsh, editedId, groups]);
  const [forwardCount, setForwardCount] = useState(0);
  useEffect(() => {
    if (!leavingSsh || !editedId) return;
    let stale = false;
    getDeviceId()
      .then((deviceId) =>
        invoke<unknown[] | undefined>("list_port_forwards", {
          deviceId,
          hostId: editedId,
        }),
      )
      .then(
        (views) => {
          if (!stale) setForwardCount(views?.length ?? 0);
        },
        () => {},
      );
    return () => {
      stale = true;
    };
  }, [leavingSsh, editedId]);
  const routeGroup =
    protocol === "telnet" ? telnetRouteGroup(inherited) : undefined;

  const jumpCandidates = hosts
    .filter(
      (h) =>
        h.vaultId === currentVaultId &&
        h.id !== host?.id &&
        hostProtocol(h) === "ssh",
    )
    .map((h) => ({ id: h.id, name: h.name }));

  const colors = [
    "#64748b",
    "#ef4444",
    "#f59e0b",
    "#22c55e",
    "#3b82f6",
    "#8b5cf6",
    "#ec4899",
    "#06b6d4",
  ];

  const handleHostSubmit = async (data: HostFormValues) => {
    const isSerial = data.protocol === "serial";
    const address = isSerial ? data.serialPath : data.address;
    const common = {
      name: data.name || address,
      address,
      port: isBlank(data.port) ? null : Number(data.port),
      username: data.username,
      color: data.color,
      groupId: data.groupId || null,
      vaultId: currentVaultId || undefined,
      tags: data.tags
        ? data.tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : [],
    };
    const isSsh = data.protocol === "ssh";
    const forwardAgent = isSsh ? FORWARD[data.forwardAgentMode] : undefined;
    const authType = isSsh
      ? (deriveAuthType(data, {
          mode: "host",
          groupId: data.groupId,
          stored: data.authType,
          touched: CREDENTIAL_FIELDS.some((f) => dirtyFields[f]),
        }) as HostData["authType"])
      : data.password
        ? "password"
        : "none";
    const hostData = isSsh
      ? {
          ...common,
          protocol: "ssh" as const,
          authType,
          identityId: authType === "identity" ? data.identityId : null,
          // Unused secrets are cleared, so a removed password or key really goes.
          keyId: authType === "key" || authType === "both" ? data.keyId : null,
          jumpChain: jumpChainFromForm(data),
          proxy: proxyFromForm(data),
          password:
            authType === "password" || authType === "both" ? data.password : "",
          keepaliveSecs: isBlank(data.keepaliveSecs)
            ? null
            : Number(data.keepaliveSecs),
          forwardAgent,
          env: data.env.filter((row) => row.name !== ""),
          startup: startupFromForm(data),
        }
      : {
          ...common,
          protocol: data.protocol,
          authType,
          keyId: null,
          password: data.password ?? "",
          ...(isSerial
            ? {
                port: null,
                serial: {
                  path: data.serialPath,
                  baud: isBlank(data.serialBaud)
                    ? 9600
                    : Number(data.serialBaud),
                  dataBits: Number(
                    data.serialDataBits,
                  ) as SerialSettings["dataBits"],
                  parity: data.serialParity,
                  stopBits: Number(
                    data.serialStopBits,
                  ) as SerialSettings["stopBits"],
                  flow: data.serialFlow,
                },
              }
            : {}),
        };

    // Allow is only ever recorded when the user turns "On" here; an inherited value is asked for at connect.
    const turnedOn = forwardAgent === true && host?.forwardAgent !== true;
    const inheritedLoaded = !!inherited || !data.groupId;
    const turnedOff =
      (forwardAgent === false && host?.forwardAgent !== false) ||
      (forwardAgent === null &&
        host?.forwardAgent === true &&
        inheritedLoaded &&
        !inherited?.forwardAgent);
    if (host) {
      if (!(await updateHost(host.id, hostData))) {
        toast.error(useHostStore.getState().error ?? "Couldn't save host");
        return;
      }
      if (turnedOn) await recordAgentForwarding(host.id, true);
      else if (turnedOff) await recordAgentForwarding(host.id, null);
      // This device's own port choice would otherwise keep overriding the edited Port.
      if (
        isSerial &&
        data.serialPath !== host.serial?.path &&
        (await serialPortChoice(host.id))
      )
        await rememberSerialPort(host.id, data.serialPath);
    } else {
      const created = await createHost(hostData);
      if (!created) {
        toast.error(useHostStore.getState().error ?? "Couldn't save host");
        return;
      }
      if (turnedOn) await recordAgentForwarding(created.id, true);
    }
    reset();
    onClose();
  };

  const onSubmit = async (data: HostFormValues) => {
    startTransition(async () => {
      await handleHostSubmit(data);
    });
  };

  const envArray = useEnvArray(control);
  const formId = useId();
  const summaries = useCardSummaries(control, inherited);
  return (
    <SidePanel
      title={host ? `Edit host · ${host.name}` : "New host"}
      open
      dirty={isDirty}
      onClose={onClose}
      footer={
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isPending}
            onClick={async () => {
              if (await useUnsavedChanges.getState().confirmLeave()) onClose();
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} size="sm" disabled={isPending}>
            {isPending ? "Saving..." : "Save"}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit(onSubmit)}>
        <div className="space-y-3 p-4">
          <SidePanel.Card icon={<GlobeIcon />} title="Address">
            <fieldset>
              <legend className="mb-2 block text-sm font-medium leading-none text-dark-300">
                Protocol
              </legend>
              <Controller
                name="protocol"
                control={control}
                render={({ field }) => (
                  <div className="flex gap-1">
                    {PROTOCOLS.map((p) => (
                      <button
                        key={p.value}
                        type="button"
                        aria-pressed={field.value === p.value}
                        onClick={() => {
                          // An SSH password is never sent over Telnet unless typed again.
                          if (field.value === "ssh" && p.value !== "ssh") {
                            setValue("password", "", { shouldDirty: true });
                            // Hidden and never saved for Telnet/Serial; a bad value mustn't block saving.
                            setValue("keepaliveSecs", "");
                            setValue("env", []);
                          }
                          // The old protocol's own port (22, 23) would dial the wrong service.
                          const oldDefault = DEFAULT_PORTS[field.value];
                          if (
                            field.value !== p.value &&
                            oldDefault &&
                            String(getValues("port")) === String(oldDefault)
                          )
                            setValue("port", "", { shouldDirty: true });
                          field.onChange(p.value);
                        }}
                        className={`h-7 px-3 rounded-md border text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                          field.value === p.value
                            ? "border-primary-500 bg-primary-500/15 text-white"
                            : "cursor-pointer border-dark-700 bg-dark-900 text-dark-300 hover:text-white"
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                )}
              />
            </fieldset>
            <FormInput
              name="name"
              label="Name"
              control={control}
              placeholder="My Server"
            />

            {protocol === "serial" ? (
              <>
                <FormBase
                  name="serialPath"
                  label="Port"
                  control={control}
                  required
                >
                  {({ placeholder: _p, ...field }) => (
                    <Input
                      {...field}
                      list={`${formId}-ports`}
                      autoComplete="off"
                      placeholder="/dev/ttyUSB0 or COM3"
                    />
                  )}
                </FormBase>
                <datalist id={`${formId}-ports`}>
                  {serialPorts.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.description ?? p.path}
                    </option>
                  ))}
                </datalist>
                <FormBase name="serialBaud" label="Baud" control={control}>
                  {({ placeholder: _p, ...field }) => (
                    <Input
                      {...field}
                      value={field.value ?? ""}
                      type="number"
                      list={`${formId}-bauds`}
                      placeholder="9600"
                    />
                  )}
                </FormBase>
                <datalist id={`${formId}-bauds`}>
                  {BAUDS.map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
                <p className="text-sm font-medium text-dark-300">Advanced</p>
                <div className="grid grid-cols-4 gap-2">
                  <FormSelect
                    name="serialDataBits"
                    label="Data bits"
                    control={control}
                    options={["5", "6", "7", "8"].map((v) => ({
                      value: v,
                      label: v,
                    }))}
                  />
                  <FormSelect
                    name="serialParity"
                    label="Parity"
                    control={control}
                    // serialport can't open mark/space; kept only so a saved one isn't lost.
                    options={["none", "even", "odd"]
                      .concat(
                        savedParity === "mark" || savedParity === "space"
                          ? [savedParity]
                          : [],
                      )
                      .map(option)}
                  />
                  <FormSelect
                    name="serialStopBits"
                    label="Stop bits"
                    control={control}
                    options={["1", "2"].map((v) => ({ value: v, label: v }))}
                  />
                  <FormSelect
                    name="serialFlow"
                    label="Flow control"
                    control={control}
                    options={["none", "software", "hardware"].map(option)}
                  />
                </div>
              </>
            ) : (
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <FormInput
                    name="address"
                    label="Address"
                    control={control}
                    placeholder="192.168.1.100 or hostname"
                    required
                  />
                </div>
                <div>
                  <FormInput
                    name="port"
                    label="Port"
                    control={control}
                    type="number"
                    placeholder={ssh ? portLine(inherited) : "23"}
                  />
                </div>
              </div>
            )}
            {protocol === "telnet" && (
              <>
                <FormInput
                  name="username"
                  label="Username"
                  control={control}
                  placeholder="Typed at the login prompt"
                />
                <FormInput
                  name="password"
                  label="Password"
                  control={control}
                  type="password"
                  placeholder="Typed at the password prompt"
                />
                <p className="text-xs text-amber-400">
                  Telnet sends your username, password and everything you type
                  unencrypted.
                </p>
                {routeGroup && (
                  <p role="alert" className="text-xs text-red-400">
                    Telnet can't go through a jump host or proxy (set by group "
                    {routeGroup}")
                  </p>
                )}
              </>
            )}
          </SidePanel.Card>
          <SidePanel.Card icon={<SlidersHorizontalIcon />} title="General">
            {!defaultGroupId && (
              <FormSelect
                name="groupId"
                label="Group"
                control={control}
                options={[
                  { value: "", label: "No Group" },
                  ...groups.map((g) => ({ value: g.id, label: g.name })),
                ]}
              />
            )}

            <fieldset>
              <legend className="mb-2 block text-sm font-medium leading-none text-dark-300">
                Color
              </legend>
              <Controller
                name="color"
                control={control}
                render={({ field }) => (
                  <div className="flex gap-2">
                    {colors.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => field.onChange(c)}
                        className={`cursor-pointer w-8 h-8 rounded-full ${
                          field.value === c
                            ? "ring-2 ring-white ring-offset-2 ring-offset-dark-800"
                            : ""
                        }`}
                        style={{ backgroundColor: c }}
                      />
                    ))}
                  </div>
                )}
              />
            </fieldset>

            <FormInput
              name="tags"
              label="Tags"
              control={control}
              placeholder="production, web (comma-separated)"
            />
          </SidePanel.Card>
          {ssh && (
            <>
              <SidePanel.Card
                icon={<KeyIcon />}
                title="Credentials"
                summary={summaries.credentials}
              >
                <CredentialsFields
                  control={control}
                  mode="host"
                  inherited={inherited}
                  resetField={resetField}
                />
              </SidePanel.Card>
              <SidePanel.Card
                icon={<ArrowsLeftRightIcon />}
                title="Connection"
                summary={summaries.connection}
              >
                <JumpHostsField
                  control={control}
                  inheritLabel="From group"
                  inheritedLine={inheritedJumpLine(
                    inherited,
                    hostNames,
                    host?.id,
                  )}
                  candidates={jumpCandidates}
                  target="this host"
                />
                <ProxyField
                  control={control}
                  inheritLabel="From group"
                  inheritedLine={inheritedProxyLine(inherited)}
                  vaultId={currentVaultId}
                />

                <ConnectionOptionsFields
                  control={control}
                  mode="host"
                  inherited={inherited}
                  part="connection"
                />
              </SidePanel.Card>
              <SidePanel.Card
                icon={<PlayIcon />}
                title="On connect"
                summary={summaries.startup}
              >
                <ConnectionOptionsFields
                  control={control}
                  mode="host"
                  inherited={inherited}
                  part="startup"
                />
              </SidePanel.Card>
              <SidePanel.Card
                icon={<TerminalWindowIcon />}
                title="Environment"
                action={<EnvAddButton envArray={envArray} />}
                summary={summaries.env}
              >
                <ConnectionOptionsFields
                  control={control}
                  mode="host"
                  inherited={inherited}
                  part="env"
                  envArray={envArray}
                />
              </SidePanel.Card>
            </>
          )}
          {leavingSsh && (jumpUsers.length > 0 || forwardCount > 0) && (
            <Alert variant="error">
              {jumpUsers.length > 0 && (
                <p>
                  Other hosts use this as a jump host: {jumpUsers.join(", ")}.
                </p>
              )}
              {forwardCount > 0 && (
                <p>It has {forwardCount} saved port forward(s).</p>
              )}
              <p>They stop working once it isn't an SSH host.</p>
            </Alert>
          )}
        </div>
      </form>
    </SidePanel>
  );
}
