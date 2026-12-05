import { afterEach, expect, it, vi } from "vitest";
import { POST } from "./route";

async function requestCode(deviceNumber: number) {
  const deviceSecret = deviceNumber.toString(16).padStart(64, "0");
  return POST(
    new Request("https://example.com/api/v1/console-links", {
      method: "POST",
      headers: { "x-real-ip": "192.0.2.1" },
      body: JSON.stringify({ device_secret: deviceSecret }),
    }),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("limits requests by IP unless trusted headers are disabled", async () => {
  vi.stubEnv("TRUST_PROXY_IP_HEADERS", undefined);

  for (let i = 0; i < 10; i++) {
    expect((await requestCode(i)).status).toBe(201);
  }
  expect((await requestCode(10)).status).toBe(429);

  vi.stubEnv("TRUST_PROXY_IP_HEADERS", "false");
  expect((await requestCode(10)).status).toBe(201);
});
