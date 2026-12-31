import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createApp } from "../src/server.ts";
import { Hub } from "../src/hub.ts";

export const OWNER_PASSWORD = "correct horse battery staple";

export function createHub(t: TestContext, options: { maxFileBytes?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "agenthub-test-"));
  const hub = new Hub({ dataDir, ...options });
  t.after(() => {
    hub.close();
    rmSync(dataDir, { recursive: true });
  });
  return { hub, dataDir };
}

export async function startServer(t: TestContext, options: { maxFileBytes?: number } = {}) {
  const { hub, dataDir } = createHub(t, options);
  // The app needs its own address, so take a port first and attach the app to it.
  const { createServer } = await import("node:http");
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createApp({ hub, ownerPassword: OWNER_PASSWORD, publicUrl: url }));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const as = (token: string) => (path: string, init: RequestInit = {}) =>
    fetch(url + path, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
  return { hub, dataDir, url, as };
}
