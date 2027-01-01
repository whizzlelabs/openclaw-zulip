import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_MODEL_PORT = 4319;
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;
export const MAX_DELAY_MS = 90_000;
export const SCRIPTED_MODEL_ID = "scripted-e2e";

const HOST = "127.0.0.1";
const MAX_LOG_ENTRIES = 500;
const FIXED_REPLY = "Scripted model reply.";
const DELAY_RE = /\[\[e2e:delay=([^\]]*)\]\]/g;
const MEDIA_RE = /\[\[e2e:media=([^\]]*)\]\]/g;
const MARKER_PROMPT_RE = /(?:Include this exact marker in your reply|Reply with this exact test marker):\s*([A-Za-z0-9-]+)/gi;
const MARKER_TOKEN_RE = /\be2e-[a-z0-9-]*-[0-9a-f]{8}\b/gi;

export interface RecognisedDirectives {
  delayMs?: number;
  media?: string;
}

export interface LoggedRequest {
  startTime: number;
  endTime: number | null;
  directives: RecognisedDirectives;
}

export interface ScriptedModelServer {
  /** OpenAI-compatible base URL, including `/v1`. */
  baseUrl: string;
  /** Origin (`http://127.0.0.1:<port>`) for non-model endpoints such as `/requests`. */
  origin: string;
  port: number;
  close: () => Promise<void>;
}

export interface ScriptedModelOptions {
  /** TCP port to bind on 127.0.0.1. Defaults to 0 (ephemeral). */
  port?: number;
  maxBodyBytes?: number;
}

interface StoredRequest extends LoggedRequest {
  markers: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") parts.push(part);
    else if (isRecord(part) && typeof part.text === "string" &&
      (part.type === undefined || part.type === "text" || part.type === "input_text")) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function latestUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isRecord(message) && message.role === "user") return extractTextContent(message.content);
  }
  return "";
}

function lastMatch(pattern: RegExp, text: string): RegExpExecArray | null {
  pattern.lastIndex = 0;
  let last: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) last = match;
  pattern.lastIndex = 0;
  return last;
}

function extractMarker(text: string): string | null {
  const instructed = lastMatch(MARKER_PROMPT_RE, text);
  if (instructed) return instructed[1];
  const token = lastMatch(MARKER_TOKEN_RE, text);
  return token ? token[0] : null;
}

function isValidMediaReference(reference: string): boolean {
  if (reference.length === 0 || reference.length > 2048) return false;
  if (!/^[A-Za-z0-9._~:/+-]+$/.test(reference) || reference.includes("..")) return false;
  return reference.startsWith("/") || reference.startsWith("./") ||
    reference.startsWith("~/") || reference.startsWith("https://");
}

function parseDirectives(text: string): RecognisedDirectives {
  const directives: RecognisedDirectives = {};
  const delayMatch = lastMatch(DELAY_RE, text);
  if (delayMatch) {
    const raw = delayMatch[1].trim();
    if (/^\d+$/.test(raw)) directives.delayMs = Math.min(MAX_DELAY_MS, Number(raw));
  }
  const mediaMatch = lastMatch(MEDIA_RE, text);
  if (mediaMatch && isValidMediaReference(mediaMatch[1])) directives.media = mediaMatch[1];
  return directives;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function sendJson(res: ServerResponse, status: number, payload: unknown, close = false): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...(close ? { connection: "close" } : {}),
  });
  res.end(JSON.stringify(payload));
}

function sendError(res: ServerResponse, status: number, message: string, code: string, close = false): void {
  sendJson(res, status, { error: { message, type: "invalid_request_error", code } }, close);
}

