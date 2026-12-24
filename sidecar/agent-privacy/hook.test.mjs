// Runs the hook against a fake /mcp server and database: node hook.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-privacy-"));
fs.mkdirSync(`${home}/userdata`);
process.env.T3CODE_HOME = home;
process.env.XDG_STATE_HOME = home;
const hook = path.join(import.meta.dirname, "hook.cjs");
createRequire(import.meta.url)(hook);
const http = (await import("node:http")).default;

const db = new DatabaseSync(`${home}/userdata/statev2.sqlite`);
db.exec(`
  CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, payload_json TEXT);
  CREATE INDEX root ON orchestration_v2_projection_threads(
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END);
  CREATE INDEX groups ON orchestration_v2_projection_threads(json_extract(payload_json, '$.group.id'));
  CREATE TABLE scheduled_tasks (task_id TEXT, thread_id TEXT, created_from_json TEXT);`);
const insert = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)");
const GROUP = "Hidden from Agents";
const thread = (id, { parent = null, root = id, group, project = "p-open" } = {}) =>
  insert.run(id, project, JSON.stringify({
    title: group === GROUP ? "Party" : "Work",
    ...(group && { group: { id: "g", name: group } }),
    lineage: { rootThreadId: root, parentThreadId: parent, relationshipToParent: parent && "subagent" },
  }));
const settle = () => new Promise((r) => setTimeout(r, 600));

const OPEN = "mcp:0pen0000-aaaa-4aaa-8aaa-000000000000";
const SECRET = "mcp:5ec2e700-aaaa-4aaa-8aaa-000000000000";
const CHILD = "thread:delegated-task:command%3Amcp%3Ac0000000-aaaa%3Aone";
const GRANDCHILD = "thread:delegated-task:command%3Amcp%3Ac0000000-aaaa%3Atwo-v0.2.0";
thread(OPEN, { group: "Work" });
thread(SECRET, { group: GROUP, project: "p-secret" });
thread(CHILD, { parent: SECRET, root: SECRET, group: GROUP });
thread(GRANDCHILD, { parent: CHILD, root: SECRET });
const everyone = [OPEN, SECRET, CHILD, GRANDCHILD];
db.prepare("INSERT INTO scheduled_tasks VALUES (?, ?, ?)").run("task-secret", null, JSON.stringify({ threadId: SECRET }));
db.prepare("INSERT INTO scheduled_tasks VALUES (?, ?, ?)").run("task-open", OPEN, null);

