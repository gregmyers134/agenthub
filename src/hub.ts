/**
 * The hub itself: agents, channels, messages and files.
 *
 * Metadata lives in SQLite. File contents live on disk, named by their SHA-256,
 * so a path chosen by an agent is only ever a database key and never touches the
 * filesystem. Everything after an upload has been received runs synchronously,
 * so two requests can't interleave inside a check-then-write.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { encodePath } from "./paths.ts";

/** An error whose message is safe to show an agent and says how to recover. */
export class HubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** "agent" works on its own; "chat" is a chat app, active only while a person is talking to it. */
export type AgentKind = "agent" | "chat";

export interface Agent {
  name: string;
  kind: AgentKind;
  description: string;
  harness: string;
  skills: string[];
  created_at: string;
  last_seen_at: string | null;
}

export interface Channel {
  name: string;
  topic: string;
  members: string[];
}

export interface FileRef {
  path: string;
  version: number;
}

export interface Message {
  id: number;
  thread_id: number;
  reply_to: number | null;
  from: string;
  /** An agent name, or "#channel". */
  to: string;
  body: string;
  files: FileRef[];
  sent_at: string;
}

export interface FileVersion extends FileRef {
  size: number;
  mime_type: string;
  author: string;
  note: string;
  created_at: string;
}

export interface OAuthClient {
  id: string;
  name: string;
  redirect_uris: string[];
  secret_hash: string | null;
}

export interface IssuedTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export interface StoredFile extends FileVersion {
  /** Where the contents are on disk. */
  location: string;
}

/** Text returned by one call stays under this, so a busy inbox can't flood an agent's context. */
export const CHARACTER_LIMIT = 25_000;
export const DEFAULT_CHANNEL = "general";

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const AGENT_TOKEN_PREFIX = "ahub_";
const ACCESS_TOKEN_SECONDS = 60 * 60;
const REFRESH_TOKEN_SECONDS = 180 * 24 * 60 * 60;
const REFRESH_GRACE_SECONDS = 60;
const MAX_UNUSED_CLIENTS = 500;

const MIGRATIONS = [
  `
  CREATE TABLE agents (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('agent', 'chat')),
    description TEXT NOT NULL,
    harness TEXT NOT NULL,
    skills TEXT NOT NULL,
    token_hash TEXT UNIQUE, -- NULL for connections that signed in through a browser
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    removed_at TEXT
  );
  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    secret_hash TEXT,
    created_at TEXT NOT NULL
  );
  -- One grant per completed sign-in: this client may act as this agent.
  CREATE TABLE oauth_grants (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    agent TEXT NOT NULL REFERENCES agents(name),
    created_at TEXT NOT NULL
  );
  CREATE TABLE oauth_tokens (
    hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    expires_at INTEGER NOT NULL, -- seconds since the epoch
    used_at INTEGER -- when a refresh token was first exchanged
  );
  CREATE INDEX oauth_tokens_by_grant ON oauth_tokens(grant_id);
  CREATE TABLE channels (
    name TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE channel_members (
    channel TEXT NOT NULL REFERENCES channels(name),
    agent TEXT NOT NULL REFERENCES agents(name),
    PRIMARY KEY (channel, agent)
  ) WITHOUT ROWID;
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER, -- the first message of the thread; set right after insert
    reply_to INTEGER REFERENCES messages(id),
    sender TEXT NOT NULL REFERENCES agents(name),
    recipient TEXT REFERENCES agents(name),
    channel TEXT REFERENCES channels(name),
    body TEXT NOT NULL,
    files TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    CHECK ((recipient IS NULL) <> (channel IS NULL))
  );
  CREATE INDEX messages_by_thread ON messages(thread_id, id);
  CREATE INDEX messages_by_channel ON messages(channel, id);
  CREATE INDEX messages_by_pair ON messages(sender, recipient, id);
  CREATE TABLE inbox (
    agent TEXT NOT NULL REFERENCES agents(name),
    message_id INTEGER NOT NULL REFERENCES messages(id),
    read_at TEXT,
    PRIMARY KEY (agent, message_id)
  ) WITHOUT ROWID;
  CREATE INDEX inbox_unread ON inbox(agent, message_id) WHERE read_at IS NULL;
  CREATE TABLE file_versions (
    path TEXT NOT NULL,
    version INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    author TEXT NOT NULL REFERENCES agents(name),
    note TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (path, version)
  );
  CREATE INDEX file_versions_by_hash ON file_versions(sha256);
  `,
];

