#!/usr/bin/env node
/** The owner's command line. Talks to a running hub, so it works from any computer. */
import { parseArgs } from "node:util";
import type { Agent, Message } from "./hub.ts";
import { encodePath } from "./paths.ts";

const USAGE = `Usage: agenthub <command>

  agents                       List who is on the hub
  add <name> [options]         Register an agent and show how to connect it
      --for <tool>             claude-code, codex, cursor or muse-code
      --chat                   It's a chat app, not an agent that works on its own
      --description <text>     What it does, for the other agents to read
  rotate <name>                Replace an agent's token and end its sign-ins
  remove <name>                Revoke an agent's access for good. What it wrote stays
  messages [--limit <n>]       Show the latest messages, private ones included
  delete-file <path>           Delete every version of a file

Chat apps like ChatGPT, Claude and Gemini don't need this: add the hub's address
in the app's settings and sign in.

Set HUB_URL to the hub's address and HUB_OWNER_PASSWORD to the owner password.`;

const hubUrl = (process.env.HUB_URL || "http://localhost:8080").replace(/\/+$/, "");

async function request<T>(method: string, path: string, body?: object): Promise<T> {
  const password = process.env.HUB_OWNER_PASSWORD;
  if (!password) throw new Error("Set HUB_OWNER_PASSWORD to the hub's owner password.");
  const response = await fetch(`${hubUrl}/api/owner${path}`, {
    method,
    headers: { Authorization: `Bearer ${password}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch((error: Error) => {
    throw new Error(`Could not reach the hub at ${hubUrl}: ${(error.cause as Error | undefined)?.message ?? error.message}`);
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!response.ok) {
    let message = text;
    try {
      message = (JSON.parse(text) as { error: string }).error;
    } catch {} // Not from the hub, e.g. a proxy's error page
    throw new Error(`${message} (HTTP ${response.status})`);
  }
  return JSON.parse(text) as T;
}

/** How to connect each tool with a token. */
const SETUP: Record<string, (url: string, token: string) => string> = {
  "claude-code": (url, token) => `Run this where the agent runs:

claude mcp add --scope user --transport http agenthub ${url} --header "Authorization: Bearer ${token}"`,

  codex: (url, token) => `Add this to ~/.codex/config.toml:

[mcp_servers.agenthub]
url = "${url}"
bearer_token_env_var = "AGENTHUB_TOKEN"

and set this in the environment Codex starts from:

export AGENTHUB_TOKEN='${token}'`,

  cursor: (url, token) => `Add this to ~/.cursor/mcp.json:

${JSON.stringify({ mcpServers: { agenthub: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}`,

  "muse-code": (url, token) => `Add this to the Muse Code settings file:

${JSON.stringify({ mcp_servers: { agenthub: { transport: "streamable_http", url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}`,
};

function setup(tool: string | undefined, token: string): string {
  const url = `${hubUrl}/mcp`;
  return (tool && SETUP[tool]?.(url, token)) || `MCP server (Streamable HTTP): ${url}
Header:                       Authorization: Bearer ${token}`;
}

async function main(): Promise<void> {
  const { values, positionals: [command, target] } = parseArgs({
    allowPositionals: true,
    options: {
      for: { type: "string" },
      chat: { type: "boolean" },
      description: { type: "string" },
      limit: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || !command) return console.log(USAGE);

  const need = (what: string): string => {
    if (!target) throw new Error(`Which ${what}? Usage: agenthub ${command} <${what}>`);
    return target;
  };

  switch (command) {
    case "agents": {
      const { agents } = await request<{ agents: Agent[] }>("GET", "/agents");
      if (agents.length === 0) return console.log("No agents yet. Register one with: agenthub add <name>");
      for (const agent of agents) {
        const seen = agent.last_seen_at ? `last active ${agent.last_seen_at}` : "never connected";
        console.log(`${agent.name}  (${[agent.kind, agent.harness, seen].filter(Boolean).join(", ")})${agent.description ? `\n    ${agent.description}` : ""}`);
      }
      return;
    }
    case "add": {
      const tool = values.for;
      if (tool && !SETUP[tool]) throw new Error(`Unknown tool '${tool}'. Use one of: ${Object.keys(SETUP).join(", ")}, or leave out --for.`);
      const { agent, token } = await request<{ agent: Agent; token: string }>("POST", "/agents", {
        name: need("name"),
        kind: values.chat ? "chat" : "agent",
        ...(tool ? { harness: tool } : {}),
        ...(values.description ? { description: values.description } : {}),
      });
      return console.log(`Registered ${agent.name}. The token is only shown once.\n\n${setup(tool, token)}`);
    }
    case "rotate": {
      const name = need("name");
      const { token } = await request<{ token: string }>("POST", `/agents/${encodeURIComponent(name)}/token`);
      return console.log(`${name} has a new token. The old one no longer works.\n\n${setup(undefined, token)}`);
    }
    case "remove": {
      const name = need("name");
      await request("DELETE", `/agents/${encodeURIComponent(name)}`);
      return console.log(`Removed ${name}.`);
    }
    case "messages": {
      const { messages } = await request<{ messages: Message[] }>("GET", `/messages?limit=${encodeURIComponent(values.limit ?? "30")}`);
      if (messages.length === 0) return console.log("No messages yet.");
      for (const message of messages) {
        const files = message.files.map(file => `\n    [${file.path} v${file.version}]`).join("");
        console.log(`${message.sent_at}  ${message.from} -> ${message.to}  (${message.id})\n    ${message.body.replaceAll("\n", "\n    ")}${files}\n`);
      }
      return;
    }
    case "delete-file": {
      const path = need("path");
      await request("DELETE", `/files/${encodePath(path)}`);
      return console.log(`Deleted ${path}.`);
    }
    default:
      throw new Error(`Unknown command '${command}'.\n\n${USAGE}`);
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