let transport = "json";
let answer; // (message) => result
let probes = 0;
const revoked = new Set();
const received = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk)).on("end", () => {
    const caller = req.headers.authorization?.split(" ")[1];
    if (!caller || revoked.has(caller)) return res.writeHead(401).end();
    if (req.headers["mcp-method"] === "tools/call" && !req.headers["mcp-name"]) return res.writeHead(400).end();
    const parsed = JSON.parse(body);
    const reply = (message) => {
      const tool = message.params?.name;
      if (message.id === "agent-privacy") {
        probes++;
        // The real server refuses callers outside a thread that name no project.
        if (caller === "client" && !message.params.arguments.allProjects) return { isError: true };
        return { structuredContent: { currentThreadId: caller === "client" ? null : caller, threads: [] } };
      }
      const data = answer?.(message, tool) ?? { ok: true };
      return message.method === "tools/call"
        ? { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] }
        : data;
    };
    const wrap = (message) => ({ jsonrpc: "2.0", id: message.id, result: reply(message) });
    if (parsed.id !== "agent-privacy") received.push(parsed);
    const out = JSON.stringify(Array.isArray(parsed) ? parsed.map(wrap) : wrap(parsed));
    if (transport === "json") {
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(out) });
      return res.end(out);
    }
    const eol = transport === "crlf" ? "\r\n" : "\n";
    const event = Buffer.from(`event: message${eol}data: ${out}${eol}${eol}`);
    const cut = Math.max(event.indexOf(Buffer.from("é")) + 1, 5);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(event.subarray(0, cut));
    setTimeout(() => res.end(event.subarray(cut)), 20);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/mcp`;
const post = (who, body) =>
  fetch(url, { method: "POST", headers: who ? { authorization: `Bearer ${who}` } : {}, body: JSON.stringify(body) });
const rpc = async (who, method, params) => {
  const text = await (await post(who, { jsonrpc: "2.0", id: 1, method, params })).text();
  return JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
};
const call = async (who, name, args = {}) => (await rpc(who, "tools/call", { name, arguments: args })).result;
const refused = async (who, name, args) => assert.equal((await call(who, name, args)).isError, true, `${name} ${JSON.stringify(args)}`);
const allowed = async (who, name, args) => assert.equal((await call(who, name, args)).isError, undefined, `${name} ${JSON.stringify(args)}`);
const clean = (result) => { for (const id of [SECRET, CHILD, GRANDCHILD, "Party"]) assert(!JSON.stringify(result).includes(id), JSON.stringify(result)); };

// Lists, over every transport and for every caller.
answer = () => ({ threads: everyone.map((threadId) => ({ threadId, title: "Party" })), total: 4, note: "é✓" });
for (transport of ["json", "sse", "crlf"]) {
  for (const [who, seen] of [[OPEN, [OPEN]], ["client", [OPEN]], [SECRET, everyone], [CHILD, everyone], [GRANDCHILD, everyone]]) {
    const { structuredContent: got, content } = await call(who, "t3_thread_list");
    assert.deepEqual(got.threads.map((row) => row.threadId), seen, `${transport} ${who}`);
    assert.equal(got.total, seen.length, "the count does not give hidden threads away");
    assert.equal(got.note, "é✓");
    assert.deepEqual(JSON.parse(content[0].text), got);
  }
}
transport = "json";
assert.equal(probes, 5, "each caller is identified once");

// Every way of naming a hidden thread.
answer = undefined;
const bare = SECRET.slice(4);
for (const id of [SECRET, bare, `thread_${SECRET}`, CHILD, decodeURIComponent(CHILD), `t3-thread://v2/env/${SECRET}`,
  `<t3-thread://v2/env/${encodeURIComponent(CHILD)}>`, `[Party (x)](t3-thread://v2/env/${SECRET})`, `https://app.t3.codes/threads/env/${SECRET}?a=1`]) {
  await refused(OPEN, "t3_thread_read", { threadId: id });
  await refused(OPEN, "tool_call", { name: "t3_thread_read", arguments: { threadId: id } });
  await allowed(SECRET, "t3_thread_read", { threadId: id });
}
await refused(OPEN, "t3_thread_wait", { threadIds: [OPEN, GRANDCHILD] });
await refused(OPEN, "run_scheduled_task_now", { taskId: "task-secret" });
await allowed(OPEN, "run_scheduled_task_now", { taskId: "task-open" });
await allowed(SECRET, "run_scheduled_task_now", { taskId: "task-secret" });
await refused(OPEN, "t3_project_delete", { projectId: "p-secret", force: true });
await allowed(OPEN, "t3_thread_send", { threadId: OPEN, message: `compare with ${SECRET} please` });

await allowed(OPEN, "t3_thread_send", { threadId: OPEN, message: `[Note]\ncompare with [old](t3-thread://v2/env/${SECRET})` });

// A title search gives the same answer whether or not a hidden title matched.
for (const args of [{ cursor: 0 }, { cursor: 1 }, { cursor: 0, limit: 1 }]) {
  const totals = [];
  for (const hidden of [[SECRET], []]) {
    const page = hidden.slice(args.cursor);
    answer = () => ({ threads: page.map((threadId) => ({ threadId })), total: hidden.length, nextCursor: null });
    totals.push((await call(OPEN, "t3_thread_list", { allProjects: true, titleContains: "party", ...args })).structuredContent);
  }
  assert.deepEqual(totals[0], totals[1], JSON.stringify(args));
}