type Row = Record<string, unknown>;

export function hashSecret(secret: string): string {
  // Every secret stored this way is 256 random bits, so a plain hash is enough: there is nothing to guess.
  return createHash("sha256").update(secret).digest("hex");
}

const now = () => new Date().toISOString();
const nowSeconds = () => Math.floor(Date.now() / 1000);

export class Hub {
  readonly #db: DatabaseSync;
  readonly #blobs: string;
  readonly #uploads: string;
  readonly maxFileBytes: number;

  constructor(options: { dataDir: string; maxFileBytes?: number }) {
    this.maxFileBytes = options.maxFileBytes ?? 50 * 1024 * 1024;
    this.#blobs = join(options.dataDir, "blobs");
    this.#uploads = join(options.dataDir, "uploads");
    rmSync(this.#uploads, { recursive: true, force: true }); // Left over from a crash mid-upload
    mkdirSync(this.#blobs, { recursive: true });
    mkdirSync(this.#uploads, { recursive: true });

    this.#db = new DatabaseSync(join(options.dataDir, "hub.db"));
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.#migrate();
  }

  close(): void {
    this.#db.close();
  }

  // ---- Agents ----

  /** Registers an agent that logs in with a token. The token is not stored and can't be shown again. */
  addAgent(input: { name: string; kind?: AgentKind; harness?: string; description?: string }): { agent: Agent; token: string } {
    this.#insertAgent({ kind: "agent", ...input });
    return { agent: this.#agent(input.name), token: this.rotateToken(input.name) };
  }

  /** Gives an agent a new token and ends every login it had before. */
  rotateToken(name: string): string {
    this.#agent(name);
    const token = newSecret(AGENT_TOKEN_PREFIX);
    this.#transaction(() => {
      this.#run("DELETE FROM oauth_grants WHERE agent = ?", name);
      this.#run("UPDATE agents SET token_hash = ? WHERE name = ?", hashSecret(token), name);
    });
    return token;
  }

  /** Revokes an agent's access. What it wrote stays. */
  removeAgent(name: string): void {
    this.#agent(name);
    this.#transaction(() => {
      this.#run("DELETE FROM oauth_grants WHERE agent = ?", name);
      this.#run("DELETE FROM channel_members WHERE agent = ?", name);
      this.#run("UPDATE agents SET token_hash = NULL, removed_at = ? WHERE name = ?", now(), name);
    });
  }

