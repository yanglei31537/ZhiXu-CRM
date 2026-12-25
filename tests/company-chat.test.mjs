import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "../scripts/validation-typescript-loader.mjs";

const { parseChatCommand, parseChatQuery } = await import("../lib/company-chat-input.ts");
const { companyChat, checkChatAccount } = await import("../lib/company-chat.ts");
const { encryptSecret, decryptSecret } = await import("../lib/secrets.ts");
const query = raw => parseChatQuery(new URLSearchParams(raw));
const auth = { user: { id: 8, mustChangePassword: false }, session: { tokenHash: "test-session" } };
const post = { companyId: 3, peerId: 4, clientId: "sample-1", text: "第一行\n第二行" };

test("chat requests bind the signed-in account and reject ambiguous identifiers and cursors", () => {
  const req = value => new Request("https://example.invalid/", { headers: { "X-Zhixu-Account": value } });
  checkChatAccount(req("8"), auth);
  assert.throws(() => checkChatAccount(req("9"), auth), { status: 409 });
  assert.throws(() => checkChatAccount(req("8"), { user: { ...auth.user, mustChangePassword: true } }), { status: 403 });
  for (const invalid of ["companyId=0", "companyId=1&companyId=2", "companyId=1&peerId=3&before=9&after=1",
    "companyId=1&peerId=2&after=-1", "companyId=3&summary=1&peerId=4", "companyId=1&senderId=3",
    "companyId=1&after=3", "companyId=1&peerId=2147483648"]) {
    assert.throws(() => query(invalid), { status: 400 });
  }
  assert.equal(query("companyId=1&peerId=3&after=0").after, 0);
  for (const bad of [{ peerId: true }, { senderId: 9 }, { readThrough: 3 }, { clientId: "!" }, { text: "   " },
    { reply: { id: 1, text: "伪造引用" } }, { replyToId: 0 }, { replyToId: "7" }, { replyToId: null },
    { text: "\ud800" }, { text: "字".repeat(8001) }, { attachment: { name: "a", data: 5 } }]) {
    assert.throws(() => parseChatCommand({ ...post, ...bad }), { status: 400 });
  }
  assert.equal(parseChatCommand({ ...post, text: "😀".repeat(8000) }).text.length, 16000);
  assert.equal(parseChatCommand({ ...post, text: "", attachment: { name: "a.txt", data: "YQ==" } }).text, "");
});

// Only SQL-shaped stubs. A non-matching query fails instead of touching a database.
function stub(handle, { actor = true, peer = true } = {}) {
  return {
    transaction(callback) { return callback(this); },
    prepare(sql) {
      return { bind(...args) {
        const execute = () => {
          if (sql.includes("JOIN sessions")) {
            assert.deepEqual(args, [3, 8, "test-session"]);
            return actor ? { role: "viewer" } : null;
          }
          if (sql.includes("WHERE m.company_id=? AND m.user_id=? FOR SHARE OF m,u")) {
            assert.deepEqual(args, [3, 4]);
            return peer == null ? null : { role: "viewer", active: peer };
          }
          return handle(sql, args);
        };
        return { first: execute, run: execute, all: () => ({ results: execute() }) };
      } };
    },
  };
}

test("no business permission is required but self, non-members and disabled peers cannot receive messages", async () => {
  const command = parseChatCommand(post);
  const fail = () => assert.fail("should not reach messages");
  await assert.rejects(companyChat(stub(fail, { actor: false }), auth, command), { status: 403 });
  await assert.rejects(companyChat(stub(fail), auth, { ...command, peerId: 8 }), { status: 400 });
  await assert.rejects(companyChat(stub(fail, { peer: null }), auth, command), { status: 404 });
  await assert.rejects(companyChat(stub(fail, { peer: false }), auth, command), { status: 409 });
  const summary = await companyChat(stub((sql, args) => {
    assert.match(sql, /recipient_id=\? AND read_at IS NULL/);
    assert.deepEqual(args, [3, 8]);
    return { unread: 2 };
  }), auth, query("companyId=3&summary=1"));
  assert.deepEqual(summary, { unread: 2 });
});

