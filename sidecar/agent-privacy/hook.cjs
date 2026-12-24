"use strict";
/**
 * Hides threads from agents in a stock T3 Code build.
 *
 * T3 Code's launcher sets NODE_OPTIONS="--require <this file>", so the stock backend loads it.
 * A thread is hidden while it is in the thread group named HIDDEN_GROUP. Its subagents and
 * scheduled tasks are hidden with it. People use the web, desktop and mobile apps over WebSocket,
 * which this never touches; agents use POST /mcp, which is the only thing it filters. With no
 * hidden thread, tool calls pass through unchanged.
 */
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const HIDDEN_GROUP = "hidden from agents";
const CACHE_MS = 500;
const STATE_DIR = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
  "t3code-agent-privacy",
);

// Providers, terminals and tools the backend starts must not inherit this hook.
if (process.env.NODE_OPTIONS) {
  const rest = process.env.NODE_OPTIONS.replace(/--require[= ]("[^"]*"|\S+)/g, (option) =>
    option.includes(__filename) ? "" : option,
  ).trim();
  if (rest) process.env.NODE_OPTIONS = rest;
  else delete process.env.NODE_OPTIONS;
}

const log = (message) => process.stderr.write(`[agent-privacy] ${message}\n`);

// ---- Which threads are hidden --------------------------------------------------------------