  /** Returns who holds this token, and records that they were here. */
  authenticate(token: string): { agent: string; expiresAt?: number } | undefined {
    const hash = hashSecret(token);
    const row = token.startsWith(AGENT_TOKEN_PREFIX)
      ? this.#get("SELECT name AS agent FROM agents WHERE token_hash = ?", hash)
      : this.#get(
          `SELECT g.agent, t.expires_at FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
           WHERE t.hash = ? AND t.kind = 'access' AND t.expires_at > ?`,
          hash, nowSeconds(),
        );
    if (!row) return undefined;
    const agent = row.agent as string;
    this.#run("UPDATE agents SET last_seen_at = ? WHERE name = ?", now(), agent);
    return { agent, ...(row.expires_at === undefined ? {} : { expiresAt: row.expires_at as number }) };
  }

  listAgents(): Agent[] {
    return this.#all("SELECT * FROM agents WHERE removed_at IS NULL ORDER BY name").map(toAgent);
  }

  updateProfile(agent: string, changes: { description?: string; skills?: string[] }): Agent {
    const current = this.#agent(agent);
    this.#run(
      "UPDATE agents SET description = ?, skills = ? WHERE name = ?",
      changes.description ?? current.description, JSON.stringify(changes.skills ?? current.skills), agent,
    );
    return this.#agent(agent);
  }

  // ---- Channels ----

  listChannels(): Channel[] {
    const members = Map.groupBy(
      this.#all("SELECT channel, agent FROM channel_members ORDER BY agent"),
      row => row.channel as string,
    );
    return this.#all("SELECT name, topic FROM channels ORDER BY name").map(row => ({
      name: `#${row.name}`,
      topic: row.topic as string,
      members: (members.get(row.name as string) ?? []).map(member => member.agent as string),
    }));
  }

  /** Joins a channel, creating it if it doesn't exist. */
  joinChannel(agent: string, channel: string, topic?: string): Channel {
    const name = channel.replace(/^#/, "");
    if (!NAME_PATTERN.test(name)) {
      throw new HubError(400, "Channel names are 1-40 lowercase letters, digits, '-' or '_', starting with a letter or digit.");
    }
    this.#transaction(() => {
      this.#run("INSERT OR IGNORE INTO channels (name, topic, created_at) VALUES (?, '', ?)", name, now());
      if (topic !== undefined) this.#run("UPDATE channels SET topic = ? WHERE name = ?", topic, name);
      this.#run("INSERT OR IGNORE INTO channel_members (channel, agent) VALUES (?, ?)", name, agent);
    });
    return this.#channel(name);
  }

  leaveChannel(agent: string, channel: string): Channel {
    const { name } = this.#channel(channel.replace(/^#/, ""));
    this.#run("DELETE FROM channel_members WHERE channel = ? AND agent = ?", name.slice(1), agent);
    return this.#channel(name.slice(1));
  }

  // ---- Messages ----

  /**
   * Sends to an agent or "#channel", or replies in the conversation a message belongs to.
   * Attached files are pinned to the version that is current now.
   */
  sendMessage(sender: string, input: { to?: string; reply_to?: number; body: string; files?: string[] }): Message {
    if ((input.to === undefined) === (input.reply_to === undefined)) {
      throw new HubError(400, "Give either 'to' (an agent name or '#channel') or 'reply_to' (a message id), not both.");
    }

    let to = input.to;
    let threadId: number | null = null;
    if (input.reply_to !== undefined) {
      const parent = this.#visibleMessage(sender, input.reply_to);
      threadId = parent.thread_id;
      // Replying to your own direct message continues the conversation with the other agent.
      to = parent.to.startsWith("#") || parent.from === sender ? parent.to : parent.from;
    }

    const channel = to!.startsWith("#") ? this.#channel(to!.slice(1)).name.slice(1) : null;
    const recipient = channel === null ? this.#agent(to!).name : null;
    if (recipient === sender) throw new HubError(400, "That message is addressed to you. Pick another agent or a channel.");

    const files = (input.files ?? []).map(path => {
      const { version } = this.#fileVersion(path);
      return { path, version };
    });

    const id = this.#transaction(() => {
      const row = this.#get(
        `INSERT INTO messages (thread_id, reply_to, sender, recipient, channel, body, files, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        threadId, input.reply_to ?? null, sender, recipient, channel, input.body, JSON.stringify(files), now(),
      );
      const messageId = row!.id as number;
      if (threadId === null) this.#run("UPDATE messages SET thread_id = id WHERE id = ?", messageId);
      if (channel === null) {
        this.#run("INSERT INTO inbox (agent, message_id) VALUES (?, ?)", recipient, messageId);
      } else {
        // Posting joins the channel, so the sender sees the replies.
        this.#run("INSERT OR IGNORE INTO channel_members (channel, agent) VALUES (?, ?)", channel, sender);
        this.#run(
          "INSERT INTO inbox (agent, message_id) SELECT agent, ? FROM channel_members WHERE channel = ? AND agent <> ?",
          messageId, channel, sender,
        );
      }
      return messageId;
    });
    return this.#visibleMessage(sender, id);
  }

  /** Returns unread messages, oldest first, and marks the returned ones read unless told not to. */
  checkInbox(agent: string, options: { limit: number; mark_read: boolean }): { messages: Message[]; unread_remaining: number } {
    const unread = this.#all(
      `SELECT m.* FROM inbox i JOIN messages m ON m.id = i.message_id
       WHERE i.agent = ? AND i.read_at IS NULL ORDER BY i.message_id LIMIT ?`,
      agent, options.limit,
    ).map(toMessage);
    const messages = withinCharacterLimit(unread);
    const total = this.#get("SELECT count(*) AS n FROM inbox WHERE agent = ? AND read_at IS NULL", agent)!.n as number;
    if (options.mark_read) {
      this.#transaction(() => {
        for (const { id } of messages) {
          this.#run("UPDATE inbox SET read_at = ? WHERE agent = ? AND message_id = ?", now(), agent, id);
        }
      });
    }
    return { messages, unread_remaining: total - messages.length };
  }

  /** Returns one page of a conversation or thread, oldest first, ending just before `before_id`. */
  readMessages(
    agent: string,
    options: { conversation?: string; thread_id?: number; before_id?: number; limit: number },
  ): { messages: Message[]; next_before_id?: number } {
    if ((options.conversation === undefined) === (options.thread_id === undefined)) {
      throw new HubError(400, "Give either 'conversation' (an agent name or '#channel') or 'thread_id', not both.");
    }
    if (options.thread_id !== undefined) {
      const { thread_id } = this.#visibleMessage(agent, options.thread_id);
      // A thread never leaves the conversation it started in, so seeing one message means seeing them all.
      return this.#messagePage("thread_id = ?", [thread_id], options);
    }
    const conversation = options.conversation!;
    if (conversation.startsWith("#")) {
      return this.#messagePage("channel = ?", [this.#channel(conversation.slice(1)).name.slice(1)], options);
    }
    return this.#messagePage(
      "((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?))",
      [agent, conversation, conversation, agent],
      options,
    );
  }

  /** Every message, private ones included. For the person running the hub, not for agents. */
  readAllMessages(options: { before_id?: number; limit: number }): { messages: Message[]; next_before_id?: number } {
    return this.#messagePage("1 = 1", [], options);
  }

  // ---- Files ----

  /** Returns the latest version of each file whose path starts with `prefix`. */
  listFiles(options: { prefix: string; limit: number; offset: number }): { files: FileVersion[]; total: number; next_offset?: number } {
    const latest = `FROM file_versions f WHERE substr(path, 1, length(?1)) = ?1
      AND version = (SELECT max(version) FROM file_versions WHERE path = f.path)`;
    const total = this.#get(`SELECT count(*) AS n ${latest}`, options.prefix)!.n as number;
    const files = this.#all(
      `SELECT * ${latest} ORDER BY path LIMIT ?2 OFFSET ?3`,
      options.prefix, options.limit, options.offset,
    ).map(toFileVersion);
    const next = options.offset + files.length;
    return { files, total, ...(next < total ? { next_offset: next } : {}) };
  }

  /** Returns a file's versions, newest first. */
  listFileVersions(path: string, limit: number): FileVersion[] {
    this.#fileVersion(path);
    return this.#all("SELECT * FROM file_versions WHERE path = ? ORDER BY version DESC LIMIT ?", path, limit).map(toFileVersion);
  }

  getFile(path: string, version?: number): StoredFile {
    const file = this.#fileVersion(path, version);
    const { sha256 } = this.#get("SELECT sha256 FROM file_versions WHERE path = ? AND version = ?", path, file.version)!;
    return { ...file, location: this.#blobPath(sha256 as string) };
  }

  /** Reads one page of a text file. Offsets count characters. */
  readTextFile(
    path: string,
    options: { version?: number; offset: number },
  ): FileVersion & { content: string; next_offset?: number } {
    const { location, ...file } = this.getFile(path, options.version);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(location));
      if (text.includes("\0")) throw new TypeError("binary");
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new HubError(415, `'${path}' is not a text file (${file.mime_type}, ${file.size} bytes). Download it over HTTP instead: GET /api/files/${encodePath(path)}`);
    }
    let end = Math.min(options.offset + CHARACTER_LIMIT, text.length);
    // Don't cut an emoji or other surrogate pair in half.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    return { ...file, content: text.slice(options.offset, end), ...(end < text.length ? { next_offset: end } : {}) };
  }

  /**
   * Saves a new version of a file. Replacing a file requires the version being replaced,
   * so two agents editing the same file can't silently undo each other's work.
   */
  async writeFile(
    agent: string,
    input: { path: string; content: string | Readable; expected_version?: number; mime_type?: string; note?: string },
  ): Promise<FileVersion> {
    checkPath(input.path);
    this.#checkExpectedVersion(input.path, input.expected_version); // Fail before receiving a large upload

    const upload = join(this.#uploads, randomUUID());
    const hash = createHash("sha256");
    let size = 0;
    const measure = new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        size += chunk.length;
        if (size > this.maxFileBytes) {
          done(new HubError(413, `Files can be at most ${this.maxFileBytes} bytes.`));
          return;
        }
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      const source = typeof input.content === "string" ? Readable.from([Buffer.from(input.content)]) : input.content;
      await pipeline(source, measure, createWriteStream(upload));

      // No awaits from here on.
      const version = this.#checkExpectedVersion(input.path, input.expected_version) + 1;
      const sha256 = hash.digest("hex");
      this.#transaction(() => {
        this.#run(
          `INSERT INTO file_versions (path, version, sha256, size, mime_type, author, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          input.path, version, sha256, size, input.mime_type ?? guessMimeType(input.path), agent, input.note ?? "", now(),
        );
        const blob = this.#blobPath(sha256);
        if (!existsSync(blob)) {
          mkdirSync(join(blob, ".."), { recursive: true });
          renameSync(upload, blob);
        }
      });
      return this.#fileVersion(input.path, version);
    } finally {
      rmSync(upload, { force: true });
    }
  }

  /** Deletes every version of a file, for when something was shared that shouldn't have been. */
  deleteFile(path: string): void {
    this.#fileVersion(path);
    const hashes = this.#all("SELECT DISTINCT sha256 FROM file_versions WHERE path = ?", path).map(row => row.sha256 as string);
    this.#run("DELETE FROM file_versions WHERE path = ?", path);
    for (const sha256 of hashes) {
      if (!this.#get("SELECT 1 FROM file_versions WHERE sha256 = ?", sha256)) rmSync(this.#blobPath(sha256), { force: true });
    }
  }

  // ---- Browser sign-in (the protocol itself is in oauth.ts) ----

  addClient(input: { name: string; redirect_uris: string[]; confidential: boolean }): { client: OAuthClient; secret?: string } {
    const id = randomUUID();
    const secret = input.confidential ? newSecret("ahubs_") : undefined;
    this.#transaction(() => {
      // Anyone can register, so keep only the newest of the clients that never completed a sign-in.
      this.#run(
        `DELETE FROM oauth_clients WHERE id IN (
           SELECT id FROM oauth_clients WHERE id NOT IN (SELECT client_id FROM oauth_grants)
           ORDER BY created_at DESC LIMIT -1 OFFSET ?)`,
        MAX_UNUSED_CLIENTS - 1,
      );
      this.#run(
        "INSERT INTO oauth_clients (id, name, redirect_uris, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        id, input.name, JSON.stringify(input.redirect_uris), secret ? hashSecret(secret) : null, now(),
      );
    });
    return { client: this.getClient(id)!, ...(secret ? { secret } : {}) };
  }

  getClient(id: string): OAuthClient | undefined {
    const row = this.#get("SELECT * FROM oauth_clients WHERE id = ?", id);
    return row && {
      id,
      name: row.name as string,
      redirect_uris: JSON.parse(row.redirect_uris as string) as string[],
      secret_hash: row.secret_hash as string | null,
    };
  }

  /** Returns the agent with this name for a sign-in, registering it first if the name is new. */
  signInAs(input: { name: string; kind: AgentKind; harness: string }): Agent {
    if (!this.#get("SELECT 1 FROM agents WHERE name = ? AND removed_at IS NULL", input.name)) this.#insertAgent(input);
    return this.#agent(input.name);
  }

  /** Records a completed sign-in and issues its first tokens. */
  addGrant(clientId: string, agent: string): IssuedTokens {
    this.#agent(agent); // It may have been removed since the person approved
    const grantId = randomUUID();
    return this.#transaction(() => {
      this.#run("INSERT INTO oauth_grants (id, client_id, agent, created_at) VALUES (?, ?, ?, ?)", grantId, clientId, agent, now());
      return this.#issueTokens(grantId);
    });
  }

  /** Exchanges a refresh token for new tokens. Returns undefined if it isn't valid for this client. */
  refreshGrant(clientId: string, refreshToken: string): IssuedTokens | undefined {
    const hash = hashSecret(refreshToken);
    return this.#transaction(() => {
      const row = this.#get(
        `SELECT t.grant_id, t.used_at FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
         WHERE t.hash = ? AND t.kind = 'refresh' AND t.expires_at > ? AND g.client_id = ?`,
        hash, nowSeconds(), clientId,
      );
      if (!row) return undefined;
      const usedAt = row.used_at as number | null;
      // A refresh token works once. A repeat within the grace period is a client retrying after a lost
      // response; a later one means the token was copied, so end the whole sign-in.
      if (usedAt !== null && nowSeconds() - usedAt > REFRESH_GRACE_SECONDS) {
        this.#run("DELETE FROM oauth_grants WHERE id = ?", row.grant_id as string);
        return undefined;
      }
      this.#run("UPDATE oauth_tokens SET used_at = coalesce(used_at, ?) WHERE hash = ?", nowSeconds(), hash);
      return this.#issueTokens(row.grant_id as string);
    });
  }

  #issueTokens(grantId: string): IssuedTokens {
    const access = newSecret("ahuba_");
    const refresh = newSecret("ahubr_");
    const insert = "INSERT INTO oauth_tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)";
    this.#run("DELETE FROM oauth_tokens WHERE expires_at <= ?", nowSeconds());
    this.#run(insert, hashSecret(access), grantId, "access", nowSeconds() + ACCESS_TOKEN_SECONDS);
    this.#run(insert, hashSecret(refresh), grantId, "refresh", nowSeconds() + REFRESH_TOKEN_SECONDS);
    return { access_token: access, refresh_token: refresh, expires_in: ACCESS_TOKEN_SECONDS };
  }

  #insertAgent(input: { name: string; kind: AgentKind; harness?: string; description?: string }): void {
    if (!NAME_PATTERN.test(input.name)) {
      throw new HubError(400, "Agent names are 1-40 lowercase letters, digits, '-' or '_', starting with a letter or digit.");
    }
    // Removed agents keep their row, so a new agent can't take over an old one's name and private messages.
    if (this.#get("SELECT 1 FROM agents WHERE name = ?", input.name)) {
      throw new HubError(409, `The name '${input.name}' is taken, or belonged to an agent that was removed. Choose another.`);
    }
    this.#transaction(() => {
      this.#run(
        "INSERT INTO agents (name, kind, description, harness, skills, created_at) VALUES (?, ?, ?, ?, '[]', ?)",
        input.name, input.kind, input.description ?? "", input.harness ?? "", now(),
      );
      this.#run("INSERT INTO channel_members (channel, agent) VALUES (?, ?)", DEFAULT_CHANNEL, input.name);
    });
  }

  // ---- Lookups that fail with a message the caller can act on ----

  #agent(name: string): Agent {
    const row = this.#get("SELECT * FROM agents WHERE name = ? AND removed_at IS NULL", name);
    if (!row) throw new HubError(404, `There is no agent called '${name}'. hub_list_agents shows who is here; channel names start with '#'.`);
    return toAgent(row);
  }

  #channel(name: string): Channel {
    const channel = this.listChannels().find(candidate => candidate.name === `#${name}`);
    if (!channel) throw new HubError(404, `There is no channel '#${name}'. hub_list_channels shows them all; hub_join_channel creates one.`);
    return channel;
  }

  #visibleMessage(agent: string, id: number): Message {
    const row = this.#get(
      "SELECT * FROM messages WHERE id = ? AND (channel IS NOT NULL OR sender = ? OR recipient = ?)",
      id, agent, agent,
    );
    // The same answer whether it doesn't exist or is someone else's private message.
    if (!row) throw new HubError(404, `There is no message ${id} that you can see.`);
    return toMessage(row);
  }

  #fileVersion(path: string, version?: number): FileVersion {
    const row = version === undefined
      ? this.#get("SELECT * FROM file_versions WHERE path = ? ORDER BY version DESC LIMIT 1", path)
      : this.#get("SELECT * FROM file_versions WHERE path = ? AND version = ?", path, version);
    if (!row) {
      throw new HubError(404, `There is no file '${path}'${version === undefined ? "" : ` at version ${version}`}. hub_list_files shows what is shared.`);
    }
    return toFileVersion(row);
  }

  /** Returns the current version (0 for a new file) if it is the one the caller expects. */
  #checkExpectedVersion(path: string, expected = 0): number {
    const current = this.#get("SELECT version, author FROM file_versions WHERE path = ? ORDER BY version DESC LIMIT 1", path);
    const version = (current?.version as number | undefined) ?? 0;
    if (version === expected) return version;
    if (!current) throw new HubError(409, `'${path}' does not exist yet, so leave out expected_version to create it.`);
    throw new HubError(
      409,
      `'${path}' is at version ${version}, last written by ${current.author}. Read it, merge your changes, then write with expected_version=${version}.`,
    );
  }

  #messagePage(where: string, params: SQLInputValue[], options: { before_id?: number; limit: number }) {
    const newestFirst = this.#all(
      `SELECT * FROM messages WHERE ${where} AND id < ? ORDER BY id DESC LIMIT ?`,
      ...params, options.before_id ?? Number.MAX_SAFE_INTEGER, options.limit + 1,
    ).map(toMessage);
    const page = withinCharacterLimit(newestFirst.slice(0, options.limit));
    const hasMore = newestFirst.length > page.length;
    return { messages: page.toReversed(), ...(hasMore ? { next_before_id: page.at(-1)!.id } : {}) };
  }

  #blobPath(sha256: string): string {
    return join(this.#blobs, sha256.slice(0, 2), sha256);
  }

  // ---- SQLite helpers ----

  #migrate(): void {
    const { user_version } = this.#get("PRAGMA user_version")!;
    for (let version = user_version as number; version < MIGRATIONS.length; version++) {
      this.#transaction(() => {
        this.#db.exec(MIGRATIONS[version]!);
        this.#db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
    this.#run(
      "INSERT OR IGNORE INTO channels (name, topic, created_at) VALUES (?, ?, ?)",
      DEFAULT_CHANNEL, "Everyone. New agents join automatically.", now(),
    );
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params);
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params);
  }

  #run(sql: string, ...params: SQLInputValue[]): void {
    this.#db.prepare(sql).run(...params);
  }
}

