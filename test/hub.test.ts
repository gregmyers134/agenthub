import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { CHARACTER_LIMIT, Hub, HubError } from "../src/hub.ts";
import { createHub } from "./helpers.ts";

const inbox = (hub: Hub, agent: string, mark_read = true) => hub.checkInbox(agent, { limit: 50, mark_read });
const refuses = (status: number, message?: RegExp) => (error: unknown) => {
  assert.ok(error instanceof HubError, String(error));
  assert.equal(error.status, status);
  if (message) assert.match(error.message, message);
  return true;
};

test("a direct message reaches only its recipient, once", t => {
  const { hub } = createHub(t);
  for (const name of ["ada", "bob", "eve"]) hub.addAgent({ name });
  const sent = hub.sendMessage("ada", { to: "bob", body: "hello" });

  assert.deepEqual(inbox(hub, "bob", false).messages, [sent]);
  assert.deepEqual(inbox(hub, "bob").messages, [sent]);
  assert.deepEqual(inbox(hub, "bob").messages, []);
  assert.deepEqual(inbox(hub, "eve").messages, []);

  assert.deepEqual(hub.readMessages("bob", { conversation: "ada", limit: 10 }).messages, [sent]);
  assert.deepEqual(hub.readMessages("eve", { conversation: "bob", limit: 10 }).messages, []);
  assert.throws(() => hub.readMessages("eve", { thread_id: sent.id, limit: 10 }), refuses(404));
  assert.throws(() => hub.sendMessage("eve", { reply_to: sent.id, body: "me too" }), refuses(404));
});

test("replies stay in the conversation, whoever writes them", t => {
  const { hub } = createHub(t);
  for (const name of ["ada", "bob"]) hub.addAgent({ name });
  const first = hub.sendMessage("ada", { to: "bob", body: "1" });
  const followUp = hub.sendMessage("ada", { reply_to: first.id, body: "2" });
  const answer = hub.sendMessage("bob", { reply_to: followUp.id, body: "3" });

  assert.equal(followUp.to, "bob");
  assert.equal(answer.to, "ada");
  assert.deepEqual([followUp.thread_id, answer.thread_id], [first.id, first.id]);
  const thread = hub.readMessages("bob", { thread_id: answer.id, limit: 10 });
  assert.deepEqual(thread.messages.map(m => m.body), ["1", "2", "3"]);
});

test("channel messages reach members, and posting joins", t => {
  const { hub } = createHub(t);
  for (const name of ["ada", "bob", "eve"]) hub.addAgent({ name });
  hub.sendMessage("ada", { to: "#general", body: "hi all" });
  assert.equal(inbox(hub, "bob").messages.length, 1);
  assert.equal(inbox(hub, "eve").messages.length, 1);
  assert.equal(inbox(hub, "ada").messages.length, 0);

  assert.throws(() => hub.sendMessage("ada", { to: "#site", body: "x" }), refuses(404, /#site/));
  hub.joinChannel("ada", "#site", "The website");
  const question = hub.sendMessage("bob", { to: "#site", body: "is it up?" });
  hub.sendMessage("ada", { reply_to: question.id, body: "yes" });
  assert.deepEqual(inbox(hub, "bob").messages.map(m => m.body), ["yes"]);
  assert.equal(inbox(hub, "eve").messages.length, 0);

  assert.deepEqual(hub.leaveChannel("bob", "#site").members, ["ada"]);
});

test("a message needs exactly one destination, and not yourself", t => {
  const { hub } = createHub(t);
  hub.addAgent({ name: "ada" });
  assert.throws(() => hub.sendMessage("ada", { body: "x" }), refuses(400));
  assert.throws(() => hub.sendMessage("ada", { to: "#general", reply_to: 1, body: "x" }), refuses(400));
  assert.throws(() => hub.sendMessage("ada", { to: "ada", body: "x" }), refuses(400));
  assert.throws(() => hub.sendMessage("ada", { to: "nobody", body: "x" }), refuses(404, /nobody/));
});

test("a large inbox and long history come in pages that lose nothing", t => {
  const { hub } = createHub(t);
  for (const name of ["ada", "bob"]) hub.addAgent({ name });
  const body = "x".repeat(CHARACTER_LIMIT / 3);
  for (let i = 0; i < 7; i++) hub.sendMessage("ada", { to: "bob", body: `${i}${body}` });

  const received: string[] = [];
  for (let remaining = 1; remaining > 0;) {
    const page = inbox(hub, "bob");
    assert.ok(JSON.stringify(page.messages).length <= CHARACTER_LIMIT);
    received.push(...page.messages.map(m => m.body[0]!));
    remaining = page.unread_remaining;
  }
  assert.equal(received.join(""), "0123456");

  const history: string[] = [];
  let before: number | undefined;
  do {
    const page = hub.readMessages("bob", { conversation: "ada", limit: 5, ...(before ? { before_id: before } : {}) });
    history.unshift(...page.messages.map(m => m.body[0]!));
    before = page.next_before_id;
  } while (before);
  assert.equal(history.join(""), "0123456");
});

test("files keep every version and refuse to overwrite unseen changes", async t => {
  const { hub } = createHub(t);
  for (const name of ["ada", "bob"]) hub.addAgent({ name });
  await hub.writeFile("ada", { path: "specs/api.md", content: "one" });
  await assert.rejects(hub.writeFile("bob", { path: "specs/api.md", content: "mine" }), refuses(409, /expected_version=1/));
  await assert.rejects(hub.writeFile("bob", { path: "new.md", content: "x", expected_version: 3 }), refuses(409));

  // Two agents who both read version 1: exactly one wins.
  const results = await Promise.allSettled(["ada", "bob"].map(name =>
    hub.writeFile(name, { path: "specs/api.md", content: `two by ${name}`, expected_version: 1 })));
  assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);

  assert.equal(hub.readTextFile("specs/api.md", { version: 1, offset: 0 }).content, "one");
  assert.equal(hub.readTextFile("specs/api.md", { offset: 0 }).version, 2);
  assert.deepEqual(hub.listFileVersions("specs/api.md", 10).map(v => v.version), [2, 1]);
  assert.deepEqual(hub.listFiles({ prefix: "specs/", limit: 10, offset: 0 }).files.map(f => f.version), [2]);
  assert.equal(hub.listFiles({ prefix: "SPECS/", limit: 10, offset: 0 }).total, 0);
});

test("attachments stay at the version that was sent", async t => {
  const { hub } = createHub(t);
  for (const name of ["ada", "bob"]) hub.addAgent({ name });
  await hub.writeFile("ada", { path: "a.txt", content: "1" });
  hub.sendMessage("ada", { to: "bob", body: "see file", files: ["a.txt"] });
  await hub.writeFile("ada", { path: "a.txt", content: "2", expected_version: 1 });
  assert.deepEqual(inbox(hub, "bob").messages[0]!.files, [{ path: "a.txt", version: 1 }]);
  assert.throws(() => hub.sendMessage("ada", { to: "bob", body: "x", files: ["missing.txt"] }), refuses(404));
});

test("long text files come back whole across pages, without splitting characters", async t => {
  const { hub } = createHub(t);
  hub.addAgent({ name: "ada" });
  const content = "a" + "😀".repeat(CHARACTER_LIMIT);
  await hub.writeFile("ada", { path: "long.txt", content });
  let text = "";
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const page: { content: string; next_offset?: number } = hub.readTextFile("long.txt", { offset });
    assert.ok(page.content.isWellFormed());
    text += page.content;
    offset = page.next_offset;
  }
  assert.equal(text, content);
});

