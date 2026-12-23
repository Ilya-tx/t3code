import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

it("keeps the chat column where it is when the interface font size changes", async () => {
  using _fontSize = {
    [Symbol.dispose]: () => document.documentElement.style.removeProperty("font-size"),
  };
  await using screen = await render(
    <div className="flex w-[1200px] justify-center">
      <div data-testid="column" className="w-full max-w-(--chat-content-max-width)" />
    </div>,
  );
  const column = screen.getByTestId("column").element();
  const before = column.getBoundingClientRect();
  document.documentElement.style.fontSize = "20px";
  const after = column.getBoundingClientRect();
  expect(before.width).toBeGreaterThan(500);
  expect([after.left, after.width]).toEqual([before.left, before.width]);
});