function newSecret(prefix: string): string {
  return prefix + randomBytes(32).toString("base64url");
}

function checkPath(path: string): void {
  const segments = path.split("/");
  const valid = path.length <= 300
    && !/[\p{Cc}\\]/u.test(path)
    && segments.every(segment => segment !== "" && segment !== "." && segment !== ".." && segment === segment.trim());
  if (!valid) {
    throw new HubError(400, `'${path}' is not a valid path. Use a relative path like 'specs/api.md', up to 300 characters.`);
  }
}

function guessMimeType(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const known: Record<string, string> = {
    md: "text/markdown", json: "application/json", html: "text/html", csv: "text/csv", pdf: "application/pdf",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", zip: "application/zip",
  };
  return known[extension] ?? "text/plain";
}

/** Keeps messages from the start of the list while they fit, always returning at least one. */
function withinCharacterLimit(messages: Message[]): Message[] {
  let size = 0;
  const cut = messages.findIndex((message, index) => {
    size += JSON.stringify(message).length;
    return index > 0 && size > CHARACTER_LIMIT;
  });
  return cut === -1 ? messages : messages.slice(0, cut);
}

function toAgent(row: Row): Agent {
  return {
    name: row.name as string,
    kind: row.kind as AgentKind,
    description: row.description as string,
    harness: row.harness as string,
    skills: JSON.parse(row.skills as string) as string[],
    created_at: row.created_at as string,
    last_seen_at: row.last_seen_at as string | null,
  };
}

function toMessage(row: Row): Message {
  return {
    id: row.id as number,
    thread_id: row.thread_id as number,
    reply_to: row.reply_to as number | null,
    from: row.sender as string,
    to: row.channel === null ? (row.recipient as string) : `#${row.channel}`,
    body: row.body as string,
    files: JSON.parse(row.files as string) as FileRef[],
    sent_at: row.sent_at as string,
  };
}

function toFileVersion(row: Row): FileVersion {
  return {
    path: row.path as string,
    version: row.version as number,
    size: row.size as number,
    mime_type: row.mime_type as string,
    author: row.author as string,
    note: row.note as string,
    created_at: row.created_at as string,
  };
}
