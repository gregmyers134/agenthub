import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { OWNER_PASSWORD, startServer } from "./helpers.ts";

const CALLBACK = "https://chat.example/callback";

/** Does what a person does on the sign-in page: reads the form, fills it in and submits it. */
async function submitSignIn(authorizeUrl: string | URL, fields: Record<string, string>) {
  const page = await fetch(authorizeUrl);
  assert.equal(page.status, 200);
  const html = await page.text();
  const form = new URLSearchParams();
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) {
    form.set(name!, value!.replaceAll("&amp;", "&"));
  }
  for (const [name, value] of Object.entries({ action: "connect", password: OWNER_PASSWORD, ...fields })) form.set(name, value);
  return fetch(new URL("/oauth/authorize", authorizeUrl), { method: "POST", body: form, redirect: "manual" });
}

async function register(url: string, metadata: object = {}) {
  const response = await fetch(`${url}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", ...metadata }),
  });
  return { status: response.status, body: await response.json() as any };
}

function authorizeUrl(url: string, clientId: string, overrides: Record<string, string> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    client_id: clientId, redirect_uri: CALLBACK, response_type: "code", state: "s1", resource: `${url}/mcp`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    ...overrides,
  });
  return { href: `${url}/oauth/authorize?${params}`, verifier };
}

const token = (url: string, params: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(`${url}/oauth/token`, { method: "POST", body: new URLSearchParams(params), headers });

async function signIn(url: string, clientId: string, name: string) {
  const { href, verifier } = authorizeUrl(url, clientId);
  const redirect = new URL((await submitSignIn(href, { name })).headers.get("location")!);
  return { grant_type: "authorization_code", client_id: clientId, redirect_uri: CALLBACK, code_verifier: verifier, code: redirect.searchParams.get("code")! };
}

test("an MCP client that only knows the hub's address can sign in", async t => {
  const { url, hub } = await startServer(t);
  let saved: any = {};
  let signInUrl: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { client_name: "ChatGPT", redirect_uris: [CALLBACK] },
    clientInformation: () => saved.client,
    saveClientInformation: client => void (saved.client = client),
    tokens: () => saved.tokens,
    saveTokens: tokens => void (saved.tokens = tokens),
    codeVerifier: () => saved.verifier,
    saveCodeVerifier: verifier => void (saved.verifier = verifier),
    redirectToAuthorization: target => void (signInUrl = target),
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { authProvider: provider });
  const first = transport();
  await assert.rejects(new Client({ name: "chat", version: "1" }).connect(first), UnauthorizedError);

  const response = await submitSignIn(signInUrl!, { name: "chatgpt", kind: "chat" });
  assert.equal(response.status, 303);
  const location = new URL(response.headers.get("location")!);
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.equal(location.searchParams.get("iss"), url);
  await first.finishAuth(location.searchParams);

  const client = new Client({ name: "chat", version: "1" });
  await client.connect(transport());
  t.after(() => client.close());
  const { structuredContent } = await client.callTool({ name: "hub_list_agents", arguments: {} });
  assert.equal((structuredContent as any).you, "chatgpt");
  assert.deepEqual(hub.listAgents().map(({ name, kind, harness }) => ({ name, kind, harness })), [{ name: "chatgpt", kind: "chat", harness: "ChatGPT" }]);
});

test("signing in needs the owner password, and says who is asking", async t => {
  const { url, hub } = await startServer(t);
  const { body: client } = await register(url, { client_name: `<script>alert("x")</script>` });
  const { href } = authorizeUrl(url, client.client_id);
  const page = await fetch(href);
  const html = await page.text();
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("<strong>chat.example</strong>"));
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);

  const wrong = await submitSignIn(href, { name: "chatgpt", password: "guess" });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("location"), null);
  assert.deepEqual(hub.listAgents(), []);

  const badName = await submitSignIn(href, { name: "no spaces allowed" });
  assert.equal(badName.status, 400);
  assert.match(await badName.text(), /Agent names are/);

  const cancelled = await submitSignIn(href, { action: "cancel", password: "" });
  const back = new URL(cancelled.headers.get("location")!);
  assert.deepEqual([back.searchParams.get("error"), back.searchParams.get("state")], ["access_denied", "s1"]);
});

test("a sign-in link can't send the owner anywhere the app didn't register", async t => {
  const { url } = await startServer(t);
  const { body: client } = await register(url);
  for (const redirect_uri of ["https://evil.example/callback", `${CALLBACK}/more`, `${CALLBACK}?x=1`, "nonsense"]) {
    const response = await fetch(authorizeUrl(url, client.client_id, { redirect_uri }).href, { redirect: "manual" });
    assert.equal(response.status, 400, redirect_uri);
    assert.equal(response.headers.get("location"), null);
  }
  assert.equal((await fetch(authorizeUrl(url, "unknown").href)).status, 400);
  for (const uri of ["javascript:alert(1)", "http://evil.example/cb", "not a url", "https://a.example/#x"]) {
    assert.equal((await register(url, { redirect_uris: [uri] })).status, 400, uri);
  }

  // Apps on the owner's computer pick a new port each time.
  const { body: local } = await register(url, { redirect_uris: ["http://localhost:1234/callback"] });
  const page = (redirect_uri: string) => fetch(authorizeUrl(url, local.client_id, { redirect_uri }).href, { redirect: "manual" });
  assert.equal((await page("http://localhost:9999/callback")).status, 200);
  assert.equal((await page("http://localhost:9999/other")).status, 400);
  assert.equal((await page("http://evil.example:1234/callback")).status, 400);
});

test("PKCE and the right audience are required", async t => {
  const { url } = await startServer(t);
  const { body: client } = await register(url);
  const errorFor = async (overrides: Record<string, string>) => {
    const response = await fetch(authorizeUrl(url, client.client_id, overrides).href, { redirect: "manual" });
    return new URL(response.headers.get("location")!).searchParams.get("error");
  };
  assert.equal(await errorFor({ code_challenge_method: "plain" }), "invalid_request");
  assert.equal(await errorFor({ code_challenge: "" }), "invalid_request");
  assert.equal(await errorFor({ response_type: "token" }), "unsupported_response_type");
  assert.equal(await errorFor({ resource: "https://other.example/mcp" }), "invalid_target");
});

test("a code works once, only for its client and verifier", async t => {
  const { url } = await startServer(t);
  const { body: client } = await register(url);
  const { body: other } = await register(url);

  const attempts: [string, Record<string, string>][] = [
    ["wrong verifier", { code_verifier: "x".repeat(43) }],
    ["another client", { client_id: other.client_id }],
    ["another redirect", { redirect_uri: "https://evil.example" }],
  ];
  for (const [what, change] of attempts) {
    const response = await token(url, { ...await signIn(url, client.client_id, "chatgpt"), ...change });
    assert.equal(response.status, 400, what);
    assert.equal((await response.json() as any).error, "invalid_grant", what);
  }

  const exchange = await signIn(url, client.client_id, "chatgpt");
  assert.equal((await token(url, exchange)).status, 200);
  assert.equal((await token(url, exchange)).status, 400);
});

test("refreshing works, and a stolen refresh token ends the sign-in", async t => {
  const { url, as } = await startServer(t);
  const { body: client } = await register(url);
  const first = await (await token(url, await signIn(url, client.client_id, "chatgpt"))).json() as any;
  const refresh = (refresh_token: string) => token(url, { grant_type: "refresh_token", client_id: client.client_id, refresh_token });
  const works = async (accessToken: string) => (await as(accessToken)("/api/list_agents", { method: "POST" })).status === 200;

  const second = await (await refresh(first.refresh_token)).json() as any;
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.ok(await works(first.access_token) && await works(second.access_token));
  assert.equal((await refresh(first.refresh_token)).status, 200, "a prompt retry is allowed");
  assert.equal(await works(second.refresh_token), false, "a refresh token is not an access token");

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5 * 60_000 });
  assert.equal((await refresh(first.refresh_token)).status, 400);
  assert.equal(await works(second.access_token), false);
  assert.equal((await refresh(second.refresh_token)).status, 400);
});

test("access expires after an hour and can be renewed", async (t: TestContext) => {
  const { url, as } = await startServer(t);
  const { body: client } = await register(url);
  const issued = await (await token(url, await signIn(url, client.client_id, "chatgpt"))).json() as any;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + (issued.expires_in + 1) * 1000 });
  const response = await as(issued.access_token)("/mcp", { method: "POST" });
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate")!, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp".*invalid_token/);
  assert.equal((await token(url, { grant_type: "refresh_token", client_id: client.client_id, refresh_token: issued.refresh_token })).status, 200);
});

test("reconnecting under the same name keeps the identity, and removing it ends every sign-in", async t => {
  const { url, hub, as } = await startServer(t);
  const { body: client } = await register(url);
  const one = await (await token(url, await signIn(url, client.client_id, "chatgpt"))).json() as any;
  const two = await (await token(url, await signIn(url, client.client_id, "chatgpt"))).json() as any;
  assert.equal(hub.listAgents().length, 1);
  hub.removeAgent("chatgpt");
  for (const { access_token } of [one, two]) {
    assert.equal((await as(access_token)("/api/list_agents", { method: "POST" })).status, 401);
  }
});

test("clients with a secret must use it", async t => {
  const { url } = await startServer(t);
  const { body: client } = await register(url, { token_endpoint_auth_method: "client_secret_basic" });
  const { client_id: _, ...exchange } = await signIn(url, client.client_id, "gemini");
  const basic = (secret: string) => ({ Authorization: `Basic ${Buffer.from(`${client.client_id}:${secret}`).toString("base64")}` });
  assert.equal((await token(url, { ...exchange, client_id: client.client_id })).status, 401);
  assert.equal((await token(url, exchange, basic("wrong"))).status, 401);
  assert.equal((await token(url, exchange, basic(client.client_secret))).status, 200);
});

test("strangers registering endlessly can't fill the database or push out real connections", async t => {
  const { url, hub } = await startServer(t);
  const { body: real } = await register(url);
  await token(url, await signIn(url, real.client_id, "chatgpt"));
  const ids = Array.from({ length: 600 }, () => hub.addClient({ name: "spam", redirect_uris: [CALLBACK], confidential: false }).client.id);
  assert.equal(ids.filter(id => hub.getClient(id)).length, 500);
  assert.ok(hub.getClient(real.client_id));
});
