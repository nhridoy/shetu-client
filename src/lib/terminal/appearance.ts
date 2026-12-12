import type { AppSettings, BellStyle } from "@/stores/settings/settingsStore";
import type { TerminalTheme } from "@/stores/themeStore";

/** Bundled symbols-only font: Nerd Font icons render whatever family is chosen. */
export const SYMBOLS_FONT = "Symbols Nerd Font Mono";
export const BELL_FLASH_CLASS = "terminal-bell-flash";

export function fontStack(family: string): string {
  if (family === "Monospace") return `monospace, "${SYMBOLS_FONT}"`;
  return `"${family}", "${SYMBOLS_FONT}", monospace`;
}

type AppearanceSettings = Pick<
  AppSettings,
  "fontFamily" | "fontSize" | "cursorStyle" | "cursorBlink" | "scrollback"
>;

export function xtermOptions(
  settings: AppearanceSettings,
  theme: TerminalTheme,
) {
  return {
    fontFamily: fontStack(settings.fontFamily),
    fontSize: settings.fontSize,
    cursorStyle: settings.cursorStyle,
    cursorBlink: settings.cursorBlink,
    scrollback: settings.scrollback,
    theme,
  };
}

// One context for every bell: browsers cap how many can be open.
let audio: AudioContext | undefined;

// Last bell per pane: a burst (cat of a binary file) rings once, not thousands of times.
const lastBell = new WeakMap<HTMLElement, number>();
const flashEnds = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export function ringBell(style: BellStyle, pane: HTMLElement): void {
  if (style === "none") return;
  const now = Date.now();
  if (now - (lastBell.get(pane) ?? -Infinity) < 100) return;
  lastBell.set(pane, now);
  if (style === "visual") {
    pane.classList.add(BELL_FLASH_CLASS);
    clearTimeout(flashEnds.get(pane));
    flashEnds.set(
      pane,
      setTimeout(() => pane.classList.remove(BELL_FLASH_CLASS), 150),
    );
  } else if (style === "sound" && typeof AudioContext !== "undefined") {
    try {
      audio ??= new AudioContext();
      // Webviews start contexts suspended until playback is allowed.
      if (audio.state === "suspended") void audio.resume().catch(() => {});
      const tone = audio.createOscillator();
      const volume = audio.createGain();
      tone.frequency.value = 880;
      volume.gain.value = 0.05;
      tone.connect(volume).connect(audio.destination);
      tone.start();
      tone.stop(audio.currentTime + 0.08);
    } catch {
      // No audio device: the bell stays silent.
    }
  }
}

/**
 * Loads the bundled fonts so xterm measures cells with the real glyphs. Never rejects, and stops
 * waiting after two seconds: a missing font must not hold terminals back.
 */
export function loadFonts(families: readonly string[]): Promise<void> {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts) return Promise.resolve();
  const specs = families
    .filter((family) => family !== "Monospace")
    .flatMap((family) => [`14px "${family}"`, `bold 14px "${family}"`]);
  const loads = specs.map((spec) => fonts.load(spec));
  loads.push(fonts.load(`14px "${SYMBOLS_FONT}"`, ""));
  const timeout = new Promise((resolve) => setTimeout(resolve, 2000));
  return Promise.race([Promise.allSettled(loads), timeout]).then(() => {});
}
