import { z } from "zod";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const envRowsSchema = z.array(
  z.object({
    name: z.string().refine((n) => n === "" || ENV_NAME.test(n), {
      error: "Use letters, digits and underscores; no leading digit",
    }),
    value: z.string(),
  }),
);

export const isBlank = (v: unknown) => v == null || String(v).trim() === "";

/** Number input value: a number, or a string from the field; empty means "not set". */
const numberField = z.union([z.number(), z.string()]).nullish();

export const portOk = (v: unknown) =>
  isBlank(v) ||
  (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 65535);
export const PORT_ERROR = "Port must be between 1 and 65535";

/** Empty = inherit/default, 0 = off, otherwise 5-600 seconds. */
export const keepaliveOk = (v: unknown) =>
  isBlank(v) ||
  Number(v) === 0 ||
  (Number.isInteger(Number(v)) && Number(v) >= 5 && Number(v) <= 600);
export const KEEPALIVE_ERROR = "Keepalive must be 0 (off) or 5-600 seconds";

/** Only the address is required. */
export const jumpModeSchema = z.enum(["inherit", "custom", "none"]);
export const jumpChainSchema = z.array(z.string()).max(8);
/** Custom needs at least one hop; an empty custom list would silently mean "none". */
export const jumpChainSet = (d: {
  jumpMode: string;
  jumpChain: string[];
}): boolean => d.jumpMode !== "custom" || d.jumpChain.length > 0;
/** null inherits, [] is "no jump host". */
export const jumpChainFromForm = (d: {
  jumpMode: "inherit" | "custom" | "none";
  jumpChain: string[];
}): string[] | null =>
  d.jumpMode === "custom" ? d.jumpChain : d.jumpMode === "none" ? [] : null;
export const proxyModeSchema = z.enum(["inherit", "none", "saved"]);
export const proxySet = (d: { proxyMode: string; proxyId: string }): boolean =>
  d.proxyMode !== "saved" || !!d.proxyId;
export const PROXY_ERROR = { error: "Choose a proxy", path: ["proxyId"] };
/** null inherits, `{ none: true }` is "no proxy". */
export const proxyFromForm = (d: {
  proxyMode: "inherit" | "none" | "saved";
  proxyId: string;
}): null | { none: true } | { id: string } =>
  d.proxyMode === "saved"
    ? { id: d.proxyId }
    : d.proxyMode === "none"
      ? { none: true }
      : null;
export const JUMP_CHAIN_ERROR = {
  error: "Add a jump host or choose another option",
  path: ["jumpChain"],
};

export const hostProtocolSchema = z.enum(["ssh", "telnet", "serial"]);

/** SSH-only checks don't apply to a Telnet/Serial host: those fields are hidden and not saved. */
const sshOnly =
  <T>(check: (d: T) => boolean) =>
  (d: T & { protocol: string }) =>
    d.protocol !== "ssh" || check(d);

export const hostFormSchema = z
  .object({
    protocol: hostProtocolSchema,
    name: z
      .string()
      .trim()
      .max(255, { error: "Host name must be at most 255 characters" }),
    address: z
      .string()
      .trim()
      .max(255, { error: "Address must be at most 255 characters" }),
    port: numberField.refine(portOk, { error: PORT_ERROR }),
    username: z
      .string()
      .trim()
      .max(255, { error: "Username must be at most 255 characters" }),
    /** The stored method; the credential fields decide the saved one. */
    authType: z.string().nullish(),
    identityId: z.string().optional(),
    password: z.string().max(4096).optional(),
    keyId: z.string().optional(),
    jumpMode: jumpModeSchema,
    jumpChain: jumpChainSchema,
    proxyMode: proxyModeSchema,
    proxyId: z.string(),
    color: z.string().optional(),
    groupId: z.string().optional(),
    tags: z.string().optional(),
    keepaliveSecs: numberField.refine(keepaliveOk, {
      error: KEEPALIVE_ERROR,
    }),
    forwardAgentMode: z.enum(["inherit", "on", "off"]),
    env: envRowsSchema,
    startupMode: z.enum(["inherit", "none", "snippet", "command"]),
    startupSnippetId: z.string().optional(),
    startupCommand: z.string().optional(),
    serialPath: z.string().trim().max(255),
    serialBaud: numberField.refine(
      (v) => isBlank(v) || (Number.isInteger(Number(v)) && Number(v) > 0),
      { error: "Baud must be a whole number" },
    ),
    serialDataBits: z.enum(["5", "6", "7", "8"]),
    serialParity: z.enum(["none", "even", "odd", "mark", "space"]),
    serialStopBits: z.enum(["1", "2"]),
    serialFlow: z.enum(["none", "software", "hardware"]),
  })
  // A Serial host's address is its port path, filled in on save.
  .refine((d) => d.protocol === "serial" || d.address.length > 0, {
    error: "Address is required",
    path: ["address"],
  })
  .refine((d) => d.protocol !== "serial" || d.serialPath.length > 0, {
    error: "Choose a serial port",
    path: ["serialPath"],
  })
  .refine(
    sshOnly(
      (d: { startupMode: string; startupSnippetId?: string }) =>
        d.startupMode !== "snippet" || !!d.startupSnippetId,
    ),
    { error: "Select a snippet", path: ["startupSnippetId"] },
  )
  .refine(sshOnly(jumpChainSet), JUMP_CHAIN_ERROR)
  .refine(sshOnly(proxySet), PROXY_ERROR);

export type HostFormSchema = z.infer<typeof hostFormSchema>;
export type HostFormValues = z.input<typeof hostFormSchema>;

export const hostFormDefaultValues: HostFormSchema = {
  protocol: "ssh",
  name: "",
  address: "",
  port: "",
  username: "",
  identityId: "",
  password: "",
  keyId: "",
  jumpMode: "inherit",
  jumpChain: [],
  proxyMode: "inherit",
  proxyId: "",
  color: "#64748b",
  groupId: "",
  tags: "",
  keepaliveSecs: "",
  forwardAgentMode: "off",
  env: [],
  startupMode: "none",
  startupSnippetId: "",
  startupCommand: "",
  serialPath: "",
  serialBaud: "",
  serialDataBits: "8",
  serialParity: "none",
  serialStopBits: "1",
  serialFlow: "none",
};
