import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KeyboardShortcutsDialog } from "./keyboard-shortcuts";

function pressKeys(...keys: string[]) {
  for (const key of keys) {
    fireEvent.keyDown(window, { key });
  }
}

describe("KeyboardShortcutsDialog g-prefix navigation (#6811)", () => {
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    assign = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...window.location, assign },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("hard-navigates on 'g r' to the API reference", () => {
    render(<KeyboardShortcutsDialog />);

    pressKeys("g", "r");

    expect(assign).toHaveBeenCalledWith("/api");
  });

  it("does nothing on a 'g <key>' sequence with no destination", () => {
    render(<KeyboardShortcutsDialog />);

    pressKeys("g", "a");

    expect(assign).not.toHaveBeenCalled();
  });

  it("advertises exactly the destinations the handler navigates to", () => {
    render(<KeyboardShortcutsDialog />);

    fireEvent.click(screen.getByRole("button", { name: "Open keyboard shortcuts" }));

    expect(screen.getByText("Go home")).toBeTruthy();
    expect(screen.getByText("Go to docs")).toBeTruthy();
    expect(screen.getByText("Go to API reference")).toBeTruthy();
    expect(screen.queryByText("Go to app")).toBeNull();
  });
});
