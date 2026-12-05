import { z } from "zod";
import { portOk } from "@/lib/schema/hosts/hostFormSchema";

export const PROXY_KIND_LABELS = {
  socks5: "SOCKS5",
  http: "HTTP",
  command: "Command",
} as const;

/** The port a proxy uses when the field is left empty (filled in by Rust). */
export const DEFAULT_PROXY_PORT = { socks5: 1080, http: 8080, command: 0 };

const usesAddress = (d: { kind: string }) => d.kind !== "command";

export const proxyFormSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, { error: "Name is required" })
      .max(255, { error: "Name must be at most 255 characters" }),
    kind: z.enum(["socks5", "http", "command"]),
    host: z.string().trim().max(255),
    port: z.union([z.number(), z.string()]).optional(),
    username: z.string().max(255),
    password: z.string().max(4096),
    command: z.string().max(4096),
  })
  .refine((d) => !usesAddress(d) || d.host !== "", {
    error: "Enter the proxy address",
    path: ["host"],
  })
  .refine((d) => !usesAddress(d) || portOk(d.port), {
    error: "Port must be 1–65535",
    path: ["port"],
  })
  .refine((d) => usesAddress(d) || d.command.trim() !== "", {
    error: "Enter the command",
    path: ["command"],
  });

export type ProxyFormValues = z.input<typeof proxyFormSchema>;

export const proxyFormDefaultValues: ProxyFormValues = {
  name: "",
  kind: "socks5",
  host: "",
  port: "",
  username: "",
  password: "",
  command: "",
};
