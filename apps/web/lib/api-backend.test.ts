import { expect, it, vi } from "vitest";
import { apiBackendFor, appContentSecurityPolicy, bareOrigin, contentOrigin } from "./api-backend";

const env = (vars: Record<string, string>) => (name: string) => vars[name];

it("sends every route to the mock when PLATFORM_API_URL is unset", () => {
  expect(apiBackendFor("/api/v1/me", env({}))).toBe("http://localhost:8080");
  expect(apiBackendFor("/api/v1/me", env({ MOCK_API_URL: "http://mock:9000/" }))).toBe("http://mock:9000");
});

it("sends implemented routes to the real API and the rest to the mock", () => {
  const vars = env({ PLATFORM_API_URL: "http://api:8080", MOCK_API_URL: "http://mock:9000" });
  expect(apiBackendFor("/api/v1/me", vars)).toBe("http://api:8080");
  expect(apiBackendFor("/api/v1/files/f1/versions/v1/content", vars)).toBe("http://api:8080");
  expect(apiBackendFor("/api/v1/agent-runs/r1/events", vars)).toBe("http://api:8080");
  // `:name` is one segment only, and the whole path must match.
  expect(apiBackendFor("/api/v1/files/a/b", vars)).toBe("http://mock:9000");
  expect(apiBackendFor("/api/v1/me/extra", vars)).toBe("http://mock:9000");
  expect(apiBackendFor("/api/v1/simulations/s1", vars)).toBe("http://api:8080"); // ticket 22
  expect(apiBackendFor("/api/v1/workbenches/w1/members", vars)).toBe("http://api:8080"); // ticket 24
  expect(apiBackendFor("/api/v1/workbenches/w1/members/u1", vars)).toBe("http://api:8080");
  expect(apiBackendFor("/api/v1/workbenches/w1/members/u1/extra", vars)).toBe("http://mock:9000");
  expect(apiBackendFor("/api/v1/resource-grants", vars)).toBe("http://api:8080"); // ticket 25
  expect(apiBackendFor("/api/v1/resource-grants/g1", vars)).toBe("http://api:8080");
  expect(apiBackendFor("/api/v1/workbenches/w1/trash", vars)).toBe("http://api:8080"); // HC-06
  expect(apiBackendFor("/api/v1/files/f1/restore", vars)).toBe("http://api:8080");
  expect(apiBackendFor("/api/v1/folders/d1/restore", vars)).toBe("http://api:8080");
});

it("builds the app CSP from the content origin read at runtime", () => {
  expect(contentOrigin(env({}))).toBe("http://localhost:8081");
  expect(contentOrigin(env({ NEXT_PUBLIC_CONTENT_ORIGIN: "https://content.example/" }))).toBe("https://content.example");
  const csp = appContentSecurityPolicy(contentOrigin(env({ NEXT_PUBLIC_CONTENT_ORIGIN: "https://content.example" })), false);
  expect(csp).toContain("frame-src https://content.example");
  expect(csp).toContain("img-src 'self' data: blob: https://content.example");
  expect(csp).not.toContain("unsafe-eval");
  expect(appContentSecurityPolicy("http://localhost:8081", true)).toContain("'unsafe-eval'");
});

it("fails closed on a content origin that isn't one bare http(s) origin, and says so once", () => {
  const warn = vi.fn();
  for (const bad of ["https://a.example https://b.example", "https://content.example/path", "javascript:alert(1)", "*", "https://a.example; script-src *"]) {
    expect(contentOrigin(env({ NEXT_PUBLIC_CONTENT_ORIGIN: bad }), warn)).toBeUndefined();
  }
  expect(warn).toHaveBeenCalledTimes(1);
  const csp = appContentSecurityPolicy(undefined, false);
  expect(csp).toContain("frame-src 'none'");
  expect(csp).toContain("img-src 'self' data: blob:;");
});

it("accepts a bare origin in its normalised form and rejects wildcards, paths and credentials", () => {
  expect(bareOrigin("https://Content.Example")).toBe("https://content.example");
  expect(bareOrigin("https://content.example:443/")).toBe("https://content.example");
  expect(bareOrigin("http://localhost:8081")).toBe("http://localhost:8081");
  for (const bad of ["https://*.example", "https://*", "*", "https://content.example/p", "https://content.example?", "https://content.example#", "https://u:p@content.example", "ftp://content.example", "content.example"]) {
    expect(bareOrigin(bad), bad).toBeUndefined();
  }
  const csp = appContentSecurityPolicy(contentOrigin(env({ NEXT_PUBLIC_CONTENT_ORIGIN: "https://Content.Example:443" })), false);
  expect(csp).toContain("frame-src https://content.example;");
});
