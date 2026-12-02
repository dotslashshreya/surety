import { describe, expect, it } from "vitest";

import { pageFor } from "./route";

describe("which page a path opens", () => {
  it("opens the vault at /app, with or without a trailing slash", () => {
    expect(pageFor("/app")).toBe("vault");
    expect(pageFor("/app/")).toBe("vault");
  });

  it("opens the landing page everywhere else", () => {
    expect(pageFor("/")).toBe("landing");
    expect(pageFor("/apple")).toBe("landing");
    expect(pageFor("/app/extra")).toBe("landing");
  });
});
