"use strict";
/**
 * Hides threads from agents in a stock T3 Code build.
 *
 * T3 Code's launcher sets NODE_OPTIONS="--require <this file>", so the stock backend loads it.
 * A thread is hidden while it is in the thread group named HIDDEN_GROUP. Subagents of a hidden
 * thread are hidden with it. People use the web, desktop and mobile apps over WebSocket, which
 * this never touches; agents use POST /mcp, which is the only thing it filters. With no hidden
 * thread, every request passes through unchanged.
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

const HIDDEN_THREADS_SQL = `
  WITH RECURSIVE hidden(thread_id, hidden_by, subagent_of, root_id) AS (
    SELECT t.thread_id, t.thread_id,
      CASE WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END,
      json_extract(t.payload_json, '$.lineage.rootThreadId')
    FROM orchestration_v2_projection_threads t
    WHERE t.payload_json LIKE '%' || ?1 || '%'
      AND lower(trim(json_extract(t.payload_json, '$.group.name'))) = ?1
    UNION
    SELECT child.thread_id, hidden.hidden_by, hidden.thread_id, hidden.root_id
    FROM hidden CROSS JOIN orchestration_v2_projection_threads child
      ON json_extract(child.payload_json, '$.lineage.rootThreadId') = hidden.root_id
    WHERE json_extract(child.payload_json, '$.lineage.parentThreadId') = hidden.thread_id
      AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
  )
  SELECT thread_id AS id, hidden_by AS hiddenBy, subagent_of AS subagentOf FROM hidden`;

let statement;
let cached = { at: -Infinity, rows: [] };
/** Throws when the database cannot answer; callers then refuse thread tools. */
const hiddenThreads = () => {
  if (performance.now() - cached.at < CACHE_MS) return cached.rows;
  try {
    if (!statement) {
      const { DatabaseSync } = require("node:sqlite");
      statement = new DatabaseSync(databasePath(), { readOnly: true }).prepare(HIDDEN_THREADS_SQL);
    }
    cached = { at: performance.now(), rows: statement.all(HIDDEN_GROUP) };
    return cached.rows;
  } catch (error) {
    statement = undefined;
    throw error;
  }
};

/** A hidden thread and its subagents still reach each other; a parent still reaches its subagent. */
const blockedFor = (rows, caller) => {
  const family = new Set(rows.filter((row) => row.id === caller).map((row) => row.hiddenBy));
  return new Set(
    rows
      .filter((row) => !(caller && (family.has(row.hiddenBy) || row.subagentOf === caller)))
      .map((row) => row.id),
  );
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
const callerThread = (server, req, meta) => {
  const key = createHash("sha256").update(String(req.headers.authorization)).digest("hex");
  if (callers.has(key)) return Promise.resolve(callers.get(key));
  return new Promise((resolve) => {
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(
        ([name]) => name === "authorization" || name === "accept" || name.startsWith("mcp-"),
      ),
    );
    if (headers["mcp-name"]) headers["mcp-name"] = "t3_thread_list";
    const address = server.address();
    const probe = http.request(
      {
        host: ["::", "0.0.0.0"].includes(address.address) ? "127.0.0.1" : address.address,
        port: address.port,
        path: "/mcp",
        method: "POST",
        timeout: 5000,
        headers: { ...headers, "content-type": "application/json", [PROBE_HEADER]: probeSecret },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk) => (body += chunk));
        response.on("error", () => resolve(undefined));
        response.on("end", () => {
          const result = jsonFrames(body).find((frame) => frame.id === "agent-privacy")?.result;
          const id = result?.structuredContent?.currentThreadId;
          if (id === undefined) {
            log(`could not tell which thread is calling: HTTP ${response.statusCode}`);
            return resolve(undefined);
          }
          if (callers.size > 2000) callers.clear();
          callers.set(key, id);
          resolve(id);
        });
      },
    );
    probe.on("timeout", () => probe.destroy());
    probe.on("error", () => resolve(undefined));
    probe.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "agent-privacy",
        method: "tools/call",
        params: { name: "t3_thread_list", arguments: { limit: 1 }, ...(meta && { _meta: meta }) },
      }),
    );
  });
};

// ---- What the caller may see ---------------------------------------------------------------

/** The thread itself, or a t3-thread:// link to it. Prose that mentions an id is left alone. */
const names = (value, blocked) => {
  if (typeof value === "string") {
    if (blocked.has(value.trim())) return true;
    if (!value.trim().startsWith("t3-thread://")) return false;
    let link = value;
    try {
      link = decodeURIComponent(value);
    } catch {}
    return [...blocked].some((id) => link.includes(id));
  }
  return (
    typeof value === "object" &&
    value !== null &&
    Object.values(value).some((entry) => names(entry, blocked))
  );
};