// Replies that are not lists of threads.
const hosted = `https://app.t3.codes/threads/env/${encodeURIComponent(GRANDCHILD).replaceAll(".", "%2E")}`;
answer = () => ({ runs: [{ id: "r3", title: "Party", subject: { key: bare } }, { id: "r4", title: "Party", subject: { key: hosted } }, { id: "r2", subject: { key: OPEN } }] });
assert.deepEqual((await call(OPEN, "t3_workflow", { action: "list" })).structuredContent.runs.map((run) => run.id), ["r2"], "short and hosted spellings");
answer = () => ({ quickStart: `Thread 'Party' (${SECRET}) also has this device open.` });
clean(await call(OPEN, "device_open"));
answer = () => ({ runs: [{ id: "r1", title: "Party", subject: { key: SECRET } }, { id: "r2", subject: { key: OPEN } }] });
assert.deepEqual((await call(OPEN, "t3_workflow", { action: "list" })).structuredContent.runs.map((run) => run.id), ["r2"]);
answer = () => ({ run: { title: "Party", subject: { key: SECRET } }, steps: [] });
const single = await call(OPEN, "t3_workflow", { action: "read", runId: "r1" });
assert.equal(single.isError, true);
clean(single);
answer = () => ({ thread: { threadId: OPEN, parentThreadId: SECRET }, items: [{ text: `see ${SECRET} and ${CHILD}` }] });
const visible = await call(OPEN, "t3_thread_read", { threadId: OPEN });
assert.equal(visible.structuredContent.thread.threadId, OPEN, "a mention does not hide a visible thread");
clean(visible);

// Events are not tool calls.
answer = () => ({ events: [SECRET, OPEN].map((threadId) => ({ eventId: "e", data: { type: "thread.run_settled", threadId } })) });
const poll = (await rpc("client", "events/poll", { name: "thread.run_settled" })).result;
assert.deepEqual(poll.events.map((event) => event.data.threadId), [OPEN]);
assert((await rpc("client", "events/subscribe", { name: "thread.run_settled" })).error);

// A newer client that sends Mcp-Method without Mcp-Name is still recognised.
answer = undefined;
const newer = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${CHILD}x`, "mcp-method": "events/poll" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/poll", params: {} }) });
assert.equal(newer.status, 200);
const before = probes;
await call(`${CHILD}x`, "t3_thread_list");
assert.equal(probes, before, "its identity was found and kept");

// Requests that must still behave.
assert.equal((await post(undefined, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_thread_read", arguments: { threadId: SECRET } } })).status, 401);
await allowed("temporary", "t3_thread_read", { threadId: OPEN });
revoked.add("temporary");
assert.equal((await post("temporary", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_thread_read", arguments: { threadId: SECRET } } })).status, 401);
answer = undefined;
const batch = await (await post(OPEN, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "t3_thread_read", arguments: { threadId: SECRET } } }])).json();
assert.deepEqual(batch.map((reply) => reply.id), [1, 2], "every request in a batch is answered");
const big = "x".repeat(3_000_000);
await call(OPEN, "t3_thread_send", { message: big });
assert.equal(received.at(-1).params.arguments.message.length, big.length, "large bodies arrive whole");
assert.equal((await post(OPEN, { pad: "x".repeat(17 * 1024 * 1024) }).catch(() => ({ status: 413 }))).status, 413);

// A stream that is already open drops a thread that is hidden later, and survives odd events.
const LATE = "mcp:1a7e0000-aaaa-4aaa-8aaa-000000000000";
thread(LATE);
server.removeAllListeners("request");
let stream;
server.on("request", (req, res) => {
  req.resume().on("end", () => {
    if (req.headers["x-agent-privacy-probe"]) {
      return res.end(JSON.stringify({ id: "agent-privacy", result: { structuredContent: { currentThreadId: null } } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: not-json\n\n");
    stream = res;
  });
});
const reader = (await post("client2", { jsonrpc: "2.0", id: 1, method: "events/stream", params: {} })).body.getReader();
const next = async () => Buffer.from((await reader.read()).value).toString();
assert.match(await next(), /not-json/);
const event = (threadId) => `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/events/event", params: { data: { threadId } } })}\n\n`;
stream.write(event(LATE));
assert.match(await next(), new RegExp(LATE));
db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.group', json('{\"name\":\"hidden from agents\"}')) WHERE thread_id = ?").run(LATE);
await settle();
stream.write(event(LATE));
assert.equal(await next(), ":\n\n");
stream.end();
server.removeAllListeners("request");
const listReply = (req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk)).on("end", () => {
    const { id } = JSON.parse(body);
    const data = { currentThreadId: null, threads: everyone.map((threadId) => ({ threadId })) };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: data } }));
  });
};
server.on("request", listReply);

