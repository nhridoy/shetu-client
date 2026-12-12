// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { terminalThemeFor } from "@/stores/themeStore";
import {
  type ColorScheme,
  isColorScheme,
  parseITermColors,
  parseWindowsTerminal,
  resolveTerminalTheme,
} from "./colorSchemes";

const ANSI_NAMES = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

function itermColor(key: string, r: number, g: number, b: number) {
  return `<key>${key}</key><dict>
    <key>Color Space</key><string>sRGB</string>
    <key>Red Component</key><real>${r}</real>
    <key>Green Component</key><integer>${g}</integer>
    <key>Blue Component</key><real>${b}</real>
  </dict>`;
}

function itermFile(skip?: string) {
  const entries = [
    ...Array.from({ length: 16 }, (_, i) =>
      itermColor(`Ansi ${i} Color`, i / 15, 0, 1),
    ),
    itermColor("Background Color", 0, 0, 0),
    itermColor("Foreground Color", 1, 1, 1),
    itermColor("Cursor Color", 0.5, 0.5, 0.5),
    itermColor("Selection Color", 0.2, 0.4, 0.6),
  ].filter((entry) => !skip || !entry.includes(`<key>${skip}</key>`));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${entries.join("")}</dict></plist>`;
}

const wtScheme = {
  name: "Campbell",
  background: "#0C0C0C",
  foreground: "#CCCCCC",
  cursorColor: "#FFFFFF",
  selectionBackground: "#FFFFFF80",
  black: "#0C0C0C",
  red: "#C50F1F",
  green: "#13A10E",
  yellow: "#C19C00",
  blue: "#0037DA",
  purple: "#881798",
  cyan: "#3A96DD",
  white: "#CCCCCC",
  brightBlack: "#767676",
  brightRed: "#E74856",
  brightGreen: "#16C60C",
  brightYellow: "#F9F1A5",
  brightBlue: "#3B78FF",
  brightPurple: "#B4009E",
  brightCyan: "#61D6D6",
  brightWhite: "#F2F2F2",
};

describe("parseITermColors", () => {
  it("reads the 20 colors from the plist components", () => {
    const scheme = parseITermColors(itermFile(), "Ocean");
    expect(scheme.name).toBe("Ocean");
    expect(scheme.background).toBe("#000000");
    expect(scheme.foreground).toBe("#ffffff");
    expect(scheme.cursor).toBe("#808080");
    expect(scheme.selection).toBe("#336699");
    expect(scheme.black).toBe("#0000ff");
    expect(scheme.brightWhite).toBe("#ff00ff");
  });

  it("names the missing color", () => {
    expect(() => parseITermColors(itermFile("Ansi 3 Color"), "x")).toThrow(
      "has no Ansi 3 Color",
    );
  });

  it("treats a color that isn't a dict as missing", () => {
    const text = itermFile().replace(
      /<key>Ansi 5 Color<\/key><dict>[\s\S]*?<\/dict>/,
      "<key>Ansi 5 Color</key><string>red</string>",
    );
    expect(() => parseITermColors(text, "x")).toThrow("has no Ansi 5 Color");
  });

  it("refuses a missing or out-of-range component instead of guessing", () => {
    const noBlue = itermFile().replace(
      /(<key>Ansi 2 Color<\/key><dict>[\s\S]*?)<key>Blue Component<\/key><real>1<\/real>/,
      "$1",
    );
    expect(() => parseITermColors(noBlue, "x")).toThrow(
      "has a bad Ansi 2 Color",
    );
    const tooBright = itermFile().replace(
      /(<key>Background Color<\/key><dict>[\s\S]*?<key>Red Component<\/key><real>)0(<\/real>)/,
      "$12.5$2",
    );
    expect(() => parseITermColors(tooBright, "x")).toThrow(
      "has a bad Background Color",
    );
  });

  it("refuses text that isn't a plist", () => {
    expect(() => parseITermColors("{}", "x")).toThrow(
      "isn't an iTerm2 color file",
    );
  });
});

describe("parseWindowsTerminal", () => {
  it("reads one scheme, maps purple to magenta and drops alpha", () => {
    const [scheme] = parseWindowsTerminal(JSON.stringify(wtScheme));
    expect(scheme.name).toBe("Campbell");
    expect(scheme.magenta).toBe("#881798");
    expect(scheme.brightMagenta).toBe("#b4009e");
    expect(scheme.selection).toBe("#ffffff");
    expect(scheme.cursor).toBe("#ffffff");
  });

  it("reads an array and the schemes list of a settings file", () => {
    const second = { ...wtScheme, name: "Two" };
    expect(
      parseWindowsTerminal(JSON.stringify([wtScheme, second])).map(
        (s) => s.name,
      ),
    ).toEqual(["Campbell", "Two"]);
    expect(
      parseWindowsTerminal(
        JSON.stringify({ profiles: {}, schemes: [second] }),
      ).map((s) => s.name),
    ).toEqual(["Two"]);
  });

  it("uses the foreground for a missing cursor and selection", () => {
    const { cursorColor, selectionBackground, ...bare } = wtScheme;
    const [scheme] = parseWindowsTerminal(JSON.stringify(bare));
    expect(scheme.cursor).toBe("#cccccc");
    expect(scheme.selection).toBe("#cccccc");
  });

  it("expands #rgb shorthand", () => {
    const [scheme] = parseWindowsTerminal(
      JSON.stringify({ ...wtScheme, foreground: "#cCc" }),
    );
    expect(scheme.foreground).toBe("#cccccc");
  });

  it("refuses more schemes than can be kept before reading them", () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      ...wtScheme,
      name: `s${i}`,
    }));
    expect(() => parseWindowsTerminal(JSON.stringify(many))).toThrow(
      "has more than 50 schemes",
    );
  });

  it("explains what is wrong", () => {
    expect(() => parseWindowsTerminal("// comment\n{}")).toThrow(
      "isn't valid JSON",
    );
    expect(() =>
      parseWindowsTerminal(JSON.stringify({ profiles: {} })),
    ).toThrow("has no color schemes");
    expect(() =>
      parseWindowsTerminal(JSON.stringify({ ...wtScheme, red: "red" })),
    ).toThrow('has a bad color in Campbell: "red"');
  });
});

const custom: ColorScheme = {
  id: "c1",
  name: "Mine",
  background: "#101010",
  foreground: "#eeeeee",
  cursor: "#ff0000",
  selection: "#336699",
  ...Object.fromEntries(ANSI_NAMES.map((name) => [name, "#123456"])),
} as ColorScheme;

describe("isColorScheme", () => {
  it("accepts a complete scheme", () => {
    expect(isColorScheme(custom)).toBe(true);
  });

  it("only accepts ids a scheme choice can name", () => {
    expect(isColorScheme({ ...custom, id: "my scheme" })).toBe(false);
    expect(isColorScheme({ ...custom, id: "a.b" })).toBe(false);
    expect(
      isColorScheme({ ...custom, id: "0b6f6c2e-9c1d-4c55-a2d4-0f1f5c9e7a11" }),
    ).toBe(true);
  });

  it("rejects bad colors, names and ids", () => {
    expect(isColorScheme({ ...custom, red: "#12345" })).toBe(false);
    expect(isColorScheme({ ...custom, name: "" })).toBe(false);
    expect(isColorScheme({ ...custom, name: "x".repeat(65) })).toBe(false);
    expect(isColorScheme({ ...custom, id: 4 })).toBe(false);
    expect(isColorScheme(null)).toBe(false);
  });
});

describe("resolveTerminalTheme", () => {
  it("follows the app theme by default and for unknown choices", () => {
    expect(resolveTerminalTheme("nord", "", [custom])).toEqual(
      terminalThemeFor("nord"),
    );
    expect(resolveTerminalTheme("nord", "custom:gone", [custom])).toEqual(
      terminalThemeFor("nord"),
    );
    expect(resolveTerminalTheme("nord", "theme:nope", [custom])).toEqual(
      terminalThemeFor("nord"),
    );
  });

  it("uses a built-in palette on its own", () => {
    expect(resolveTerminalTheme("nord", "theme:dracula", [])).toEqual(
      terminalThemeFor("dracula"),
    );
  });

  it("uses a custom scheme", () => {
    expect(resolveTerminalTheme("nord", "custom:c1", [custom])).toMatchObject({
      background: "#101010",
      foreground: "#eeeeee",
      cursor: "#ff0000",
      cursorAccent: "#101010",
      selectionBackground: "rgba(51, 102, 153, 0.3)",
      red: "#123456",
    });
  });
});
