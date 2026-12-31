/**
 * Browser sign-in for chat apps: a small OAuth 2.1 authorization server.
 *
 * ChatGPT and Gemini can't be given a token to paste, so they register themselves here
 * (RFC 7591), send the hub's owner to a sign-in page, and exchange the result for tokens.
 * There is one account, the owner's. What the owner picks at sign-in is the name the
 * app goes by on the hub.
 */
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import express, { type Response, type Router } from "express";
import * as z from "zod/v4";
import { type AgentKind, type Hub, HubError, hashSecret, type OAuthClient } from "./hub.ts";
import { errorPage, signInPage } from "./pages.ts";

const SCOPE = "hub";
const CODE_LIFETIME_MS = 60_000;

const Registration = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().trim().max(100).optional(),
  token_endpoint_auth_method: z.string().optional(),
});

const AuthorizationRequest = z.object({
  client_id: z.string(),
  redirect_uri: z.string(),
  response_type: z.string().optional(),
  code_challenge: z.string().optional(),
  code_challenge_method: z.string().optional(),
  resource: z.string().optional(),
  state: z.string().optional(),
});
export type AuthorizationRequest = z.infer<typeof AuthorizationRequest>;

const Decision = z.object({
  action: z.enum(["connect", "cancel"]),
  name: z.string().trim().toLowerCase().default(""),
  kind: z.enum(["agent", "chat"]).default("chat"),
  password: z.string().default(""),
});

interface PendingCode {
  clientId: string;
  agent: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

/** Where clients learn how to sign in. Goes in the WWW-Authenticate header of every 401. */
export function resourceMetadataUrl(publicUrl: string): string {
  return `${publicUrl}/.well-known/oauth-protected-resource/mcp`;
}

export function oauthRouter(options: { hub: Hub; publicUrl: string; isOwner(password: string): boolean }): Router {
  const { hub, publicUrl, isOwner } = options;
  const resource = `${publicUrl}/mcp`;
  // Codes live for a minute and are used once, so memory is enough: after a restart, sign in again.
  const codes = new Map<string, PendingCode>();
  const router = express.Router();

  // ---- Discovery ----

  router.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => {
    res.json({
      resource,
      resource_name: "AgentHub",
      authorization_servers: [publicUrl],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
    });
  });

