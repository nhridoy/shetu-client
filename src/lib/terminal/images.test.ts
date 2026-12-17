import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const conf = JSON.parse(
  readFileSync(
    new URL("../../../src-tauri/tauri.conf.json", import.meta.url),
    "utf8",
  ),
);

describe("terminal images", () => {
  it("may compile the Sixel decoder's WebAssembly, and still no script eval", () => {
    const csp: string = conf.app.security.csp;
    const scripts = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src"));
    expect(scripts?.split(/\s+/)).toContain("'wasm-unsafe-eval'");
    expect(scripts).not.toContain("'unsafe-eval'");
  });
});