const isAbout = (row, blocked) =>
  typeof row === "string"
    ? blocked.has(row)
    : typeof row === "object" &&
      row !== null &&
      Object.values(row).some((value) => typeof value === "string" && blocked.has(value));

/** Drops list rows about a hidden thread, whatever the tool calls the list or the id field. */
const withoutHidden = (value, blocked) => {
  if (Array.isArray(value)) {
    return value
      .filter((row) => !isAbout(row, blocked))
      .map((row) => withoutHidden(row, blocked));
  }
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, withoutHidden(entry, blocked)]),
  );
};

const filterText = (text, blocked) => {
  if (![...blocked].some((id) => text.includes(id))) return text;
  try {
    return JSON.stringify(withoutHidden(JSON.parse(text), blocked));
  } catch {
    return "Withheld: this result names a thread the user hid from agents.";
  }
};

const filterMessage = (message, blocked) => {
  if (Array.isArray(message)) return message.map((entry) => filterMessage(entry, blocked));
  const result = message?.result;
  if (typeof result !== "object" || result === null) return message;
  return {
    ...message,
    result: {
      ...result,
      ...(result.structuredContent !== undefined && {
        structuredContent: withoutHidden(result.structuredContent, blocked),
      }),
      ...(Array.isArray(result.content) && {
        content: result.content.map((part) =>
          typeof part?.text === "string" ? { ...part, text: filterText(part.text, blocked) } : part,
        ),
      }),
    },
  };
};

const filterJson = (text, blocked) => {
  if (text.trim() === "") return text;
  return JSON.stringify(filterMessage(JSON.parse(text), blocked));
};

const filterEvent = (event, blocked) =>
  event
    .split("\n")
    .map((line) =>
      line.startsWith("data:") && line.slice(5).trim()
        ? `data: ${filterJson(line.slice(5), blocked)}`
        : line,
    )
    .join("\n");

/** Rewrites the response on its way out: whole JSON bodies, or one server-sent event at a time. */
const filterResponse = (res, blocked) => {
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
  res.write = (chunk, ...rest) => {
    pending += text(chunk, rest[0]);
    if (isStream()) {
      sendHead();
      const complete = pending.lastIndexOf("\n\n");
      if (complete >= 0) {
        const events = pending.slice(0, complete + 2);
        pending = pending.slice(complete + 2);
        return write.call(res, filterEvent(events, blocked), callbackOf(rest));
      }
    }
    const callback = callbackOf(rest);
    if (callback) process.nextTick(callback);
    return true;
  };
  res.end = (...args) => {
    const callback = callbackOf(args);
    if (typeof args[0] !== "function") pending += text(args[0], args[1]);
    let body;
    try {
      body = isStream() ? filterEvent(pending, blocked) : filterJson(pending, blocked);
    } catch (error) {
      log(`withheld a response it could not read: ${error.message}`);
      body = "";
    }
    sendHead(isStream() ? undefined : Buffer.byteLength(body));
    return end.call(res, body, callback);
  };
};

// ---- Wiring --------------------------------------------------------------------------------

const refuse = (res, calls, batch, message) => {
  const replies = calls.map((call) => ({
    jsonrpc: "2.0",
    id: call.id,
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ code: "capability_denied", message }) }],
    },
  }));
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(batch ? replies : replies[0]));
};

/** Answers the request here, or returns so the stock handler answers it. */
const guard = async (server, req, res, body) => {
  if (req.headers[PROBE_HEADER] === probeSecret) return false;
  let message;
  try {
    message = JSON.parse(body.toString("utf8"));
  } catch {
    return false;
  }
  const batch = Array.isArray(message);
  const calls = (batch ? message : [message]).filter((entry) => entry?.method === "tools/call");
  if (calls.length === 0) return false;
  let rows;
  try {
    rows = hiddenThreads();
  } catch (error) {
    if (!calls.some((call) => String(call.params?.name).startsWith("t3_thread_"))) return false;
    log(`cannot read hidden threads, refusing thread tools: ${error.message}`);
    refuse(res, calls, batch, "Could not check which threads the user hid from agents. Tell them the agent-privacy hook needs an update for this T3 Code version.");
    return true;
  }
  if (rows.length === 0) return false;
  const blocked = blockedFor(rows, await callerThread(server, req, calls[0].params?._meta));
  if (blocked.size === 0) return false;
  if (calls.some((call) => names(call.params?.arguments, blocked))) {
    refuse(res, calls, batch, "The user hid this thread from agents. Do not look for its contents elsewhere. If they asked you to use it, tell them to take it out of the “Hidden from agents” group.");
    return true;
  }
  delete req.headers["accept-encoding"];
  filterResponse(res, blocked);
  return false;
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
  req.push = (chunk) => {
    if (chunk !== null) return chunks.push(chunk) > 0;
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
