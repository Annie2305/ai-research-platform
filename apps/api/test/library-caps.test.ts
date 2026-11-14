import { expect, it } from "vitest";
import { loadLibraryCaps } from "../src/library/caps.ts";

it("loads adjustable D-09 defaults and rejects invalid deployment limits", () => {
  expect(loadLibraryCaps({})).toEqual({ promptMaxBytes: 8192, systemMaxBytes: 98304, toolsMax: 32, itemsMax: 100 });
  expect(loadLibraryCaps({ LIBRARY_PROMPT_MAX_BYTES: "16384", LIBRARY_SYSTEM_MAX_BYTES: "131072", LIBRARY_MAX_TOOLS: "64", LIBRARY_MAX_WORKBENCH_ITEMS: "200" }))
    .toEqual({ promptMaxBytes: 16384, systemMaxBytes: 131072, toolsMax: 64, itemsMax: 200 });
  for (const value of ["", "0", "-1", "1.5", "Infinity", "1e2", "9007199254740992"]) {
    expect(() => loadLibraryCaps({ LIBRARY_MAX_TOOLS: value })).toThrow("LIBRARY_MAX_TOOLS");
  }
});