  router.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/oauth/authorize`,
      token_endpoint: `${publicUrl}/oauth/token`,
      registration_endpoint: `${publicUrl}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    });
  });

  // ---- Registration ----

  router.post("/oauth/register", express.json({ limit: "16kb" }), (req, res) => {
    const parsed = Registration.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_client_metadata", error_description: z.prettifyError(parsed.error) });
      return;
    }
    const { redirect_uris, client_name, token_endpoint_auth_method: method } = parsed.data;
    if (!redirect_uris.every(isAllowedRedirect)) {
      res.status(400).json({ error: "invalid_redirect_uri", error_description: "Redirect URIs must use https, a loopback address, or an app's own scheme." });
      return;
    }
    const authMethod = method === "client_secret_post" || method === "client_secret_basic" ? method : "none";
    const { client, secret } = hub.addClient({ name: client_name || "An app", redirect_uris, confidential: authMethod !== "none" });
    res.status(201).set("Cache-Control", "no-store").json({
      client_id: client.id,
      client_name: client.name,
      redirect_uris,
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    });
  });

  // ---- The sign-in page ----

  /** Checks a request to sign in. Answers it and returns undefined if there is something wrong with it. */
  function checkRequest(input: unknown, res: Response): { request: AuthorizationRequest; client: OAuthClient } | undefined {
    const parsed = AuthorizationRequest.safeParse(input);
    const client = parsed.success ? hub.getClient(parsed.data.client_id) : undefined;
    // Until the redirect URI is known to belong to the client, errors must not be sent to it.
    if (!parsed.success || !client) {
      errorPage(res, "This sign-in link isn't valid", "The app that sent you here isn't registered with this hub. Remove the connection in that app and add it again.");
      return undefined;
    }
    const request = parsed.data;
    if (!client.redirect_uris.some(registered => sameRedirect(registered, request.redirect_uri))) {
      errorPage(res, "This sign-in link isn't valid", "It would send you back to an address the app didn't register. Close this page and start again from the app.");
      return undefined;
    }
    const problem = request.response_type !== "code" ? ["unsupported_response_type", "response_type must be code"]
      : request.code_challenge_method !== "S256" || !/^[\w-]{43}$/.test(request.code_challenge ?? "") ? ["invalid_request", "PKCE with S256 is required"]
      : request.resource !== undefined && !isThisServer(request.resource) ? ["invalid_target", `resource must be ${resource}`]
      : undefined;
    if (problem) {
      redirectBack(res, request, { error: problem[0]!, error_description: problem[1]! });
      return undefined;
    }
    return { request, client };
  }

  function redirectBack(res: Response, request: AuthorizationRequest, params: Record<string, string>): void {
    const url = new URL(request.redirect_uri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (request.state !== undefined) url.searchParams.set("state", request.state);
    url.searchParams.set("iss", publicUrl);
    res.redirect(303, url.href);
  }

  function isThisServer(uri: string): boolean {
    const trimmed = uri.replace(/\/$/, "");
    return trimmed === resource || trimmed === publicUrl;
  }

  router.get("/oauth/authorize", (req, res) => {
    const checked = checkRequest(req.query, res);
    if (checked) signInPage(res, { ...checked, name: suggestName(checked.client.name), kind: "chat" });
  });

  // The password is entered every time and there are no cookies, so another site can't submit this form for the owner.
  router.post("/oauth/authorize", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
    const checked = checkRequest(req.body, res);
    if (!checked) return;
    const { request, client } = checked;
    const decision = Decision.safeParse(req.body);
    if (!decision.success) {
      errorPage(res, "Something was missing", "Go back and fill in the form again.");
      return;
    }
    const { action, name, kind, password } = decision.data;
    if (action === "cancel") {
      redirectBack(res, request, { error: "access_denied", error_description: "The owner cancelled" });
      return;
    }
    const retry = (status: number, error: string) => signInPage(res.status(status), { request, client, name, kind, error });
    if (!isOwner(password)) {
      await sleep(1000); // Slow down guessing
      retry(401, "That's not the hub's owner password.");
      return;
    }

    let agent: string;
    try {
      agent = hub.signInAs({ name, kind: kind satisfies AgentKind, harness: client.name }).name;
    } catch (error) {
      if (!(error instanceof HubError)) throw error;
      retry(error.status, error.message);
      return;
    }
    for (const [key, pending] of codes) if (pending.expiresAt < Date.now()) codes.delete(key);
    const code = randomBytes(32).toString("base64url");
    codes.set(hashSecret(code), {
      clientId: client.id,
      agent,
      redirectUri: request.redirect_uri,
      challenge: request.code_challenge!,
      expiresAt: Date.now() + CODE_LIFETIME_MS,
    });
    redirectBack(res, request, { code });
  });

  // ---- Tokens ----

  router.post("/oauth/token", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    res.set("Cache-Control", "no-store");
    const fail = (error: string, description: string, status = 400) =>
      void res.status(status).json({ error, error_description: description });

    const body = z.record(z.string(), z.string()).catch({}).parse(req.body ?? {});
    const basic = parseBasicAuth(req.headers.authorization);
    const client = hub.getClient(basic?.id ?? body.client_id ?? "");
    const secret = basic?.secret ?? body.client_secret;
    if (!client || (client.secret_hash !== null && client.secret_hash !== hashSecret(secret ?? ""))) {
      if (basic) res.set("WWW-Authenticate", "Basic");
      return fail("invalid_client", "Unknown client or wrong client secret", 401);
    }
    if (body.resource !== undefined && !isThisServer(body.resource)) return fail("invalid_target", `resource must be ${resource}`);

    if (body.grant_type === "authorization_code") {
      const key = hashSecret(body.code ?? "");
      const pending = codes.get(key);
      codes.delete(key);
      const valid = pending !== undefined
        && pending.expiresAt >= Date.now()
        && pending.clientId === client.id
        && (body.redirect_uri === undefined || body.redirect_uri === pending.redirectUri)
        && createHash("sha256").update(body.code_verifier ?? "").digest("base64url") === pending.challenge;
      if (!valid) return fail("invalid_grant", "The code is wrong, expired or already used. Sign in again.");
      res.json({ token_type: "Bearer", scope: SCOPE, ...hub.addGrant(client.id, pending.agent) });
    } else if (body.grant_type === "refresh_token") {
      const tokens = hub.refreshGrant(client.id, body.refresh_token ?? "");
      if (!tokens) return fail("invalid_grant", "The refresh token is not valid any more. Sign in again.");
      res.json({ token_type: "Bearer", scope: SCOPE, ...tokens });
    } else {
      fail("unsupported_grant_type", "Use authorization_code or refresh_token");
    }
  });

  return router;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isAllowedRedirect(uri: string): boolean {
  if (!URL.canParse(uri)) return false;
  const { protocol, hostname, hash } = new URL(uri);
  if (hash !== "") return false;
  if (protocol === "http:") return LOOPBACK.has(hostname);
  return !["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"].includes(protocol);
}

/** Exact match, except that an app on the owner's own computer may listen on a different port each time. */
function sameRedirect(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  if (!URL.canParse(requested)) return false;
  const [a, b] = [new URL(registered), new URL(requested)];
  return a.protocol === "http:" && b.protocol === "http:"
    && LOOPBACK.has(a.hostname) && a.hostname === b.hostname
    && a.pathname === b.pathname && a.search === b.search && b.hash === "" && b.username === "" && b.password === "";
}

function parseBasicAuth(header: string | undefined): { id: string; secret: string } | undefined {
  const encoded = header?.match(/^Basic (.+)$/i)?.[1];
  if (!encoded) return undefined;
  const decoded = Buffer.from(encoded, "base64").toString();
  const colon = decoded.indexOf(":");
  if (colon === -1) return undefined;
  try {
    return { id: decodeURIComponent(decoded.slice(0, colon)), secret: decodeURIComponent(decoded.slice(colon + 1)) };
  } catch {
    return undefined; // Not form-encoded as RFC 6749 requires
  }
}

function suggestName(clientName: string): string {
  return clientName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}
