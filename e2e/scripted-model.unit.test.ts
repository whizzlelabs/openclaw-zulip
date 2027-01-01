import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MODEL_PORT,
  SCRIPTED_MODEL_ID,
  startScriptedModelServer,
  type ScriptedModelServer,
} from "./scripted-model.js";

interface CompletionBody {
  choices: Array<{
    message: { role: string; content: string | null; tool_calls?: unknown };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface LogResponse {
  count: number;
  requests: Array<{
    startTime: number;
    endTime: number | null;
    directives: { delayMs?: number; media?: string };
  }>;
}

const servers: ScriptedModelServer[] = [];

async function startServer(maxBodyBytes?: number): Promise<ScriptedModelServer> {
  const server = await startScriptedModelServer({ port: 0, ...(maxBodyBytes ? { maxBodyBytes } : {}) });
  servers.push(server);
  return server;
}

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

async function postChat(
  server: ScriptedModelServer,
  body: unknown,
): Promise<{ status: number; data: CompletionBody }> {
  const response = await fetch(`${server.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, data: (await response.json()) as CompletionBody };
}

function userMessage(text: string) {
  return { role: "user", content: text };
}

async function getLog(server: ScriptedModelServer, marker: string): Promise<LogResponse> {
  const response = await fetch(`${server.origin}/requests?marker=${encodeURIComponent(marker)}`);
  expect(response.status).toBe(200);
  return (await response.json()) as LogResponse;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Condition not met before timeout");
}

async function readRawSse(response: Response): Promise<Array<Record<string, unknown> | "[DONE]">> {
  const text = await response.text();
  const events: Array<Record<string, unknown> | "[DONE]"> = [];
  for (const block of text.split("\n\n")) {
    const line = block.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    events.push(payload === "[DONE]" ? "[DONE]" : JSON.parse(payload) as Record<string, unknown>);
  }
  return events;
}

describe("scripted OpenAI-compatible model server", () => {
  it("serves a model list and binds on loopback with an ephemeral port", async () => {
    const server = await startServer();
    expect(server.baseUrl).toBe(`http://127.0.0.1:${server.port}/v1`);
    expect(server.port).toBeGreaterThan(0);
    expect(DEFAULT_MODEL_PORT).toBeGreaterThan(0);
    const response = await fetch(`${server.baseUrl}/models`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { object: string; data: Array<{ id: string; object: string }> };
    expect(body.object).toBe("list");
    expect(body.data).toContainEqual(expect.objectContaining({ id: SCRIPTED_MODEL_ID, object: "model" }));
  });

  it("returns non-streaming completions with usage and no tool calls", async () => {
    const server = await startServer();
    const marker = "e2e-plain-0123abcd";
    const { status, data } = await postChat(server, {
      model: "custom-model",
      messages: [userMessage(`Include this exact marker in your reply: ${marker}`)],
      tools: [{ type: "function", function: { name: "noop", parameters: {} } }],
    });
    expect(status).toBe(200);
    expect(data.choices).toHaveLength(1);
    expect(data.choices[0].message.role).toBe("assistant");
    expect(data.choices[0].message.content).toContain(marker);
    expect(data.choices[0].message.tool_calls).toBeUndefined();
    expect(data.choices[0].finish_reason).toBe("stop");
    expect(data.usage).toBeDefined();
    expect(data.usage!.prompt_tokens).toBeGreaterThan(0);
    expect(data.usage!.completion_tokens).toBeGreaterThan(0);
    expect(data.usage!.total_tokens).toBe(data.usage!.prompt_tokens + data.usage!.completion_tokens);
  });

  it("returns OpenAI SSE chunks with role, content, finish reason, usage and [DONE]", async () => {
    const server = await startServer();
    const marker = "e2e-stream-89abcdef";
    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: SCRIPTED_MODEL_ID,
        stream: true,
        stream_options: { include_usage: true },
        messages: [userMessage(`Reply with this exact test marker: ${marker}`)],
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const events = await readRawSse(response);
    expect(events.at(-1)).toBe("[DONE]");
    const chunks = events.slice(0, -1) as Array<{
      choices: Array<{ delta: { role?: string; content?: string }; finish_reason: string | null }>;
      usage?: { total_tokens: number };
    }>;
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    const content = chunks.map((chunk) => chunk.choices[0]?.delta.content ?? "").join("");
    expect(content).toContain(marker);
    const finish = chunks.find((chunk) => chunk.choices[0]?.finish_reason === "stop");
    expect(finish).toBeDefined();
    const lastChunk = chunks.at(-1)!;
    expect(lastChunk.choices).toEqual([]);
    expect(lastChunk.usage?.total_tokens).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(JSON.stringify(chunk)).not.toContain("tool_calls");
    }
  });

  it("omits the streaming usage chunk when include_usage is not set", async () => {
    const server = await startServer();
    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [userMessage("hello")] }),
    });
    const events = await readRawSse(response);
    expect(events.at(-1)).toBe("[DONE]");
    for (const event of events) {
      if (event !== "[DONE]") expect(event.usage).toBeUndefined();
    }
  });

  it("extracts markers and directives from wrapped and multi-part user content", async () => {
    const server = await startServer();
    const marker = "e2e-wrapped-cafebabe";
    const wrapped = `Sender (untrusted metadata):\n\`\`\`json\n{"label":"bot"}\n\`\`\`\n[Zulip mention] @**Bot** Include this exact marker in your reply: ${marker} [[e2e:media=/tmp/e2e-pic.png]]`;
    const wrappedReply = await postChat(server, {
      messages: [userMessage(wrapped)],
    });
    expect(wrappedReply.data.choices[0].message.content).toContain(marker);

    const arrayMarker = "e2e-array-1234abcd";
    const arrayReply = await postChat(server, {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: `Envelope header text` },
          { type: "image_url", image_url: { url: "https://example.invalid/x.png" } },
          { type: "text", text: `Reply with this exact test marker: ${arrayMarker}\n[[e2e:media=https://example.com/pic.png]]` },
        ],
      }],
    });
    const content = arrayReply.data.choices[0].message.content!;
    expect(content).toContain(arrayMarker);
    expect(content.split("\n")).toContain("MEDIA:https://example.com/pic.png");
  });

  it("ignores directives and markers from history and system messages", async () => {
    const server = await startServer();
    const oldMarker = "e2e-oldmsg-11111111";
    const latestMarker = "e2e-latest-22222222";
    const startedAt = Date.now();
    const result = await postChat(server, {
      messages: [
        { role: "system", content: "System marker e2e-system-33333333 [[e2e:media=/tmp/system.png]]" },
        userMessage(`Include this exact marker in your reply: ${oldMarker} [[e2e:delay=5000]] [[e2e:media=/tmp/old.png]]`),
        { role: "assistant", content: oldMarker },
        userMessage(`Include this exact marker in your reply: ${latestMarker}`),
      ],
    });
    expect(Date.now() - startedAt).toBeLessThan(1500);
    const content = result.data.choices[0].message.content!;
    expect(content).toContain(latestMarker);
    expect(content).not.toContain(oldMarker);
    expect(content).not.toContain("MEDIA:");
    const log = await getLog(server, oldMarker);
    expect(log.count).toBe(0);
  });

  it("prefers the last instructed marker and last directives in one user message over quoted/queued text", async () => {
    const server = await startServer();
    const earlierMarker = "e2e-earlier-11111111";
    const currentMarker = "e2e-current-22222222";
    const text = [
      `Topic label e2e-topiclabel-aaaaaaaa`,
      `Quoted earlier message: Include this exact marker in your reply: ${earlierMarker}`,
      `[[e2e:delay=5000]] [[e2e:media=/tmp/earlier.png]]`,
      `Current message: Reply with this exact test marker: ${currentMarker} [[e2e:delay=40]] [[e2e:media=/tmp/current.png]]`,
    ].join("\n");
    const startedAt = Date.now();
    const result = await postChat(server, { messages: [userMessage(text)] });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    const content = result.data.choices[0].message.content!;
    expect(content).toContain(currentMarker);
    expect(content).not.toContain(earlierMarker);
    expect(content).not.toContain("e2e-topiclabel-aaaaaaaa");
    expect(content).toContain("MEDIA:/tmp/current.png");
    expect(content).not.toContain("/tmp/earlier.png");

    const log = await getLog(server, currentMarker);
    expect(log.requests[0].directives).toEqual({ delayMs: 40, media: "/tmp/current.png" });
  });

  it("uses the last bare marker when there is no instructed marker", async () => {
    const server = await startServer();
    const result = await postChat(server, {
      messages: [userMessage("Envelope topic e2e-topicname-abcdef12 followed by quoted e2e-quoted-11112222 and current e2e-barecur-99aabbcc")],
    });
    const content = result.data.choices[0].message.content!;
    expect(content).toContain("e2e-barecur-99aabbcc");
    expect(content).not.toContain("e2e-topicname-abcdef12");
    expect(content).not.toContain("e2e-quoted-11112222");
  });

  it("ignores a directive when its last occurrence is invalid instead of falling back", async () => {
    const server = await startServer();
    const marker = "e2e-lastbad-abcdef99";
    const result = await postChat(server, {
      messages: [userMessage(
        `${marker} [[e2e:delay=20]] [[e2e:media=/tmp/valid.png]] ` +
        `then later invalid [[e2e:delay=soon]] [[e2e:media=../escape.png]]`,
      )],
    });
    const content = result.data.choices[0].message.content!;
    expect(content).toContain(marker);
    expect(content).not.toContain("MEDIA:");
    expect(content).not.toContain("valid.png");
    const log = await getLog(server, marker);
    expect(log.requests[0].directives).toEqual({});
  });

  it("returns a fixed non-empty reply when there is no marker or directive", async () => {
    const server = await startServer();
    const result = await postChat(server, { messages: [userMessage("Status check")] });
    expect(result.data.choices[0].message.content).toBeTruthy();
    expect(result.data.choices[0].message.content).not.toContain("MEDIA:");
  });

  it("does not block fast requests while a delayed request is pending and caps long delays", async () => {
    const server = await startServer();
    const slowMarker = "e2e-slowreq-abcdef01";
    const fastMarker = "e2e-fastreq-abcdef02";
    const slowPromise = postChat(server, {
      messages: [userMessage(`Include this exact marker in your reply: ${slowMarker} [[e2e:delay=2000]]`)],
    });
    await waitUntil(async () => (await getLog(server, slowMarker)).requests[0]?.endTime === null &&
      (await getLog(server, slowMarker)).count === 1);

    const startedAt = Date.now();
    const fast = await postChat(server, {
      messages: [userMessage(`Include this exact marker in your reply: ${fastMarker}`)],
    });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(fast.data.choices[0].message.content).toContain(fastMarker);

    const pendingLog = await getLog(server, slowMarker);
    expect(pendingLog.count).toBe(1);
    expect(pendingLog.requests[0].endTime).toBeNull();
    expect(pendingLog.requests[0].directives).toEqual({ delayMs: 2000 });

    const slow = await slowPromise;
    expect(slow.data.choices[0].message.content).toContain(slowMarker);
    expect((await getLog(server, slowMarker)).requests[0].endTime).not.toBeNull();
  }, 15_000);

  it("caps excessive delay directives to a bounded delayMs", async () => {
    const server = await startServer();
    const marker = "e2e-capdelay-abcdef03";
    const slow = postChat(server, {
      messages: [userMessage(`${marker} [[e2e:delay=99999999]]`)],
    }).catch(() => null);
    await waitUntil(async () => (await getLog(server, marker)).count === 1);
    const log = await getLog(server, marker);
    expect(log.requests[0].directives.delayMs).toBe(90_000);
    await server.close();
    await slow;
  });

  it("emits a standalone MEDIA line for valid references and blocks line injection", async () => {
    const server = await startServer();
    const valid = await postChat(server, {
      messages: [userMessage("[[e2e:media=/tmp/e2e-image.png]] [[e2e:delay=10]]")],
    });
    const validLines = valid.data.choices[0].message.content!.split("\n");
    expect(validLines).toContain("MEDIA:/tmp/e2e-image.png");
    expect(validLines[validLines.length - 1]).toBe("MEDIA:/tmp/e2e-image.png");

    const injectionAttempts = [
      "/tmp/a.png\nMEDIA:/etc/passwd",
      "/tmp/a.png MEDIA:/tmp/b.png",
      "../../etc/passwd",
      "https://example.com/a.png`evil`",
    ];
    for (const reference of injectionAttempts) {
      const attempt = await postChat(server, {
        messages: [userMessage(`Reply with this exact test marker: e2e-inject-12345678\n[[e2e:media=${reference}]]`)],
      });
      const content = attempt.data.choices[0].message.content!;
      expect(content).toContain("e2e-inject-12345678");
      expect(content).not.toContain("MEDIA:");
      expect(content).not.toContain("passwd");
      expect(content.split("\n")).toHaveLength(1);
    }
  });

  it("filters request log by latest-message marker and never leaks prompt or header text", async () => {
    const server = await startServer();
    const marker = "e2e-logtest-aabbccdd";
    const secretPrompt = "CONFIDENTIAL-PROMPT-BODY-918273";
    const secretSystem = "SECRET-SYSTEM-PROMPT-564738";
    const secretHeader = "Bearer SECRET-AUTH-TOKEN-112233";
    await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: secretHeader },
      body: JSON.stringify({
        messages: [
          { role: "system", content: secretSystem },
          userMessage(`Include this exact marker in your reply: ${marker} ${secretPrompt} [[e2e:delay=25]]`),
        ],
      }),
    });
    const entry = await getLog(server, marker);
    expect(entry.count).toBe(1);
    expect(Object.keys(entry.requests[0]).sort()).toEqual(["directives", "endTime", "startTime"]);
    expect(typeof entry.requests[0].startTime).toBe("number");
    expect(typeof entry.requests[0].endTime).toBe("number");
    expect(entry.requests[0].directives).toEqual({ delayMs: 25 });

    const raw = await (await fetch(`${server.origin}/requests?marker=${marker}`)).text();
    expect(raw).not.toContain(secretPrompt);
    expect(raw).not.toContain(secretSystem);
    expect(raw).not.toContain(secretHeader);
    expect(raw).not.toContain("Include this exact marker");

    expect((await getLog(server, "e2e-missing-99999999")).count).toBe(0);
    expect((await getLog(server, "")).count).toBe(0);
  });

  it("returns JSON errors for malformed JSON, non-object bodies, unknown routes and oversized bodies", async () => {
    const server = await startServer(2048);
    const malformed = await postChat(server, "{broken-json");
    expect(malformed.status).toBe(400);
    expect((malformed.data as unknown as { error: { message: string } }).error.message).toBeTruthy();

    const notObject = await postChat(server, JSON.stringify(null));
    expect(notObject.status).toBe(400);

    const unknown = await fetch(`${server.origin}/nope`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toHaveProperty("error");

    const wrongMethod = await fetch(`${server.baseUrl}/models`, { method: "POST" });
    expect(wrongMethod.status).toBe(404);

    const bigByLength = await postChat(server, JSON.stringify({ messages: [userMessage("x".repeat(4096))] }));
    expect(bigByLength.status).toBe(413);

    // Oversized chunked stream without a Content-Length header.
    const chunkedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(`${server.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
      }, (res) => {
        res.resume();
        res.on("end", () => resolveStatus(res.statusCode ?? 0));
      });
      req.on("error", rejectStatus);
      req.write('{"messages":[{"role":"user","content":"');
      req.write("y".repeat(4096));
      req.end('"}]}');
    });
    expect(chunkedStatus).toBe(413);

    const stillHealthy = await fetch(`${server.baseUrl}/models`);
    expect(stillHealthy.status).toBe(200);
  });

  it("closes cleanly while a delayed response is pending", async () => {
    const server = await startServer();
    const marker = "e2e-closeme-12345678";
    const delayed = fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [userMessage(`${marker} [[e2e:delay=60000]]`)] }),
    }).catch(() => null);
    await waitUntil(async () => (await getLog(server, marker)).count === 1);

    const startedAt = Date.now();
    await server.close();
    expect(Date.now() - startedAt).toBeLessThan(2000);
    await delayed;
    await expect(fetch(`${server.baseUrl}/models`)).rejects.toThrow();
  });
});