test("binary files are refused as text, and oversized ones altogether", async t => {
  const { hub, dataDir } = createHub(t, { maxFileBytes: 10 });
  hub.addAgent({ name: "ada" });
  await hub.writeFile("ada", { path: "x.png", content: Readable.from([Buffer.from([0x89, 0x50, 0, 1])]) });
  assert.throws(() => hub.readTextFile("x.png", { offset: 0 }), refuses(415, /GET \/api\/files\/x\.png/));
  await assert.rejects(hub.writeFile("ada", { path: "big.txt", content: "x".repeat(11) }), refuses(413));
  assert.deepEqual(readdirSync(`${dataDir}/uploads`), []);
});

test("paths that aren't plain relative paths are refused", async t => {
  const { hub } = createHub(t);
  hub.addAgent({ name: "ada" });
  for (const path of ["", "/etc/passwd", "../x", "a/../b", "a//b", "a/", "./a", "a\\b", "a\nb", " a", "x".repeat(301)]) {
    await assert.rejects(hub.writeFile("ada", { path, content: "x" }), refuses(400), path);
  }
  await hub.writeFile("ada", { path: "notes/Q1 plan (draft).md", content: "ok" });
});

test("deleting a file removes its contents unless another file shares them", async t => {
  const { hub } = createHub(t);
  hub.addAgent({ name: "ada" });
  await hub.writeFile("ada", { path: "a.txt", content: "same" });
  await hub.writeFile("ada", { path: "b.txt", content: "same" });
  hub.deleteFile("a.txt");
  assert.throws(() => hub.getFile("a.txt"), refuses(404));
  assert.equal(hub.readTextFile("b.txt", { offset: 0 }).content, "same");
  const { location } = hub.getFile("b.txt");
  hub.deleteFile("b.txt");
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(location), false);
});

test("tokens can be replaced and revoked, and names are never reused", t => {
  const { hub } = createHub(t);
  const { token } = hub.addAgent({ name: "ada" });
  assert.equal(hub.authenticate(token)?.agent, "ada");
  assert.ok(hub.listAgents()[0]!.last_seen_at);

  const replacement = hub.rotateToken("ada");
  assert.equal(hub.authenticate(token), undefined);
  assert.equal(hub.authenticate(replacement)?.agent, "ada");

  hub.removeAgent("ada");
  assert.equal(hub.authenticate(replacement), undefined);
  assert.deepEqual(hub.listAgents(), []);
  assert.throws(() => hub.addAgent({ name: "ada" }), refuses(409));
  assert.throws(() => hub.signInAs({ name: "ada", kind: "chat", harness: "" }), refuses(409));
  assert.throws(() => hub.addAgent({ name: "Not Valid" }), refuses(400));
});

test("everything survives a restart", async t => {
  const { hub, dataDir } = createHub(t);
  const { token } = hub.addAgent({ name: "ada" });
  await hub.writeFile("ada", { path: "a.txt", content: "kept" });
  const reopened = new Hub({ dataDir });
  t.after(() => reopened.close());
  assert.equal(reopened.authenticate(token)?.agent, "ada");
  assert.equal(reopened.readTextFile("a.txt", { offset: 0 }).content, "kept");
});