const databasePath = () =>
  path.join(process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"), "userdata", "statev2.sqlite");

const THREADS = "orchestration_v2_projection_threads";
const field = (name) => `json_extract(payload_json, '$.${name}')`;
// The CASE is the expression T3 Code indexes, so finding a hidden thread's subagents is a lookup.
const QUERIES = {
  grouped: `SELECT thread_id AS id, ${field("lineage.rootThreadId")} AS root,
      ${field("lineage.parentThreadId")} AS parent, ${field("lineage.relationshipToParent")} AS relation
    FROM ${THREADS} WHERE payload_json LIKE '%' || ?1 || '%' AND lower(trim(${field("group.name")})) = ?1`,
  subagents: `SELECT thread_id AS id, ${field("lineage.parentThreadId")} AS parent FROM ${THREADS}
    WHERE CASE WHEN json_valid(payload_json) THEN ${field("lineage.rootThreadId")} END = ?
      AND ${field("lineage.relationshipToParent")} = 'subagent'`,
  scheduled: `SELECT task_id AS id, thread_id AS thread, json_extract(created_from_json, '$.threadId') AS creator
    FROM scheduled_tasks`,
  inProject: `SELECT thread_id AS id FROM ${THREADS} WHERE project_id = ?`,
  anyGroup: `SELECT 1 FROM ${THREADS} WHERE ${field("group.name")} IS NOT NULL LIMIT 1`,
};
const HID_BEFORE = path.join(STATE_DIR, "has-hidden-threads");

let statements;
let layoutChecked = false;
let cached = { at: -Infinity, rows: [] };
/** Throws when the database cannot answer; callers then refuse. */
const query = (read) => {
  try {
    if (!statements) {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(databasePath(), { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1000");
      statements = Object.fromEntries(
        Object.entries(QUERIES).map(([name, sql]) => [name, db.prepare(sql)]),
      );
    }
    return read(statements);
  } catch (error) {
    statements = undefined;
    throw error;
  }
};

const readHiddenRows = ({ grouped, subagents, scheduled, anyGroup }) => {
  const seeds = grouped.all(HIDDEN_GROUP);
  if (!layoutChecked) {
    if (seeds.length > 0) {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(HID_BEFORE, "");
    } else if (fs.existsSync(HID_BEFORE) && anyGroup.all().length === 0) {
      throw new Error(`no thread has a group any more; if that is right, delete ${HID_BEFORE}`);
    }
    layoutChecked = seeds.length > 0 || !fs.existsSync(HID_BEFORE);
  }
  if (seeds.length === 0) return [];
  const children = new Map();
  for (const root of new Set(seeds.map((seed) => seed.root))) {
    for (const { id, parent } of subagents.all(root)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
    }
  }
  const rows = [];
  for (const seed of seeds) {
    const seen = new Set();
    const queue = [{ id: seed.id, subagentOf: seed.relation === "subagent" ? seed.parent : null }];
    for (const next of queue) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      rows.push({ ...next, hiddenBy: seed.id });
      for (const id of children.get(next.id) ?? []) queue.push({ id, subagentOf: next.id });
    }
  }
  const byThread = Map.groupBy(rows, (row) => row.id);
  for (const { id, thread, creator } of scheduled.all()) {
    for (const owner of new Set([thread, creator])) {
      for (const row of byThread.get(owner) ?? []) rows.push({ ...row, id });
    }
  }
  return rows;
};

/** One row per hidden thread or scheduled task, and the grouped thread that hides it. */
const hiddenRows = () => {
  if (performance.now() - cached.at >= CACHE_MS) {
    cached = { rows: query(readHiddenRows), at: performance.now() };
  }
  return cached.rows;
};

/** A hidden thread and its subagents still reach each other; a parent still reaches its subagent. */
const blockedFor = (caller) => {
  const rows = hiddenRows();
  const family = new Set(rows.filter((row) => row.id === caller).map((row) => row.hiddenBy));
  const allowed = new Set(
    rows
      .filter((row) => caller && (family.has(row.hiddenBy) || row.subagentOf === caller))
      .map((row) => row.id),
  );
  const ids = [...new Set(rows.map((row) => row.id))].filter((id) => !allowed.has(id));
  return { ids, bare: new Set(ids.map(bareId)) };
};

// ---- Who is calling ------------------------------------------------------------------------

const PROBE_HEADER = "x-agent-privacy-probe";
const probeSecret = randomUUID();
const callers = new Map();

const jsonFrames = (text) => {
  const data = text.split(/\r?\n/).filter((line) => line.startsWith("data:"));
  return (data.length > 0 ? data.map((line) => line.slice(5)) : [text]).flatMap((frame) => {
    try {
      return [JSON.parse(frame)];
    } catch {
      return [];
    }
  });
};

/** Asks T3 Code itself, with the caller's own credential, which thread it belongs to. */
const askCaller = (server, req, meta) =>
  new Promise((resolve) => {
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(
        ([name]) => name === "authorization" || name === "accept" || name.startsWith("mcp-"),
      ),
    );
    if (headers["mcp-name"]) headers["mcp-name"] = "t3_thread_list";
    if (headers["mcp-method"]) headers["mcp-method"] = "tools/call";
    const address = server.address();
    const failed = (reason) => {
      log(`could not tell which thread is calling: ${reason}`);
      resolve({ known: false });
    };
    const probe = http.request(
      {
        host: ["::", "0.0.0.0"].includes(address.address) ? "127.0.0.1" : address.address,
        port: address.port,
        path: "/mcp",
        method: "POST",
        timeout: 15_000,
        headers: { ...headers, "content-type": "application/json", [PROBE_HEADER]: probeSecret },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk) => (body += chunk));
        response.on("error", (error) => failed(error.message));
        response.on("end", () => {
          if (response.statusCode === 401 || response.statusCode === 403) {
            return resolve({ known: false, rejected: true });
          }
          const result = jsonFrames(body).find((frame) => frame.id === "agent-privacy")?.result;
          const thread = result?.structuredContent?.currentThreadId;
          if (thread === undefined) return failed(`HTTP ${response.statusCode}`);
          resolve({ known: true, thread });
        });
      },
    );
    probe.on("timeout", () => probe.destroy(new Error("timed out")));
    probe.on("error", (error) => failed(error.message));
    probe.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "agent-privacy",
        method: "tools/call",
        params: {
          name: "t3_thread_list",
          arguments: { allProjects: true, limit: 1 },
          ...(meta && { _meta: meta }),
        },
      }),
    );
  });

const callerOf = (server, req, meta) => {
  const key = createHash("sha256").update(String(req.headers.authorization)).digest("hex");
  if (!callers.has(key)) {
    if (callers.size > 2000) callers.clear();
    const asking = askCaller(server, req, meta);
    callers.set(key, asking);
    void asking.then(({ known }) => known || callers.delete(key));
  }
  return callers.get(key);
};

// ---- What the caller may see ---------------------------------------------------------------

const LINK =
  /^<?(?:\[.*\]\()?<?(?:t3-thread:\/\/|https?:\/\/\S*\/threads\/)([^\s<>()]*)>?\)?>?$/s;