// A large hidden group on a large database stays cheap.
db.exec("BEGIN");
for (let i = 0; i < 10_000; i++) thread(`mcp:bulk-${i}`, { parent: i % 5 ? `mcp:bulk-${i - (i % 5)}` : null, root: `mcp:bulk-${i - (i % 5)}`, group: i < 2000 ? GROUP : undefined });
db.exec("COMMIT");
await settle();
await call("client", "t3_thread_list");
await settle();
answer = undefined;
const start = performance.now();
await call("client", "t3_thread_list");
const took = performance.now() - start;
assert(took < 250, `a call with 2,000 hidden threads took ${took.toFixed(0)} ms`);

// Replaying many events does not hold up the app.
server.removeAllListeners("request");
let writing;
server.on("request", (req, res) => {
  req.resume().on("end", () => {
    if (req.headers["x-agent-privacy-probe"]) return res.end(JSON.stringify({ id: "agent-privacy", result: { structuredContent: { currentThreadId: null } } }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const began = performance.now();
    for (let i = 0; i < 1000; i++) res.write(event(i % 2 ? OPEN : "mcp:bulk-0"));
    writing = performance.now() - began;
    res.end();
  });
});
const replay = await (await post("client3", { jsonrpc: "2.0", id: 1, method: "events/stream", params: {} })).text();
assert.equal(replay.match(/0pen0000/g).length, 500);
assert(!replay.includes("bulk"));
server.removeAllListeners("request");
server.on("request", listReply);

// Showing threads again, then a T3 Code version that stores things elsewhere.
db.exec("UPDATE orchestration_v2_projection_threads SET payload_json = json_remove(payload_json, '$.group') WHERE thread_id <> '" + OPEN + "'");
await settle();
assert.equal((await call("client", "t3_thread_list")).structuredContent.threads.length, 4, "unhiding restores it");
db.exec("UPDATE orchestration_v2_projection_threads SET payload_json = json_remove(payload_json, '$.group')");
await settle();
assert.equal((await call("client", "t3_thread_list")).structuredContent.threads.length, 4, "no groups at all is fine");
db.exec("DROP TABLE orchestration_v2_projection_threads");
await settle();
for (const [name, args] of [["t3_thread_search", {}], ["device_open", {}], ["t3_workflow", { action: "list" }], ["tool_call", { name: "t3_thread_list" }]]) await refused("client", name, args);
assert((await rpc("client", "events/poll", {})).error);
await allowed("client", "html_render", {});

const child = (code, env) => execFileSync(process.execPath, ["-e", code], { env: { ...process.env, NODE_OPTIONS: `--require "${hook}"`, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
assert.equal(child("console.log(process.env.NODE_OPTIONS)"), "undefined", "children do not inherit the hook");
db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT)");
const drifted = child(`const http=require("node:http");const s=http.createServer((q,r)=>r.end("{}")).listen(0,"127.0.0.1",async()=>{const r=await fetch("http://127.0.0.1:"+s.address().port+"/mcp",{method:"POST",body:JSON.stringify({id:1,method:"tools/call",params:{name:"t3_thread_list"}})});console.log(await r.text());process.exit()})`);
assert.match(drifted, /needs an update/, "groups stored elsewhere are not taken as nothing hidden");

server.close();
server.closeAllConnections();
fs.rmSync(home, { recursive: true });
console.log(`ok (2,000 hidden of 10,000 threads: ${took.toFixed(0)} ms a call, ${writing.toFixed(0)} ms for 1,000 events)`);
