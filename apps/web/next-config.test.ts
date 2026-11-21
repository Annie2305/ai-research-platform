import { expect, it } from "vitest";
import nextConfig from "./next.config";

it("turns off the image optimizer, so /_next/image can't fetch and cache single-use download links", () => {
  expect(nextConfig.images?.unoptimized).toBe(true);
  expect(nextConfig.output).toBe("standalone");
  // Next's own request log would print raw paths, which can carry download tokens.
  expect(nextConfig.logging && nextConfig.logging.incomingRequests).toBe(false);
});