/** One spelling for every way T3 Code writes an id: raw, encoded, prefixed, or inside a link. */
const bareId = (value) => {
  let id = value.trim();
  if (id.length > 2000) return id;
  const link = LINK.exec(id);
  if (link) id = link[1].split(/[?#]/, 1)[0].split("/").filter(Boolean).at(-1) ?? "";
  for (let i = 0; i < 3 && id.includes("%"); i++) {
    try {
      id = decodeURIComponent(id);
    } catch {
      break;
    }
  }
  return id.replace(/^thread_/, "").replace(/^mcp:(?:launch:)?/, "");
};

// A thread that comes from a hidden one is not itself hidden.
const ORIGIN_FIELDS = new Set(["parentThreadId", "forkedFrom"]);

/** Whether a value describes something hidden. Prose that mentions an id does not count. */
const isAbout = (value, blocked) => {
  if (typeof value === "string") return blocked.bare.has(bareId(value));
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some((entry) => isAbout(entry, blocked));
  return Object.entries(value).some(
    ([key, entry]) => !ORIGIN_FIELDS.has(key) && isAbout(entry, blocked),
  );
};

/** Drops list rows about a hidden thread, whatever the tool calls the list or the id field. */
const withoutHidden = (value, blocked) => {
  if (Array.isArray(value)) {
    return value
      .map((row) => withoutHidden(row, blocked))
      .filter((row) => !isAbout(row, blocked));
  }
  if (typeof value !== "object" || value === null) return value;
  let dropped = 0;
  const kept = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      const next = withoutHidden(entry, blocked);
      if (Array.isArray(entry)) dropped += entry.length - next.length;
      return [key, next];
    }),
  );
  if (typeof kept.total === "number") kept.total = Math.max(0, kept.total - dropped);
  return kept;
};

const HIDDEN_MESSAGE =
  "The user hid this thread from agents. Do not look for its contents elsewhere. If they asked you to use it, tell them to take it out of the “Hidden from agents” group.";

const refusal = (message) => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify({ code: "capability_denied", message }) }],
});

/** The message without anything hidden, or undefined for a notification about a hidden thread. */
const filterMessage = (message, blocked) => {
  if (Array.isArray(message)) {
    return message.map((entry) => filterMessage(entry, blocked)).filter(Boolean);
  }
  if (typeof message?.method === "string") {
    return isAbout(message.params, blocked) ? undefined : message;
  }
  if (typeof message?.result !== "object" || message.result === null) return message;
  const { content, ...rest } = message.result;
  const result = withoutHidden(rest, blocked);
  let withheld = isAbout(result, blocked);
  if (Array.isArray(content)) {
    result.content = content.map((part) => {
      if (typeof part?.text !== "string") return part;
      let data;
      try {
        data = JSON.parse(part.text);
      } catch {
        return part;
      }
      if (typeof data !== "object" || data === null) return part;
      const kept = withoutHidden(data, blocked);
      withheld ||= isAbout(kept, blocked);
      return { ...part, text: JSON.stringify(kept) };
    });
  } else if (content !== undefined) result.content = content;
  return { ...message, result: withheld ? refusal(HIDDEN_MESSAGE) : result };
};

/** Filters one JSON-RPC body. What still names a hidden id is prose, so only the id goes. */
const filterJson = (text, blocked) => {
  const spellings = blocked.ids.flatMap((id) => {
    const encoded = encodeURIComponent(id);
    let decoded = id;
    try {
      decoded = decodeURIComponent(id);
    } catch {}
    return [encoded, id, decoded];
  });
  const mentions = spellings.filter((id) => text.includes(id));
  if (mentions.length === 0) return text;
  const kept = filterMessage(JSON.parse(text), blocked);
  if (kept === undefined) return undefined;
  return mentions.reduce((out, id) => out.replaceAll(id, "[hidden thread]"), JSON.stringify(kept));
};

const filterEvent = (event, blocked) => {
  const lines = event.split("\n");
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5));
  if (data.join("").trim() === "") return event;
  const kept = filterJson(data.join("\n"), blocked);
  if (kept === undefined) return ":";
  return [...lines.filter((line) => !line.startsWith("data:")), `data: ${kept.trim()}`].join("\n");
};

