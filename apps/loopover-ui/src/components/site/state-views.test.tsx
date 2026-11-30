import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ErrorState } from "@/components/site/state-views";

describe("ErrorState network-vs-API distinction (#793)", () => {
  it("uses the generic 'couldn't load' copy when no errorKind is given (unchanged default)", () => {
    render(<ErrorState />);
    expect(screen.getByText("Couldn't load this")).toBeTruthy();
  });

  it("uses connectivity-specific copy for a network errorKind", () => {
    render(<ErrorState errorKind="network" />);
    expect(screen.getByText("Can't reach the server")).toBeTruthy();
  });

  it("uses connectivity-specific copy for a timeout errorKind too", () => {
    render(<ErrorState errorKind="timeout" />);
    expect(screen.getByText("Can't reach the server")).toBeTruthy();
  });

  it("falls back to the generic copy for an http errorKind", () => {
    render(<ErrorState errorKind="http" />);
    expect(screen.getByText("Couldn't load this")).toBeTruthy();
  });

  it("lets an explicit title/description override the errorKind-derived copy", () => {
    render(
      <ErrorState errorKind="network" title="Custom title" description="Custom description" />,
    );
    expect(screen.getByText("Custom title")).toBeTruthy();
    expect(screen.getByText("Custom description")).toBeTruthy();
    expect(screen.queryByText("Can't reach the server")).toBeNull();
  });
});
