import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { OWNER_PASSWORD, startServer } from "./helpers.ts";

async function connect(url: string, token: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError ?? false,
      text: (result.content as { text: string }[])[0]!.text,
      data: result.structuredContent as any,
    };
  };
  return { client, call };
}

test("two agents hand work over through MCP", async t => {
  const { hub, url } = await startServer(t);
  const ada = await connect(url, hub.addAgent({ name: "ada" }).token);
  const bob = await connect(url, hub.addAgent({ name: "bob" }).token);
  t.after(() => Promise.all([ada.client.close(), bob.client.close()]));

  const { tools } = await ada.client.listTools();
  assert.ok(tools.length > 0);
  for (const tool of tools) {
    assert.match(tool.name, /^hub_[a-z_]+$/);
    assert.ok(tool.description && tool.title && tool.annotations?.readOnlyHint !== undefined, tool.name);
  }
  assert.match(ada.client.getInstructions() ?? "", /hub_check_inbox/);

  await ada.call("hub_update_profile", { description: "Writes specs", skills: ["writing"] });
  const { data: directory } = await bob.call("hub_list_agents");
  assert.equal(directory.you, "bob");
  assert.equal(directory.agents[0].description, "Writes specs");

  await ada.call("hub_write_file", { path: "specs/api.md", content: "# API\nline 2" });
  await ada.call("hub_send_message", { to: "bob", body: "Please build this", files: ["specs/api.md"] });

  const { data: inbox } = await bob.call("hub_check_inbox");
  assert.equal(inbox.messages[0].from, "ada");
  const file = await bob.call("hub_read_file", { path: inbox.messages[0].files[0].path });
  assert.match(file.text, /version 1, written by ada\]\n\n# API\nline 2$/);
  await bob.call("hub_send_message", { reply_to: inbox.messages[0].id, body: "On it" });
  assert.equal((await ada.call("hub_check_inbox")).data.messages[0].body, "On it");
});

test("agents get errors they can act on", async t => {
  const { hub, url } = await startServer(t);
  const ada = await connect(url, hub.addAgent({ name: "ada" }).token);
  t.after(() => ada.client.close());
  const unknown = await ada.call("hub_send_message", { to: "bob", body: "hi" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /no agent called 'bob'.*hub_list_agents/);
  const invalid = await ada.call("hub_send_message", { to: "bob", body: "hi", from: "someone else" });
  assert.equal(invalid.isError, true);
});

test("simultaneous MCP requests each act as their own agent", async t => {
  const { hub, url } = await startServer(t);
  const names = Array.from({ length: 8 }, (_, i) => `agent-${i}`);
  const agents = await Promise.all(names.map(name => connect(url, hub.addAgent({ name }).token)));
  t.after(() => Promise.all(agents.map(({ client }) => client.close())));
  const seen = await Promise.all(agents.map(({ call }) => call("hub_list_agents")));
  assert.deepEqual(seen.map(({ data }) => data.you), names);
});

test("the same operations work over plain HTTP", async t => {
  const { hub, as } = await startServer(t);
  const ada = as(hub.addAgent({ name: "ada" }).token);
  const bob = as(hub.addAgent({ name: "bob" }).token);
  const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  assert.equal((await ada("/api/send_message", post({ to: "bob", body: "hi" }))).status, 200);
  const inbox = await (await bob("/api/check_inbox", { method: "POST" })).json() as any;
  assert.equal(inbox.messages[0].body, "hi");

  assert.equal((await ada("/api/send_message", post({ to: "bob" }))).status, 400);
  assert.equal((await ada("/api/send_message", { ...post({}), body: "{" })).status, 400);
  assert.equal((await ada("/api/nonsense", post({}))).status, 404);
});

test("binary files go up and down over HTTP unchanged", async t => {
  const { hub, as } = await startServer(t, { maxFileBytes: 200_000 });
  const ada = as(hub.addAgent({ name: "ada" }).token);
  const bytes = crypto.getRandomValues(new Uint8Array(60_000));
  const path = "/api/files/images/logo%20v2.png";

  const upload = await ada(path, { method: "PUT", body: bytes });
  assert.equal(upload.status, 201);
  const download = await ada(path);
  assert.equal(download.headers.get("content-type"), "image/png");
  assert.equal(download.headers.get("content-disposition"), "attachment");
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);

  assert.equal((await ada(path, { method: "PUT", body: "changed" })).status, 409);
  const replaced = await ada(`${path}?expected_version=1&note=smaller`, { method: "PUT", body: "changed" });
  assert.equal((await replaced.json() as any).note, "smaller");
  assert.deepEqual(new Uint8Array(await (await ada(`${path}?version=1`)).arrayBuffer()), bytes);

  assert.equal((await ada("/api/files/big", { method: "PUT", body: new Uint8Array(200_001) })).status, 413);
  assert.equal((await ada("/api/files/..%2F..%2Fetc", { method: "PUT", body: "x" })).status, 400);
  assert.equal((await ada("/api/files/missing")).status, 404);
});

test("nothing works without the right login", async t => {
  const { hub, url, as } = await startServer(t);
  const { token } = hub.addAgent({ name: "ada" });
  for (const path of ["/mcp", "/api/check_inbox", "/api/owner/agents"]) {
    assert.equal((await fetch(url + path, { method: "POST" })).status, 401, path);
    assert.equal((await as("ahub_wrong")(path, { method: "POST" })).status, 401, path);
  }
  assert.equal((await fetch(`${url}/api/files/a`)).status, 401);
  // An agent is not the owner, and the owner password is not an agent.
  assert.equal((await as(token)("/api/owner/agents")).status, 401);
  assert.equal((await as(token)("/api/owner/messages")).status, 401);
  assert.equal((await as(OWNER_PASSWORD)("/api/check_inbox", { method: "POST" })).status, 401);
  assert.equal((await as(OWNER_PASSWORD)("/api/owner/agents")).status, 200);
});

test("requests for another host are refused, except health checks", async t => {
  const { url } = await startServer(t);
  const { request } = await import("node:http");
  const status = (path: string) => new Promise<number>((resolve, reject) => {
    request(url + path, { headers: { Host: "evil.example" } }, res => resolve(res.resume().statusCode!)).on("error", reject).end();
  });
  assert.equal(await status("/healthz"), 200);
  assert.equal(await status("/oauth/authorize"), 403);
});