/**
 * Rewrites the response on its way out: whole JSON bodies, or one server-sent event at a time.
 * `blockedNow` is asked each time, so a thread hidden while a stream is open leaves the stream.
 */
const filterResponse = (res, blockedNow, withheld) => {
  const { writeHead, write, end } = res;
  const decoder = new (require("node:string_decoder").StringDecoder)("utf8");
  let head;
  let pending = "";
  const headers = () => {
    const given = head?.at(-1);
    const fromHead =
      typeof given !== "object" || given === null
        ? {}
        : Array.isArray(given)
          ? Object.fromEntries(
              Array.isArray(given[0])
                ? given
                : given.flatMap((name, i) => (i % 2 ? [] : [[name, given[i + 1]]])),
            )
          : typeof given.entries === "function"
            ? Object.fromEntries(given.entries())
            : given;
    return Object.fromEntries(
      Object.entries({ ...res.getHeaders(), ...fromHead }).map(([k, v]) => [k.toLowerCase(), v]),
    );
  };
  const isStream = () => String(headers()["content-type"]).startsWith("text/event-stream");
  const text = (chunk, encoding) =>
    chunk === undefined || chunk === null
      ? ""
      : typeof chunk === "string"
        ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8").toString("utf8")
        : decoder.write(Buffer.from(chunk));
  const sendHead = (length) => {
    if (res.headersSent) return;
    const { "content-length": _length, ...rest } = headers();
    res.removeHeader("content-length");
    writeHead.call(res, head?.[0] ?? res.statusCode, {
      ...rest,
      ...(length !== undefined && { "content-length": length }),
    });
  };
  const callbackOf = (args) => args.find((arg) => typeof arg === "function");

  res.writeHead = (...args) => {
    head = args;
    if (isStream()) sendHead();
    return res;
  };
  res.flushHeaders = () => {
    head ??= [res.statusCode];
    if (isStream()) sendHead();
  };
  /** Takes the finished events out of `pending`; the rest waits for more. */
  const takeEvents = (last) => {
    pending = pending.replaceAll("\r\n", "\n");
    const events = pending.split("\n\n");
    pending = last ? "" : events.pop();
    return events
      .filter((event) => event !== "")
      .map((event) => {
        try {
          return `${filterEvent(event, blockedNow())}\n\n`;
        } catch (error) {
          log(`withheld an event it could not check: ${error.message}`);
          return ":\n\n";
        }
      })
      .join("");
  };
  res.write = (chunk, ...rest) => {
    pending += text(chunk, rest[0]);
    const callback = callbackOf(rest);
    if (isStream()) {
      sendHead();
      const events = takeEvents(false);
      if (events) return write.call(res, events, callback);
    }
    if (callback) process.nextTick(callback);
    return true;
  };
  res.end = (...args) => {
    if (typeof args[0] !== "function") pending += text(args[0], args[1]);
    pending += decoder.end();
    let body;
    if (isStream()) body = takeEvents(true);
    else {
      try {
        body = pending.trim() === "" ? pending : (filterJson(pending, blockedNow()) ?? "");
      } catch (error) {
        log(`withheld a response it could not check: ${error.message}`);
        body = withheld;
      }
    }
    sendHead(isStream() ? undefined : Buffer.byteLength(body));
    return end.call(res, body, callbackOf(args));
  };
};

// ---- Wiring --------------------------------------------------------------------------------

const MAX_BODY_BYTES = 16 * 1024 * 1024;
// Everything else is checked, so a method or tool that T3 Code adds later is covered too.
const PLAIN_METHODS = /^(?:initialize|ping|server\/discover|(?:tools|prompts|resources|events)\/list|notifications\/.*)$/;
// Tools that keep working when the database cannot be read: they reach no other thread.
const PLAIN_TOOLS =
  /^(?:delegate_task|task_status|task_cancel|orchestrator_capabilities|tool_search|t3_background_wait|t3_submit_output|t3_feedback|t3_theme_\w+|request_secret|send_to_user|(?:html|preview|device|pull_request|ci)_\w+)$/;

/** The tool a message runs; `tool_call` wraps another one. */
const toolOf = ({ method, params }) => {
  if (method !== "tools/call") return undefined;
  const inner = params?.name === "tool_call" ? params.arguments : params;
  return { name: String(inner?.name).trim(), args: inner?.arguments };
};