function readBody(req: IncomingMessage, maxBytes: number, onLimit: () => void): Promise<string | null> {
  return new Promise((resolveBody) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      onLimit();
      resolveBody(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      resolveBody(value);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        onLimit();
        req.resume();
        finish(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8"));
    const onError = () => finish(null);
    const onAborted = () => finish(null);
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
  });
}

export async function startScriptedModelServer(options: ScriptedModelOptions = {}): Promise<ScriptedModelServer> {
  const port = options.port ?? 0;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${port}`);
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new Error("maxBodyBytes must be positive");

  const log: StoredRequest[] = [];
  const activeResponses = new Set<ServerResponse>();
  const pendingWaits = new Set<() => void>();
  let closePromise: Promise<void> | null = null;

  const delay = (ms: number): Promise<boolean> => {
    if (ms <= 0) return Promise.resolve(true);
    return new Promise((resolveDelay) => {
      const finish = (completed: boolean) => {
        clearTimeout(timer);
        pendingWaits.delete(cancel);
        resolveDelay(completed);
      };
      const timer = setTimeout(() => finish(true), ms);
      const cancel = () => finish(false);
      pendingWaits.add(cancel);
    });
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.writableEnded) sendError(res, 500, "internal error", "internal_error");
    });
  });
  server.on("clientError", (_err, socket) => {
    const payload = '{"error":{"message":"malformed HTTP request","type":"invalid_request_error"}}';
    if (socket.writable) {
      socket.end(`HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
    } else socket.destroy();
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    activeResponses.add(res);
    res.once("close", () => activeResponses.delete(res));
    const url = new URL(req.url ?? "/", `http://${HOST}`);

    if (req.method === "GET" && url.pathname === "/v1/models") {
      sendJson(res, 200, {
        object: "list",
        data: [{ id: SCRIPTED_MODEL_ID, object: "model", created: 1700000000, owned_by: "scripted-e2e" }],
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/requests") {
      const marker = url.searchParams.get("marker") ?? "";
      const matches = marker ? log.filter((entry) => entry.markers.includes(marker)) : [];
      sendJson(res, 200, {
        count: matches.length,
        requests: matches.map(({ startTime, endTime, directives }) => ({ startTime, endTime, directives })),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const rawBody = await readBody(req, maxBodyBytes, () => {
        sendError(res, 413, `Request body exceeds ${maxBodyBytes} bytes`, "request_too_large", true);
      });
      if (rawBody === null) return;
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        sendError(res, 400, "Malformed JSON body", "invalid_json");
        return;
      }
      if (!isRecord(body) || !Array.isArray(body.messages)) {
        sendError(res, 400, "Expected a JSON object with a messages array", "invalid_request");
        return;
      }

      const userText = latestUserText(body.messages);
      const directives = parseDirectives(userText);
      const marker = extractMarker(userText);
      const entry: StoredRequest = {
        startTime: Date.now(),
        endTime: null,
        directives: { ...directives },
        markers: [...new Set(userText.match(MARKER_TOKEN_RE) ?? [])],
      };
      MARKER_TOKEN_RE.lastIndex = 0;
      log.push(entry);
      if (log.length > MAX_LOG_ENTRIES) log.splice(0, log.length - MAX_LOG_ENTRIES);
      const markEnded = () => { if (entry.endTime === null) entry.endTime = Date.now(); };
      res.once("finish", markEnded);
      res.once("close", markEnded);

      const baseReply = marker ?? FIXED_REPLY;
      const reply = directives.media ? `${baseReply}\nMEDIA:${directives.media}` : baseReply;
      const model = typeof body.model === "string" && body.model ? body.model : SCRIPTED_MODEL_ID;
      const id = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      const usage = {
        prompt_tokens: estimateTokens(userText),
        completion_tokens: estimateTokens(reply),
      };
      const fullUsage = { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens };

      if (directives.delayMs) {
        const completed = await delay(directives.delayMs);
        if (!completed || res.destroyed || res.writableEnded) return;
      }

      if (body.stream === true) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const chunk = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
        const envelope = { id, object: "chat.completion.chunk", created, model };
        chunk({ ...envelope, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        chunk({ ...envelope, choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] });
        chunk({ ...envelope, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        const streamOptions = isRecord(body.stream_options) ? body.stream_options : {};
        if (streamOptions.include_usage === true) chunk({ ...envelope, choices: [], usage: fullUsage });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: fullUsage,
      });
      return;
    }

    sendError(res, 404, "Not found", "not_found");
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => rejectListen(error);
    server.once("error", onError);
    server.listen(port, HOST, () => {
      server.off("error", onError);
      resolveListen();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to determine scripted model address");
  }
  const origin = `http://${HOST}:${address.port}`;

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolveClose, rejectClose) => {
      for (const cancel of [...pendingWaits]) cancel();
      server.close((error) => error ? rejectClose(error) : resolveClose());
      for (const res of [...activeResponses]) {
        if (!res.writableEnded) res.destroy();
      }
      server.closeAllConnections();
    });
    return closePromise;
  };

  return { baseUrl: `${origin}/v1`, origin, port: address.port, close };
}

function isDirectInvocation(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    const entryPath = realpathSync(resolve(process.argv[1]));
    return pathToFileURL(entryPath).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  const rawPort = process.env.E2E_MODEL_PORT ?? String(DEFAULT_MODEL_PORT);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid E2E_MODEL_PORT value: ${rawPort}`);
    process.exit(1);
  }
  const started = await startScriptedModelServer({ port });
  console.log(`Scripted E2E model listening on ${started.baseUrl}`);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void started.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
