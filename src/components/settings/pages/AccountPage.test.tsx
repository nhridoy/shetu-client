// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  user: {
    id: "u1",
    email: "ada@example.com",
    full_name: "Ada Lovelace",
  },
  updateProfile: vi.fn(async () => {}),
  changePassword: vi.fn(async () => {}),
}));
vi.mock("@/stores/auth/authStore", () => ({
  useAuthStore: <T,>(select: (s: typeof auth) => T) => select(auth),
}));
vi.mock("../security/DeleteAccountDialog", () => ({
  default: () => <p>delete dialog stub</p>,
}));

import AccountPage from "./AccountPage";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
beforeEach(async () => {
  auth.updateProfile.mockClear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<AccountPage />));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const text = () => document.body.textContent ?? "";
const button = (t: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === t,
  ) as HTMLButtonElement;

it("shows who is signed in", () => {
  expect(text()).toContain("Ada Lovelace");
  expect(text()).toContain("ada@example.com");
});

it("saves the profile", async () => {
  await act(async () => button("Save profile").click());
  expect(auth.updateProfile).toHaveBeenCalledWith({
    full_name: "Ada Lovelace",
    email: "ada@example.com",
  });
  expect(text()).toContain("Profile updated");
});

it("opens the delete-account dialog from the danger zone", async () => {
  expect(text()).not.toContain("delete dialog stub");
  await act(async () => button("Delete account…").click());
  expect(text()).toContain("delete dialog stub");
});

it("won't change the password while the profile is saving", async () => {
  let finish: () => void = () => {};
  auth.updateProfile.mockReturnValueOnce(
    new Promise<void>((r) => {
      finish = r;
    }),
  );
  await act(async () => button("Save profile").click());
  expect(button("Change password").disabled).toBe(true);
  await act(async () => finish());
  expect(button("Change password").disabled).toBe(false);
});
