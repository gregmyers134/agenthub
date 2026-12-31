#!/usr/bin/env node
/** Starts the hub. Settings come from the environment; see the README. */
import { Hub } from "./hub.ts";
import { createApp } from "./server.ts";

function stop(problem: string): never {
  console.error(problem);
  process.exit(1);
}

const env = process.env;
const port = Number(env.PORT || 8080);
const host = env.HUB_HOST || "127.0.0.1";
const publicUrl = (env.HUB_PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, "");
const ownerPassword = env.HUB_OWNER_PASSWORD ?? "";
const maxFileMegabytes = Number(env.HUB_MAX_FILE_MB || 50);

if (!Number.isInteger(port)) stop("PORT must be a number.");
if (!(maxFileMegabytes > 0)) stop("HUB_MAX_FILE_MB must be a number above 0.");
if (ownerPassword.length < 20) stop("Set HUB_OWNER_PASSWORD to at least 20 characters. To make one: openssl rand -base64 24");
if (!URL.canParse(publicUrl) || new URL(publicUrl).origin !== publicUrl) {
  stop("HUB_PUBLIC_URL must be the hub's address with nothing after it, e.g. https://hub.example.com");
}
if (!env.HUB_PUBLIC_URL && host !== "127.0.0.1" && host !== "localhost") {
  stop("Set HUB_PUBLIC_URL to the address agents will use, e.g. https://hub.example.com");
}
if (publicUrl.startsWith("http:") && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(publicUrl)) {
  console.warn("Warning: HUB_PUBLIC_URL is not https. Passwords and messages will cross the network unencrypted, and chat apps will refuse to connect.");
}

const hub = new Hub({ dataDir: env.HUB_DATA_DIR || "data", maxFileBytes: maxFileMegabytes * 1024 * 1024 });
const server = createApp({ hub, ownerPassword, publicUrl }).listen(port, host, error => {
  if (error) stop(`Could not start: ${error.message}`);
  console.log(`AgentHub is running at ${publicUrl} (listening on ${host}:${port})`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => {
      hub.close();
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
