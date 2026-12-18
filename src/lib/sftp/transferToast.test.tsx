import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TransferToast } from "./transferToast";

const shown = (total: number) =>
  renderToStaticMarkup(
    <TransferToast
      label="Receiving "
      fileNames={["a.bin"]}
      loaded={2048}
      total={total}
      isSingle
      startedAt={Date.now()}
    />,
  );

describe("TransferToast", () => {
  it("shows the share done when the size is known", () => {
    expect(shown(4096)).toContain("2 KB / 4 KB (50%)");
  });

  it("shows only the bytes so far when the size is unknown", () => {
    const html = shown(0);
    expect(html).toContain("2 KB");
    expect(html).not.toContain("/ 0 B");
    expect(html).not.toContain("%");
  });
});
