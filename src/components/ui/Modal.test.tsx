// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import Modal from "./Modal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = "";
});

function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
}

const pressEscape = () =>
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });

describe("Modal (mac panel)", () => {
  it("renders a 10px-radius bordered panel with a labeled close button", () => {
    const html = renderToStaticMarkup(
      <Modal title="Add Host" onClose={() => {}}>
        body
      </Modal>,
    );
    expect(html).toContain("rounded-[10px]");
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain("bg-black/30");
  });

  it("titled_dialog_is_labelled_by_its_heading", () => {
    mount(
      <Modal title="Add Host" onClose={() => {}}>
        body
      </Modal>,
    );
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const id = dialog.getAttribute("aria-labelledby");
    expect(id).toBeTruthy();
    expect(document.getElementById(id as string)?.textContent).toBe("Add Host");
  });

  it("untitled_dialog_uses_aria_label", () => {
    mount(
      <Modal ariaLabel="Confirm" onClose={() => {}}>
        body
      </Modal>,
    );
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.getAttribute("aria-label")).toBe("Confirm");
    expect(dialog.hasAttribute("aria-labelledby")).toBe(false);
  });

  it("escape_closes_only_the_top_dialog", () => {
    const outer = vi.fn();
    const inner = vi.fn();
    mount(
      <Modal title="Settings" onClose={outer}>
        <Modal title="Delete" onClose={inner}>
          body
        </Modal>
      </Modal>,
    );
    pressEscape();
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it("escape_closes_nothing_while_the_top_dialog_is_busy", () => {
    const outer = vi.fn();
    const inner = vi.fn();
    mount(
      <Modal title="Settings" onClose={outer}>
        <Modal title="Delete" onClose={inner} hideClose>
          body
        </Modal>
      </Modal>,
    );
    pressEscape();
    expect(inner).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();
  });

  it("escape_reaches_the_outer_dialog_after_the_inner_one_closes", () => {
    const outer = vi.fn();
    const tree = (inner: boolean) => (
      <Modal title="Settings" onClose={outer}>
        {inner && (
          <Modal title="Delete" onClose={() => {}}>
            body
          </Modal>
        )}
      </Modal>
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(tree(true)));
    act(() => root.render(tree(false)));
    pressEscape();
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it("nested_dialogs_opened_together_focus_the_top_one", () => {
    mount(
      <Modal title="Settings" onClose={() => {}}>
        <button type="button">Parent action</button>
        <Modal title="Delete" onClose={() => {}} hideClose>
          <button type="button">Child action</button>
        </Modal>
      </Modal>,
    );
    expect(document.activeElement?.textContent).toBe("Child action");
  });
});

describe("Modal bare", () => {
  it("is a fixed-height centred panel that never clicks a button on Enter", () => {
    const danger = vi.fn();
    mount(
      <Modal bare ariaLabel="Settings" maxWidth="max-w-5xl" onClose={() => {}}>
        <input aria-label="Scrollback" />
        <button type="button" onClick={danger}>
          Delete account
        </button>
      </Modal>,
    );
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.className).toContain("inset-0");
    expect(dialog.className).toContain("items-center");
    const panel = dialog.firstElementChild as HTMLElement;
    expect(panel.className).toContain("max-w-5xl");
    expect(panel.className).toContain("h-[min(800px,90vh)]");
    const input = document.querySelector("input") as HTMLInputElement;
    input.focus();
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(danger).not.toHaveBeenCalled();
  });
});
