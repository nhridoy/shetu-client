// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import JumpChainEditor from "./JumpChainEditor";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CANDIDATES = [
  { id: "b", name: "bastion" },
  { id: "j", name: "jump2" },
  { id: "x", name: "extra" },
];

const roots: Root[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = "";
});

let current: string[] = [];
function Harness({
  initial,
  candidates = CANDIDATES,
}: {
  initial: string[];
  candidates?: { id: string; name: string }[];
}) {
  const [value, setValue] = useState(initial);
  current = value;
  return (
    <>
      {/* Stands in for the form's Jump hosts select. */}
      <button type="button" id="jumpMode">
        Custom
      </button>
      <JumpChainEditor
        value={value}
        onChange={setValue}
        candidates={candidates}
      />
    </>
  );
}

function mount(
  initial: string[] = [],
  candidates?: { id: string; name: string }[],
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<Harness initial={initial} candidates={candidates} />));
}

const trigger = () =>
  document.querySelector("[data-jump-add] button") as HTMLButtonElement;
const options = () => {
  act(() => trigger().click());
  const labels = [...document.querySelectorAll("[role=option]")].map(
    (e) => e.textContent,
  );
  act(() => trigger().click());
  return labels;
};
const add = (label: string) => {
  act(() => trigger().click());
  const option = [...document.querySelectorAll("[role=option]")].find(
    (e) => e.textContent === label,
  );
  if (!option) throw new Error(`option "${label}" not offered`);
  act(() => {
    option.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
  });
};
const press = (label: string) =>
  act(() =>
    (
      document.querySelector(`button[aria-label="${label}"]`) as HTMLElement
    ).click(),
  );
const preview = () =>
  document.querySelector("[data-route-preview]")?.textContent;

describe("JumpChainEditor", () => {
  it("adds hops in order, moves one up and removes one", () => {
    mount();
    add("bastion");
    add("jump2");
    expect(current).toEqual(["b", "j"]);
    press("Move jump2 up");
    expect(current).toEqual(["j", "b"]);
    press("Remove jump2");
    expect(current).toEqual(["b"]);
  });

  it("doesn't offer a host that is already in the list", () => {
    mount(["b"]);
    expect(options()).toEqual(["jump2", "extra"]);
  });

  it("keeps keyboard focus in the editor when a hop or the picker goes away", () => {
    mount(["b", "j"]);
    const focusAndPress = (label: string) => {
      const el = document.querySelector(
        `button[aria-label="${label}"]`,
      ) as HTMLElement;
      act(() => el.focus());
      press(label);
    };
    focusAndPress("Remove bastion");
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Remove jump2",
    );
    add("bastion");
    add("extra");
    // The picker is gone (nothing left to add): focus lands on the new hop.
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Remove extra",
    );
    focusAndPress("Remove extra");
    focusAndPress("Remove bastion");
    focusAndPress("Remove jump2");
    expect(document.activeElement).toBe(trigger());
  });

  it("falls back to the Jump hosts select when nothing is left to focus", () => {
    mount(["gone"], []);
    const remove = document.querySelector(
      'button[aria-label="Remove missing host"]',
    ) as HTMLElement;
    act(() => remove.focus());
    press("Remove missing host");
    expect(document.activeElement?.id).toBe("jumpMode");
  });

  it("lists several broken entries", () => {
    mount(["", "b", ""]);
    expect(preview()).toBe(
      "You → missing host → bastion → missing host → this host",
    );
    press("Move bastion up");
    expect(current).toEqual(["b", "", ""]);
    press("Remove missing host");
    expect(current).toEqual(["b", ""]);
  });

  it("previews the route", () => {
    mount(["b", "j"]);
    expect(preview()).toBe("You → bastion → jump2 → this host");
  });
});