const refusalBody = (messages, batch, message) => {
  const replies = messages
    .filter((entry) => entry?.id !== undefined)
    .map(({ id, method }) => ({
      jsonrpc: "2.0",
      id,
      ...(method === "tools/call" ? { result: refusal(message) } : { error: { code: -32000, message } }),
    }));
  return JSON.stringify(batch ? replies : replies[0]) ?? "";
};

/** Why the caller may not send this message, if it may not. */
const reasonToRefuse = (message, blocked) => {
  if (blocked.ids.length === 0) return undefined;
  if (message.method === "events/subscribe") {
    return "The user hid threads from agents, and webhook deliveries cannot leave them out. Use events/poll or events/stream instead.";
  }
  const { _meta, ...params } = message.params ?? {};
  if (isAbout(params, blocked)) return HIDDEN_MESSAGE;
  const tool = toolOf(message);
  if (
    tool?.name === "t3_project_delete" &&
    query(({ inProject }) => inProject.all(String(tool.args?.projectId))).some(({ id }) =>
      blocked.bare.has(bareId(id)),
    )
  ) {
    return "This project holds a thread the user hid from agents, so only they can delete it.";
  }
  return undefined;
};

/** Answers the request here, or returns false so the stock handler answers it. */
const guard = async (server, req, res, body) => {
  if (req.headers[PROBE_HEADER] === probeSecret) return false;
  let parsed;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return false;
  }
  const batch = Array.isArray(parsed);
  const messages = batch ? parsed : [parsed];
  const checked = messages.filter(
    (message) => typeof message?.method === "string" && !PLAIN_METHODS.test(message.method),
  );
  if (checked.length === 0) return false;
  const refuse = (reason) => {
    res.on("error", () => {});
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(refusalBody(messages, batch, reason));
    return true;
  };
  const unreadable =
    "Could not check which threads the user hid from agents. Tell them the agent-privacy hook needs an update for this T3 Code version.";
  try {
    // A stream outlives this check, so it is filtered even when nothing is hidden yet.
    const streams = checked.some((message) => message.method === "events/stream");
    if (hiddenRows().length === 0 && !streams) return false;
    const caller = await callerOf(server, req, checked[0].params?._meta);
    if (res.destroyed) return true;
    const blockedNow = () => blockedFor(caller.thread);
    // T3 Code turns away a bad credential itself, so it learns nothing here.
    if (!caller.rejected) {
      const blocked = blockedNow();
      const reason = checked.map((message) => reasonToRefuse(message, blocked)).find(Boolean);
      if (reason) return refuse(reason);
    }
    delete req.headers["accept-encoding"];
    filterResponse(res, blockedNow, refusalBody(messages, batch, unreadable));
    return false;
  } catch (error) {
    if (checked.every((message) => PLAIN_TOOLS.test(toolOf(message)?.name ?? ""))) return false;
    log(`cannot read hidden threads, refusing: ${error.message}`);
    return refuse(unreadable);
  }
};

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res) {
  if (event === "listening" && /bin\.mjs$/.test(process.argv[1] ?? "")) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(STATE_DIR, "status.json"),
        JSON.stringify({ pid: process.pid, entry: process.argv[1], loadedAt: new Date() }),
      );
    } catch {}
  }
  if (event !== "request" || req.method !== "POST" || req.url.split("?", 1)[0] !== "/mcp") {
    return emit.apply(this, arguments);
  }
  // Node's parser hands body chunks to req.push, so holding them there lets the stock handler
  // later read the body as if it had just arrived.
  const chunks = [];
  let size = 0;
  req.push = (chunk) => {
    if (chunk !== null) {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) return chunks.push(chunk) > 0;
      if (!res.headersSent) res.writeHead(413, { connection: "close" }).end();
      return true;
    }
    if (size > MAX_BODY_BYTES) return false;
    delete req.push;
    guard(this, req, res, Buffer.concat(chunks))
      .catch((error) => {
        log(`refused a request it could not check: ${error.stack}`);
        if (!res.headersSent) res.writeHead(500);
        res.end();
        return true;
      })
      .then((answered) => {
        if (answered) return;
        for (const held of chunks) req.push(held);
        req.push(null);
        emit.call(this, "request", req, res);
      });
    return false;
  };
  return true;
};
