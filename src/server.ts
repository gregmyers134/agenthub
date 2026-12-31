/** The web server: MCP at /mcp, plain HTTP at /api, and sign-in for chat apps. */
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { hostHeaderValidation } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler } from "express";
import * as z from "zod/v4";
import { type Hub, HubError } from "./hub.ts";
import { oauthRouter, resourceMetadataUrl } from "./oauth.ts";
import { OPERATIONS, SERVER_INSTRUCTIONS } from "./operations.ts";

const VERSION = "0.1.0";

export interface AppOptions {
  hub: Hub;
  /** Signs the owner in when connecting a chat app, and authorizes the owner's command line. */
  ownerPassword: string;
  /** The address agents use, without a trailing slash, e.g. "https://hub.example.com". */
  publicUrl: string;
}

export function createApp({ hub, ownerPassword, publicUrl }: AppOptions): Express {
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const ownerDigest = digest(ownerPassword);
  const isOwner = (password: string) => timingSafeEqual(digest(password), ownerDigest);

  const app = express();
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => void res.json({ ok: true })); // Before the host check: hosting platforms probe by IP
  app.use(hostHeaderValidation([new URL(publicUrl).hostname, "localhost", "127.0.0.1", "[::1]"]));
  app.use((_req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });
  app.use(oauthRouter({ hub, publicUrl, isOwner }));

  const requireOwner: RequestHandler = (req, _res, next) => {
    if (!isOwner(bearerToken(req) ?? "")) throw new HubError(401, "This needs the owner password.");
    next();
  };
  const requireAgent: RequestHandler = (req, res, next) => {
    const token = bearerToken(req);
    const login = token === undefined ? undefined : hub.authenticate(token);
    if (!token || !login) {
      const error = token ? ', error="invalid_token"' : "";
      res.set("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl(publicUrl)}", scope="hub"${error}`);
      throw new HubError(401, token ? "This token is not valid. It may have expired or been replaced." : "Send a token: 'Authorization: Bearer <token>'.");
    }
    req.auth = { token, clientId: login.agent, scopes: ["hub"], ...(login.expiresAt ? { expiresAt: login.expiresAt } : {}) };
    next();
  };
  // Large enough for write_file, and only read once the caller has proved who it is.
  const readJson = express.json({ limit: "5mb" });

  // ---- MCP ----

  const mcp = toNodeHandler(createMcpHandler(({ authInfo }) => createMcpServer(hub, authInfo!.clientId)));
  app.all("/mcp", requireAgent, readJson, (req, res) => void mcp(req, res, req.body));

  // ---- Plain HTTP ----

  app.get("/api/files/*path", requireAgent, async (req, res) => {
    const { version } = z.object({ version: z.coerce.number().int().positive().optional() }).parse(req.query);
    const file = hub.getFile(pathParam(req), version);
    res.set({
      "Content-Type": file.mime_type,
      "Content-Length": String(file.size),
      "Content-Disposition": "attachment",
      "X-File-Version": String(file.version),
    });
    await pipeline(createReadStream(file.location), res);
  });

  app.put("/api/files/*path", requireAgent, async (req, res) => {
    const query = z.object({
      expected_version: z.coerce.number().int().positive().optional(),
      note: z.string().max(300).optional(),
    }).parse(req.query);
    if (Number(req.headers["content-length"] ?? 0) > hub.maxFileBytes) {
      throw new HubError(413, `Files can be at most ${hub.maxFileBytes} bytes.`);
    }
    const type = req.headers["content-type"];
    const file = await hub.writeFile(req.auth!.clientId, {
      path: pathParam(req),
      content: req,
      ...query,
      // curl labels every --data-binary upload as a form, so that says nothing about the file.
      ...(type && type !== "application/x-www-form-urlencoded" ? { mime_type: type } : {}),
    });
    res.status(file.version === 1 ? 201 : 200).json(file);
  });

  // ---- For the owner ----

  const owner = express.Router();
  owner.use(requireOwner, readJson);
  owner.get("/agents", (_req, res) => void res.json({ agents: hub.listAgents() }));
  owner.post("/agents", (req, res) => {
    const input = z.strictObject({
      name: z.string(),
      kind: z.enum(["agent", "chat"]).optional(),
      harness: z.string().max(100).optional(),
      description: z.string().max(500).optional(),
    }).parse(req.body);
    res.status(201).json(hub.addAgent(input));
  });
  owner.post("/agents/:name/token", (req, res) => void res.json({ token: hub.rotateToken(req.params.name) }));
  owner.delete("/agents/:name", (req, res) => {
    hub.removeAgent(req.params.name);
    res.status(204).end();
  });
  owner.get("/messages", (req, res) => {
    const options = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(30),
      before_id: z.coerce.number().int().positive().optional(),
    }).parse(req.query);
    res.json(hub.readAllMessages(options));
  });
  owner.delete("/files/*path", (req, res) => {
    hub.deleteFile(pathParam(req));
    res.status(204).end();
  });
  app.use("/api/owner", owner);

  app.post("/api/:operation", requireAgent, readJson, async (req, res) => {
    const operation = OPERATIONS.find(({ name }) => name === req.params.operation);
    if (!operation) throw new HubError(404, `Unknown operation. Try one of: ${OPERATIONS.map(({ name }) => name).join(", ")}.`);
    res.json(await operation.run(hub, req.auth!.clientId, operation.input.parse(req.body ?? {})));
  });

  app.use((_req, res) => void res.status(404).json({ error: "Not found." }));
  app.use(handleError);
  return app;
}

function createMcpServer(hub: Hub, agent: string): McpServer {
  const server = new McpServer({ name: "agenthub", title: "AgentHub", version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  for (const operation of OPERATIONS) {
    const { title, description, input: inputSchema, annotations } = operation;
    server.registerTool(`hub_${operation.name}`, { title, description, inputSchema, annotations }, async input => {
      try {
        const result = await operation.run(hub, agent, input);
        if (operation.render) return { content: [{ type: "text", text: operation.render(result) }] };
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: { ...result } };
      } catch (error) {
        if (error instanceof HubError) throw error; // The SDK shows its message to the model
        console.error(`hub_${operation.name} failed`, error);
        throw new Error("The hub hit an internal error. Try again; if it keeps happening, tell the person who runs the hub.");
      }
    });
  }
  return server;
}

function bearerToken(req: Request): string | undefined {
  return req.headers.authorization?.match(/^Bearer +(.+)$/i)?.[1];
}

function pathParam(req: Request): string {
  return (req.params.path as unknown as string[]).join("/");
}

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof HubError) {
    // An upload that was refused part-way leaves unread data on the connection.
    if (error.status === 413) res.set("Connection", "close");
    res.status(error.status).json({ error: error.message });
  } else if (error instanceof z.ZodError) {
    res.status(400).json({ error: z.prettifyError(error) });
  } else if (typeof error?.status === "number" && error.status < 500) {
    res.status(error.status).json({ error: String(error.message) }); // Express rejected the request, e.g. malformed JSON
  } else {
    console.error(error);
    res.status(500).json({ error: "The hub hit an internal error." });
  }
};