test("read-through is anchored to a message in this pair and touches only incoming unread messages", async () => {
  const input = parseChatCommand({ companyId: 3, peerId: 4, readThrough: 19 });
  await assert.rejects(companyChat(stub(() => null), auth, input), { status: 400 });
  const db = stub((sql, args) => {
    if (sql.startsWith("SELECT id")) {
      assert.deepEqual(args, [3, 19, 8, 4, 4, 8]);
      return { id: 19 };
    }
    assert.match(sql, /recipient_id=\? AND sender_id=\? AND read_at IS NULL AND id<=\?/);
    assert.deepEqual(args, [3, 8, 4, 19]);
  }, { peer: false });
  assert.deepEqual(await companyChat(db, auth, input), { ok: true });
});

function temporaryKey(t) {
  const previous = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  t.after(() => {
    if (previous === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = previous;
  });
}

test("the directory exposes only the latest preview and sums received unread counts", async t => {
  temporaryKey(t);
  const encrypted = await encryptSecret("两行\n消息");
  const db = stub((sql, args) => {
    assert.match(sql, /recipient_id=\? AND read_at IS NULL GROUP BY sender_id/);
    assert.match(sql, /m\.user_id<>\?/);
    assert.deepEqual(args, [3, 8, 8, 8, 3, 8]);
    return [
      { user_id: 4, display_name: "同事甲", username: "user-a", active: false, unread: 3,
        body_encrypted: encrypted, created_at: "2026-05-01T09:00:00Z" },
      { user_id: 5, display_name: "同事乙", username: "user-b", active: true, unread: 0,
        body_encrypted: null, created_at: null },
    ];
  });
  const result = await companyChat(db, auth, query("companyId=3"));
  assert.equal(result.unread, 3);
  assert.deepEqual(result.contacts[0], { id: 4, name: "同事甲", username: "user-a", active: false, unread: 3,
    preview: "两行 消息", at: "2026-05-01T09:00:00.000Z" });
  assert.equal(result.contacts[1].preview, "");
  assert.equal(result.contacts[1].at, null);
});

test("both cursor directions return 50 ascending messages and keep inactive conversations readable", async t => {
  temporaryKey(t);
  const encrypted = await encryptSecret("历史记录");
  for (const forward of [false, true]) {
    const db = stub((sql, args) => {
      if (sql.includes("read_at IS NOT NULL")) {
        assert.deepEqual(args, [3, 8, 4]);
        return null;
      }
      if (!sql.includes("UNION ALL")) {
        assert.match(sql, /SELECT[\s\S]+file/i);
        return [];
      }
      assert.deepEqual(args, [3, 8, 4, 60, 3, 4, 8, 60]);
      assert.ok(sql.includes(forward ? "AND id>?" : "AND id<?"));
      return Array.from({ length: 51 }, (_, i) => ({ id: forward ? 61 + i : 59 - i, sender_id: 4, recipient_id: 8,
        body_encrypted: encrypted, created_at: "2026-05-01T09:00:00+08:00", client_id: "old-" + i }));
    }, { peer: false });
    const page = await companyChat(db, auth, query("companyId=3&peerId=4&" + (forward ? "after=60" : "before=60")));
    assert.equal(page.hasMore, true);
    assert.equal(page.peerReadThrough, 0);
    assert.deepEqual(page.messages.map(row => row.id), Array.from({ length: 50 }, (_, i) => (forward ? 61 : 10) + i));
    assert.equal(page.messages[0].at, "2026-05-01T01:00:00.000Z");
    assert.equal(page.messages[0].text, "历史记录");
  }
});

test("sends use encrypted storage and retries compare original content without revealing another chat", async t => {
  temporaryKey(t);
  let saved, locks = 0;
  const db = stub((sql, args) => {
    if (sql.includes("pg_advisory_xact_lock")) {
      assert.deepEqual(args, ["3:4:8"]);
      locks++;
    } else if (sql.includes("INSERT INTO company_chat_messages")) {
      assert.match(sql, /ON CONFLICT \(company_id,sender_id,client_id\) DO NOTHING/);
      assert.deepEqual(args.slice(0, 4), [3, 8, 4, post.clientId]);
      assert.ok(!args.join(" ").includes(post.text));
      if (saved) return null;
      saved = { id: 10, sender_id: 8, recipient_id: 4, client_id: post.clientId,
        body_encrypted: args[4], created_at: "2026-05-01T09:00:00Z" };
      return saved;
    } else if (sql.includes("FROM company_chat_messages")) {
      assert.deepEqual(args, [3, 8, post.clientId, 4]);
      return saved;
    } else {
      assert.match(sql, /SELECT[\s\S]+file/i);
      return [];
    }
  });
  const send = text => companyChat(db, auth, parseChatCommand({ ...post, text }));
  const first = await send(post.text);
  assert.equal(await decryptSecret(saved.body_encrypted), post.text);
  assert.equal(first.message.text, post.text);
  assert.equal(first.message.readAt, null);
  assert.ok(!("reply" in first.message));
  assert.deepEqual(await send(post.text), first);
  await assert.rejects(send("其他内容"), { status: 409 });
  assert.equal(locks, 3);
});

test("file-only retries use the original name and content, and never insert a second file", async t => {
  temporaryKey(t);
  let row, metadata;
  const db = stub((sql, args) => {
    if (sql.includes("pg_advisory_xact_lock")) return;
    if (sql.startsWith("INSERT INTO company_chat_messages")) {
      if (row) return null;
      row = { id: 40, sender_id: 8, recipient_id: 4, client_id: post.clientId,
        body_encrypted: args[4], created_at: "2026-05-01T09:00:00Z" };
      return row;
    }
    if (sql.startsWith("INSERT INTO company_chat_files")) {
      assert.equal(metadata, undefined);
      assert.deepEqual(args.slice(3), [3, 40]);
      for (const value of args.slice(0, 3)) assert.match(value, /^v1:/);
      metadata = args[0];
      return { message_id: 40 };
    }
    if (sql.includes("FROM company_chat_files")) {
      assert.deepEqual(args, [3, 40]);
      return [{ message_id: 40, metadata_encrypted: metadata }];
    }
    assert.match(sql, /FROM company_chat_messages/);
    return row;
  });
  const send = (name, content) => companyChat(db, auth, parseChatCommand({ ...post, text: "",
    attachment: { name, data: Buffer.from(content).toString("base64") } }));
  const first = await send("记录.txt", "测试");
  assert.equal(first.message.text, "[文件] 记录.txt");
  assert.equal(first.message.file.editable, true);
  assert.equal(first.message.file.size, 6);
  assert.deepEqual(await send("记录.txt", "测试"), first);
  await assert.rejects(send("记录.txt", "已修改"), { status: 409 });
  await assert.rejects(send("改名.txt", "测试"), { status: 409 });
  await assert.rejects(companyChat(db, auth, parseChatCommand({ ...post, text: first.message.text })), { status: 409 });
});

test("empty polls still update the latest outgoing read receipt for this company and peer", async () => {
  let latest = null;
  const db = stub((sql, args) => {
    if (sql.includes("UNION ALL")) {
      assert.deepEqual(args, [3, 8, 4, 111, 3, 4, 8, 111]);
      return [];
    }
    assert.match(sql, /company_id=\? AND sender_id=\? AND recipient_id=\? AND read_at IS NOT NULL\s+ORDER BY id DESC LIMIT 1/);
    assert.deepEqual(args, [3, 8, 4]);
    return latest;
  });
  const poll = () => companyChat(db, auth, query("companyId=3&peerId=4&after=111"));
  assert.deepEqual(await poll(), { messages: [], hasMore: false, peerReadThrough: 0 });
  latest = { id: 109 };
  assert.deepEqual(await poll(), { messages: [], hasMore: false, peerReadThrough: 109 });
});

test("one history query batches distinct reply sources and returns read times only for outgoing messages", async t => {
  temporaryKey(t);
  const body = await encryptSecret("收到");
  const original = await encryptSecret("原文\n  " + "😀".repeat(121));
  const filename = await encryptSecret("[文件] 清单.csv");
  let lookups = 0;
  const db = stub((sql, args) => {
    if (sql.includes("UNION ALL")) {
      assert.match(sql, /created_at,read_at,reply_to_id/);
      return [15, 14, 13].map(id => ({ id, sender_id: id === 14 ? 4 : 8, recipient_id: id === 14 ? 8 : 4,
        client_id: "test-" + id, body_encrypted: body, created_at: "2026-05-01T09:00:00+08:00",
        read_at: id === 15 ? null : "2026-05-01T09:01:00+08:00", reply_to_id: id === 14 ? 6 : 5 }));
    }
    if (sql.includes("read_at IS NOT NULL")) return { id: 13 };
    if (sql.includes("FROM company_chat_files")) return [];
    lookups++;
    assert.match(sql, /company_id=\? AND id IN \(\?,\?\)/);
    assert.match(sql, /\(sender_id=\? AND recipient_id=\?\) OR \(sender_id=\? AND recipient_id=\?\)/);
    assert.deepEqual(args, [3, 5, 6, 8, 4, 4, 8]);
    return [{ id: 5, sender_id: 4, body_encrypted: original }, { id: 6, sender_id: 8, body_encrypted: filename }];
  });
  const page = await companyChat(db, auth, query("companyId=3&peerId=4"));
  assert.equal(lookups, 1);
  assert.equal(page.peerReadThrough, 13);
  assert.deepEqual(page.messages.map(row => row.readAt), ["2026-05-01T01:01:00.000Z", null, null]);
  assert.deepEqual(page.messages[0].reply, { id: 5, senderId: 4, text: "原文 " + "😀".repeat(117) });
  assert.deepEqual(page.messages[1].reply, { id: 6, senderId: 8, text: "[文件] 清单.csv" });
  assert.deepEqual(page.messages[2].reply, page.messages[0].reply);
});

test("replies are scoped to the active conversation and retries cannot change or omit the source", async t => {
  temporaryKey(t);
  let saved;
  const original = await encryptSecret("对方的原文");
  const db = stub((sql, args) => {
    if (sql.includes("AND id IN (")) {
      assert.deepEqual(args, [3, args[1], 8, 4, 4, 8]);
      return args[1] === 89 ? [] : [{ id: args[1], sender_id: 4, body_encrypted: original }];
    }
    if (sql.includes("pg_advisory_xact_lock")) return;
    if (sql.startsWith("INSERT INTO company_chat_messages")) {
      if (saved) return null;
      assert.equal(args[5], 10);
      assert.equal(args.length, 6);
      saved = { id: 19, sender_id: 8, recipient_id: 4, client_id: post.clientId, body_encrypted: args[4],
        created_at: "2026-05-01T09:00:00Z", read_at: null, reply_to_id: args[5] };
      return saved;
    }
    if (sql.includes("FROM company_chat_files")) return [];
    assert.deepEqual(args, [3, 8, post.clientId, 4]);
    return saved;
  });
  const send = patch => companyChat(db, auth, parseChatCommand({ ...post, ...patch }));
  await assert.rejects(send({ replyToId: 89 }), { code: "chat_reply_missing" });
  assert.equal(saved, undefined);
  const first = await send({ replyToId: 10 });
  assert.deepEqual(first.message.reply, { id: 10, senderId: 4, text: "对方的原文" });
  assert.equal(await decryptSecret(saved.body_encrypted), post.text);
  assert.deepEqual(await send({ replyToId: 10 }), first);
  saved.read_at = "2026-05-01T09:01:00Z";
  assert.equal((await send({ replyToId: 10 })).message.readAt, "2026-05-01T09:01:00.000Z");
  await assert.rejects(send({ replyToId: 11 }), { code: "chat_client_conflict" });
  await assert.rejects(send({}), { code: "chat_client_conflict" });
});

test("0090 keeps old rows nullable and references a preceding message in the same company", async () => {
  const migration = name => readFile(new URL("../drizzle-postgres/" + name, import.meta.url), "utf8");
  const journal = JSON.parse(await migration("meta/_journal.json"));
  assert.equal(journal.entries[90].tag, "0090_chat_replies");
  assert.ok(journal.entries[90].when > journal.entries[89].when);
  const sql = await migration("0090_chat_replies.sql");
  assert.match(sql, /ADD COLUMN reply_to_id integer,/);
  assert.match(sql, /FOREIGN KEY \(company_id,reply_to_id\)\s+REFERENCES company_chat_messages\(company_id,id\)/);
  assert.match(sql, /reply_to_id IS NULL OR reply_to_id < id/);
});
