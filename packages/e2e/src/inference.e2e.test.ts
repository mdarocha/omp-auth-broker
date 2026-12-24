import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { seedVaultCredential } from "../../broker/src/testing/mock-mcp-server";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import { z } from "zod";

// Two providers that share this model id, in omp's priority order.
const MODEL = "anthropic/claude-sonnet-4.5";
const FIRST_PROVIDER = "vercel-ai-gateway";
const SECOND_PROVIDER = "zenmux";
const REPLY = "pong";
const CLIENT_HEADERS = { "x-omp-hostname": "laptop", "x-omp-install-id": "install-e2e" };
const PROMPT = { max_tokens: 64, messages: [{ content: "ping", role: "user" }], model: MODEL };

const textSchema = z.object({ text: z.string() });
const messageSchema = z.object({ content: z.array(textSchema) });
const choiceSchema = z.object({ message: z.object({ content: z.string() }) });
const completionSchema = z.object({ choices: z.array(choiceSchema) });
const modelSchema = z.object({ id: z.string(), owned_by: z.string() });
const modelsSchema = z.object({ data: z.array(modelSchema) });
const providerUsageSchema = z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    provider: z.string(),
    requests: z.number(),
});
const clientSchema = z.object({
    hostname: z.string(),
    installId: z.string(),
    providers: z.array(providerUsageSchema),
});
const clientsSchema = z.object({ clients: z.array(clientSchema) });

const realFetch = globalThis.fetch;
let app: TestApp;
let upstreamKeys: string[];

function anthropicStream(): Response {
    const events = [
        {
            message: {
                content: [],
                id: "msg_e2e",
                model: MODEL,
                role: "assistant",
                stop_reason: null,
                type: "message",
                usage: { input_tokens: 11, output_tokens: 1 },
            },
            type: "message_start",
        },
        { content_block: { text: "", type: "text" }, index: 0, type: "content_block_start" },
        { delta: { text: REPLY, type: "text_delta" }, index: 0, type: "content_block_delta" },
        { index: 0, type: "content_block_stop" },
        { delta: { stop_reason: "end_turn" }, type: "message_delta", usage: { output_tokens: 7 } },
        { type: "message_stop" },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
    });
}

// The broker runs in this process, so this covers every request it makes to a model provider.
beforeAll(() => {
    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/messages")) {
            const headers = new Headers(init?.headers);
            upstreamKeys.push(headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "") ?? "");
            return anthropicStream();
        }
        expect(url.hostname).toBe("127.0.0.1");
        return realFetch(input, init);
    };
    globalThis.fetch = Object.assign(mockFetch, { preconnect: realFetch.preconnect });
});

afterAll(() => {
    globalThis.fetch = realFetch;
});

beforeEach(async () => {
    upstreamKeys = [];
    app = await startTestApp({
        seed: async () => {
            await seedVaultCredential(FIRST_PROVIDER, { key: "first-key", type: "api_key" });
            await seedVaultCredential(SECOND_PROVIDER, { key: "second-key", type: "api_key" });
        },
    });
});

afterEach(() => app.close());

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return realFetch(new URL(path, app.baseUrl), {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...headers },
        method: "POST",
    });
}

async function readJson(path: string): Promise<unknown> {
    const response = await realFetch(new URL(path, app.baseUrl));
    expect(response.status).toBe(200);
    return response.json();
}

test("answers the Anthropic API with the stored credential and records the usage", async () => {
    const response = await post("/v1/messages", PROMPT, { ...CLIENT_HEADERS, "x-api-key": "caller-key" });

    expect(response.status).toBe(200);
    expect(messageSchema.parse(await response.json()).content[0]?.text).toBe(REPLY);
    expect(upstreamKeys).toEqual(["first-key"]);

    const { clients } = clientsSchema.parse(await readJson("/v1/usage/clients"));
    expect(clients).toEqual([
        {
            hostname: "laptop",
            installId: "install-e2e",
            providers: [{ inputTokens: 11, outputTokens: 7, provider: FIRST_PROVIDER, requests: 1 }],
        },
    ]);
});

test("answers the OpenAI API for a model with an Anthropic upstream", async () => {
    const response = await post("/v1/chat/completions", PROMPT);

    expect(response.status).toBe(200);
    expect(completionSchema.parse(await response.json()).choices[0]?.message.content).toBe(REPLY);
});

test("streams and records the usage once the stream ends", async () => {
    const response = await post("/v1/chat/completions", { ...PROMPT, stream: true }, CLIENT_HEADERS);

    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    const body = await response.text();
    expect(body).toContain(REPLY);
    expect(body).toContain("data: [DONE]");

    const { clients } = clientsSchema.parse(await readJson("/v1/usage/clients"));
    expect(clients[0]?.providers[0]).toMatchObject({ outputTokens: 7, requests: 1 });
});

test("moves a bare model id to the next provider when the first is disabled", async () => {
    const disabled = await post("/api/providers/disable", { provider: FIRST_PROVIDER });
    expect(disabled.status).toBe(200);

    const { data } = modelsSchema.parse(await readJson("/v1/models"));
    expect([...new Set(data.map((model) => model.owned_by))]).toEqual([SECOND_PROVIDER]);
    expect(data.map((model) => model.id)).toContain(`${SECOND_PROVIDER}/${MODEL}`);

    const bare = await post("/v1/messages", PROMPT);
    expect(bare.status).toBe(200);
    expect(upstreamKeys).toEqual(["second-key"]);

    const named = await post("/v1/messages", { ...PROMPT, model: `${FIRST_PROVIDER}/${MODEL}` });
    expect(named.status).toBe(404);
});

test("refuses cross-site requests and foreign Host headers without calling a provider", async () => {
    const crossSite = await post("/v1/messages", PROMPT, { "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);

    const foreignHost = await post("/v1/messages", PROMPT, { host: "attacker.example" });
    expect(foreignHost.status).toBe(421);

    expect(upstreamKeys).toEqual([]);
});
