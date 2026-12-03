import { Plugin } from "@opencode/plugin";
import { parse, store } from "@opencode-trace/core";
import { initConfigManager } from "@opencode-trace/core/state";
import { homedir } from "node:os";
import { join } from "node:path";
import { promises as fs } from "node:fs";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

const TRACE_ROOT = join(homedir(), ".opencode-trace");

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "anthropic-api-key",
]);

/**
 * Shared across plugin instances because OpenCode loads plugins per location,
 * while trace sequence numbers are scoped to a session.
 */
const shared = (globalThis.__opencodeTraceState ??= {
  seq: new Map(),
  seenRequests: new WeakSet(),
});

function redactHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADERS.has(key.toLowerCase()) ? "[REDACTED]" : value;
  }
  return out;
}

function headersToObject(headers) {
  const out = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function parseBody(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Provider requests are often gzip-encoded on the wire. */
async function readRequestBody(request) {
  const encoding = (request.headers.get("content-encoding") ?? "").toLowerCase();
  let bytes = Buffer.from(await request.clone().arrayBuffer());
  if (encoding.includes("gzip")) bytes = gunzipSync(bytes);
  else if (encoding.includes("deflate")) bytes = inflateSync(bytes);
  else if (encoding.includes("br")) bytes = brotliDecompressSync(bytes);
  return parseBody(bytes.toString("utf8"));
}

function describePurpose(kind) {
  return kind === "primary" ? "" : `[${kind}]`;
}

/** Read a cloned response body while keeping first/last chunk timestamps. */
async function readResponseBody(response) {
  const clone = response.clone();
  if (!clone.body) {
    const text = await clone.text();
    const now = performance.now();
    return { text, firstAt: now, lastAt: now };
  }

  const reader = clone.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let firstAt = null;
  let lastAt = null;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstAt === null) firstAt = performance.now();
    lastAt = performance.now();
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { text, firstAt, lastAt };
}

export default Plugin.define({
  id: "opencode-trace",
  async setup(ctx) {
    const localDir = join(ctx.location.directory, ".opencode-trace");
    const globalState = await initConfigManager(TRACE_ROOT);
    // Some locations (for example the server's own working directory) are not writable.
    const localState = await initConfigManager(localDir).catch(() => null);
    const pending = new WeakMap();
    const hydrated = new Set();

    const isEnabled = (sessionID) => {
      if (globalState.getGlobalState("global_trace_enabled") === "true") return true;
      if (localState?.getGlobalState("global_trace_enabled") === "true") return true;
      return sessionID ? globalState.getSessionEnabled(sessionID) === true : false;
    };

    const resolveDir = (sessionID) => {
      if (!localState) return TRACE_ROOT;
      const preference =
        (sessionID && globalState.getSessionStoragePreference(sessionID)) ||
        globalState.getStoragePreference();
      return preference === "local" ? localDir : TRACE_ROOT;
    };

    const stateFor = (sessionID) => (resolveDir(sessionID) === localDir && localState ? localState : globalState);

    const writeMetadata = (sessionID, info) => {
      if (!sessionID || !info) return;
      try {
        stateFor(sessionID).updateSessionMetadata(sessionID, {
          title: info.title,
          parentID: info.parentID,
          folderPath: info.location?.directory,
        });
      } catch {
        // Metadata is best-effort.
      }
    };

    const nextSeq = (sessionID) => {
      const seq = (shared.seq.get(sessionID) ?? 0) + 1;
      shared.seq.set(sessionID, seq);
      return seq;
    };

    const appendTimeline = async (meta, record, body) => {
      const usage = parse.extractUsage(record);
      const inputTokens =
        usage && (usage.inputMissTokens !== null || usage.inputHitTokens !== null)
          ? (usage.inputMissTokens ?? 0) + (usage.inputHitTokens ?? 0)
          : null;
      const outputTokens = usage?.outputTokens ?? null;
      const model =
        (body && typeof body === "object" && typeof body.model === "string" && body.model) ||
        meta.model?.id ||
        null;
      const entry = {
        seq: record.id,
        url: record.request.url,
        method: record.request.method,
        purpose: record.purpose,
        requestAt: record.requestAt,
        responseAt: record.error ? null : record.responseAt,
        status: record.error ? 0 : (record.response?.status ?? 0),
        provider: parse.detectProvider(record.request.url) ?? meta.model?.providerID ?? null,
        model,
        inputTokens,
        outputTokens,
        totalDurationMs: new Date(record.responseAt).getTime() - new Date(record.requestAt).getTime(),
      };
      const dir = join(meta.traceDir, meta.sessionID);
      await fs.mkdir(dir, { recursive: true });
      await fs.appendFile(join(dir, "timeline.ndjson"), JSON.stringify(entry) + "\n");
    };

    const persist = async (meta, record, rawText, contentType) => {
      const { sessionID, seq, traceDir } = meta;
      const dir = join(traceDir, sessionID);

      if (rawText && contentType?.includes("text/event-stream")) {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(join(dir, `${seq}.sse`), rawText, "utf8");
      }

      await store.writeRecord(sessionID, seq, record, { traceDir });

      try {
        store.writeParsedCache(sessionID, seq, parse.detectAndParse(record), { traceDir });
      } catch {
        // Parsed cache is optional; the viewer falls back to the raw record.
      }

      await appendTimeline(meta, record, record.response?.body);
    };

    const finalize = async (meta, response) => {
      let rawText = "";
      let body = null;
      let error = null;
      let firstAt = null;
      let lastAt = null;

      try {
        const read = await readResponseBody(response);
        rawText = read.text;
        firstAt = read.firstAt;
        lastAt = read.lastAt;
        body = parseBody(rawText);
      } catch (err) {
        error = { message: err instanceof Error ? err.message : String(err) };
      }

      const requestBody = await meta.requestBody.catch(() => null);
      const record = {
        id: meta.seq,
        purpose: meta.purpose,
        requestAt: meta.requestAt,
        responseAt: new Date().toISOString(),
        request: {
          method: meta.request.method,
          url: meta.request.url,
          headers: redactHeaders(headersToObject(meta.request.headers)),
          body: requestBody,
        },
        response: error
          ? null
          : {
              status: response.status,
              statusText: response.statusText,
              headers: redactHeaders(headersToObject(response.headers)),
              body,
            },
        error,
        requestSentAt: meta.requestSentAt,
        firstTokenAt: firstAt ?? undefined,
        lastTokenAt: lastAt ?? undefined,
      };

      try {
        await persist(meta, record, rawText, response.headers.get("content-type"));
      } catch (err) {
        // Never break the model call because tracing failed.
        console.error("[opencode-trace] failed to persist trace record:", err);
      }
    };

    await ctx.session.hook("http.request", (event) => {
      if (shared.seenRequests.has(event.request)) return;
      shared.seenRequests.add(event.request);
      if (!isEnabled(event.sessionID)) return;

      if (!hydrated.has(event.sessionID)) {
        hydrated.add(event.sessionID);
        void ctx.session
          .get({ sessionID: event.sessionID })
          .then((info) => writeMetadata(event.sessionID, info))
          .catch(() => {});
      }

      pending.set(event.request, {
        sessionID: event.sessionID,
        seq: nextSeq(event.sessionID),
        purpose: describePurpose(event.kind),
        model: event.model,
        requestAt: new Date().toISOString(),
        requestSentAt: performance.now(),
        request: event.request,
        requestBody: readRequestBody(event.request).catch(() => null),
        traceDir: resolveDir(event.sessionID),
      });
    });

    await ctx.session.hook("http.response", (event) => {
      const meta = pending.get(event.request);
      if (!meta) return;
      pending.delete(event.request);
      void finalize(meta, event.response);
    });

    await ctx.tool.transform((editor) => {
      const schema = { type: "object", properties: {}, additionalProperties: false };
      editor.add({
        name: "trace_on",
        description: "Enable trace recording for the current session",
        input: schema,
        execute: async (_input, context) => {
          stateFor(context.sessionID).setSessionEnabled(context.sessionID, true);
          return { content: "Trace recording enabled for this session." };
        },
      });
      editor.add({
        name: "trace_off",
        description: "Disable trace recording for the current session",
        input: schema,
        execute: async (_input, context) => {
          stateFor(context.sessionID).setSessionEnabled(context.sessionID, false);
          return { content: "Trace recording disabled for this session." };
        },
      });
      editor.add({
        name: "trace_status",
        description: "Show trace recording status",
        input: schema,
        execute: async (_input, context) => {
          const sessionID = context.sessionID;
          const globalEnabled = globalState.getGlobalState("global_trace_enabled") === "true";
          const localEnabled = localState?.getGlobalState("global_trace_enabled") === "true";
          const sessionEnabled = globalState.getSessionEnabled(sessionID);
          const traceDir = resolveDir(sessionID);
          return {
            content: [
              "Trace Status:",
              `  Global  : ${globalEnabled ? "ON" : "OFF"}`,
              `  Local   : ${localEnabled ? "ON" : "OFF"}`,
              `  Session : ${sessionEnabled === null ? "not set" : sessionEnabled ? "ON" : "OFF"}`,
              `  Effective: ${isEnabled(sessionID) ? "RECORDING" : "PAUSED"}`,
              `  Storage : ${traceDir === localDir ? "local" : "global"} (${traceDir})`,
            ].join("\n"),
          };
        },
      });
    });

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.created", "session.renamed", "session.forked"],
          signal: controller.signal,
        })) {
          const data = event.data;
          if (!data?.sessionID) continue;
          if (event.type === "session.renamed") {
            writeMetadata(data.sessionID, { title: data.title });
            continue;
          }
          writeMetadata(data.sessionID, data);
          if (data.parentID) {
            stateFor(data.parentID).addSubSession(data.parentID, data.sessionID);
          }
        }
      } catch {
        // Aborted on unload.
      }
    })();

    return () => controller.abort();
  },
});
