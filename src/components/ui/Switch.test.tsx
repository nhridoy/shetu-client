// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import Switch from "./Switch";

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
  return container.querySelector('[role="switch"]') as HTMLButtonElement;
}

it("reports its state and flips on click", () => {
  const onChange = vi.fn();
  const sw = mount(
    <Switch checked={false} onCheckedChange={onChange} aria-label="Blink" />,
  );
  expect(sw.getAttribute("aria-checked")).toBe("false");
  act(() => sw.click());
  expect(onChange).toHaveBeenCalledWith(true);
});

it("does nothing while disabled", () => {
  const onChange = vi.fn();
  const sw = mount(<Switch checked disabled onCheckedChange={onChange} />);
  expect(sw.getAttribute("aria-checked")).toBe("true");
  act(() => sw.click());
  expect(onChange).not.toHaveBeenCalled();
});
