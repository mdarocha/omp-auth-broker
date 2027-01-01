import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { BrokerSettings } from "../../broker/src/settings";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import { join } from "node:path";
import { seedVaultCredential } from "../../broker/src/testing/mock-mcp-server";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import { tmpdir } from "node:os";
import { validateAcl } from "../../broker/src/acl";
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
const callerUsageSchema = z.object({ caller: z.string(), requests: z.number(), tokens: z.number() });
const requestSchema = z.object({
    caller: z.string(),
    costUsd: z.number().nullable(),
    inputTokens: z.number().nullable(),
    model: z.string().nullable(),
    outputTokens: z.number().nullable(),
    path: z.string(),
    provider: z.string().nullable(),
    status: z.number(),
});
const activitySchema = z.object({ requests: z.array(requestSchema), usage: z.array(callerUsageSchema) });
const clientsSchema = z.object({ clients: z.array(clientSchema) });
const errorSchema = z.object({ error: z.object({ message: z.string() }) });
const functionSchema = z.object({ arguments: z.string(), name: z.string() });
const toolCallSchema = z.object({ function: functionSchema });
const toolMessageSchema = z.object({ tool_calls: z.array(toolCallSchema) });
const toolChoiceSchema = z.object({ message: toolMessageSchema });
const toolReplySchema = z.object({ choices: z.array(toolChoiceSchema) });

const FULL = { "tailscale-user-login": "full@example.com" };
const MEMBER = { "tailscale-user-login": "member@example.com" };
const LIMITED = { "tailscale-user-login": "limited@example.com" };
const CHAINED = { "tailscale-user-login": "chained@example.com" };
const STRANGER = { "tailscale-user-login": "stranger@example.net" };
const TOKENS_PER_REPLY = 18;
const ACL = validateAcl({
    grants: [
        { dst: ["provider:*"], src: ["full@example.com"] },
        { dst: [`provider:${SECOND_PROVIDER}`], src: ["member@example.com"] },
        {
            dst: [`provider:${FIRST_PROVIDER}`],
            limits: [{ tokens: TOKENS_PER_REPLY, window: "1d" }],
            src: ["limited@example.com", "chained@example.com"],
        },
        { dst: [`provider:${SECOND_PROVIDER}`], src: ["chained@example.com"] },
    ],
});

const SEARCH_RESULT = "https://example.com/release-notes";
const SEARCH_TOOL = { type: "web_search" };
const CLIENT_TOOL = { function: { name: "turn_on", parameters: { type: "object" } }, type: "function" };

interface UpstreamToolCall {
    input: unknown;
    name: string;
}

const realFetch = globalThis.fetch;
let app: TestApp;
let upstreamKeys: string[];
let upstreamBodies: string[];
/** Answers of the model providers, in order. Once they run out, every answer is `REPLY`. */
let upstreamReplies: Response[];
/** Hosts other than the model providers that were asked to search. */
let searchedHosts: string[];

function anthropicToolCalls(calls: UpstreamToolCall[]): Response {
    return anthropicStream(
        calls.flatMap(({ input, name }, index) => [
            {
                content_block: { id: `toolu_${index}`, input: {}, name, type: "tool_use" },
                index,
                type: "content_block_start",
            },
            {
                delta: { partial_json: JSON.stringify(input), type: "input_json_delta" },
                index,
                type: "content_block_delta",
            },
            { index, type: "content_block_stop" },
        ]),
        "tool_use",
    );
}

function upstreamError(status: number): Response {
    const error = { message: `upstream said ${status}`, type: "invalid_request_error" };
    return Response.json({ error, type: "error" }, { status });
}

function exaResults(body: string): Response {
    const { id } = z.object({ id: z.string() }).parse(JSON.parse(body));
    const text = JSON.stringify({ results: [{ text: "Out now", title: "Release notes", url: SEARCH_RESULT }] });
    return Response.json({ id, jsonrpc: "2.0", result: { content: [{ text, type: "text" }] } });
}

const TEXT_BLOCK = [
    { content_block: { text: "", type: "text" }, index: 0, type: "content_block_start" },
    { delta: { text: REPLY, type: "text_delta" }, index: 0, type: "content_block_delta" },
    { index: 0, type: "content_block_stop" },
];

function anthropicStream(blocks: { type: string }[] = TEXT_BLOCK, stopReason = "end_turn"): Response {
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
        ...blocks,
        { delta: { stop_reason: stopReason }, type: "message_delta", usage: { output_tokens: 7 } },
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
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.hostname !== "127.0.0.1" && body.includes('"web_search_2')) {
            return upstreamError(400);
        }
        if (url.pathname.endsWith("/messages")) {
            const headers = new Headers(init?.headers);
            upstreamKeys.push(headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "") ?? "");
            upstreamBodies.push(body);
            return upstreamReplies.shift() ?? anthropicStream();
        }
        if (url.hostname !== "127.0.0.1") {
            searchedHosts.push(url.hostname);
            return url.hostname === "mcp.exa.ai" ? exaResults(body) : new Response(null, { status: 503 });
        }
        return realFetch(input, init);
    };
    globalThis.fetch = Object.assign(mockFetch, { preconnect: realFetch.preconnect });
});

afterAll(() => {
    globalThis.fetch = realFetch;
});

interface AppOptions {
    modelFetch?: FetchImpl;
    secondKey?: string;
}

async function startApp(settings?: Omit<BrokerSettings, "port">, options: AppOptions = {}): Promise<void> {
    upstreamKeys = [];
    upstreamBodies = [];
    upstreamReplies = [];
    searchedHosts = [];
    app = await startTestApp({
        modelFetch: options.modelFetch,
        settings,
        seed: async () => {
            await seedVaultCredential(FIRST_PROVIDER, { key: "first-key", type: "api_key" });
            const secondKey = options.secondKey ?? "second-key";
            await seedVaultCredential(SECOND_PROVIDER, { key: secondKey, type: "api_key" });
            if (settings?.acl) {
                await seedVaultCredential("xai", { key: "xai-key", type: "api_key" });
            }
        },
    });
}

afterEach(() => app.close());

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return realFetch(new URL(path, app.baseUrl), {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...headers },
        method: "POST",
    });
}

async function readJson(path: string, headers: Record<string, string> = {}): Promise<unknown> {
    const response = await realFetch(new URL(path, app.baseUrl), { headers });
    expect(response.status).toBe(200);
    return response.json();
}

describe("without an ACL", () => {
    beforeEach(() => startApp());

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

    test("tries the fallback models in order until one answers", async () => {
        upstreamReplies = [upstreamError(400)];
        const response = await post(
            "/v1/chat/completions",
            { ...PROMPT, model: `${FIRST_PROVIDER}/${MODEL}` },
            { "x-fallback-models": ` nobody/unknown , ${SECOND_PROVIDER}/${MODEL},${FIRST_PROVIDER}/${MODEL}` },
        );

        expect(response.status).toBe(200);
        expect(completionSchema.parse(await response.json()).choices[0]?.message.content).toBe(REPLY);
        expect(upstreamKeys).toEqual(["first-key", "second-key"]);
    });

    test("answers with the last error when every fallback model fails", async () => {
        upstreamReplies = [upstreamError(400), upstreamError(403)];
        const response = await post("/v1/messages", PROMPT, { "x-fallback-models": `${SECOND_PROVIDER}/${MODEL}` });

        expect(response.ok).toBe(false);
        expect(errorSchema.parse(await response.json()).error.message).toContain("upstream said 403");
        expect(upstreamKeys).toEqual(["first-key", "second-key"]);
    });

    test("runs web searches for the model and counts all its calls as one request", async () => {
        upstreamReplies = [anthropicToolCalls([{ input: { query: "latest release" }, name: "web_search" }])];
        const response = await post("/v1/chat/completions", { ...PROMPT, tools: [CLIENT_TOOL, SEARCH_TOOL] }, FULL);

        expect(response.status).toBe(200);
        expect(completionSchema.parse(await response.json()).choices[0]?.message.content).toBe(REPLY);
        expect(searchedHosts).toEqual(["mcp.exa.ai"]);
        expect(upstreamBodies).toHaveLength(2);
        expect(upstreamBodies[1]).toContain(SEARCH_RESULT);

        const { requests, usage } = activitySchema.parse(await readJson("/api/activity"));
        expect(requests[0]).toMatchObject({ inputTokens: 22, outputTokens: 14, path: "/v1/chat/completions" });
        expect(usage).toEqual([{ caller: "full@example.com", requests: 2, tokens: 2 * TOKENS_PER_REPLY }]);
    });

    test("hands the client its own tool calls without the searches next to them", async () => {
        upstreamReplies = [
            anthropicToolCalls([
                { input: { query: "latest release" }, name: "web_search" },
                { input: { area: "kitchen" }, name: "turn_on" },
            ]),
        ];
        const response = await post("/v1/chat/completions", { ...PROMPT, tools: [CLIENT_TOOL, SEARCH_TOOL] });

        const calls = toolReplySchema.parse(await response.json()).choices[0]?.message.tool_calls;
        expect(calls?.map((call) => call.function)).toEqual([{ arguments: '{"area":"kitchen"}', name: "turn_on" }]);
        expect(searchedHosts).toEqual([]);
    });

    test("stops a model that keeps searching", async () => {
        const isLooping = { input: { query: "again" }, name: "web_search" };
        upstreamReplies = Array.from({ length: 10 }, () => anthropicToolCalls([isLooping]));
        const response = await post("/v1/chat/completions", { ...PROMPT, tools: [SEARCH_TOOL] });

        expect(response.status).toBe(200);
        expect(upstreamBodies).toHaveLength(6);
    }, 30_000);

    test("refuses web search in a streamed request", async () => {
        const response = await post("/v1/chat/completions", { ...PROMPT, stream: true, tools: [SEARCH_TOOL] });

        expect(response.status).toBe(400);
        expect(errorSchema.parse(await response.json()).error.message).toContain("without streaming");
        expect(upstreamKeys).toEqual([]);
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

    test("keeps the caller's usage in the activity log", async () => {
        await post("/v1/messages", PROMPT, FULL);

        const { usage } = activitySchema.parse(await readJson("/api/activity"));
        expect(usage).toEqual([{ caller: "full@example.com", requests: 1, tokens: TOKENS_PER_REPLY }]);
    });

    test.each([false, true])("keeps what a request used but not what it said, stream: %p", async (stream) => {
        const content = "a prompt that must not be stored";
        const response = await post(
            "/v1/chat/completions",
            { ...PROMPT, messages: [{ content, role: "user" }], stream },
            FULL,
        );
        await response.text();

        const { requests } = activitySchema.parse(await readJson("/api/activity"));
        expect(requests).toEqual([
            {
                caller: "full@example.com",
                costUsd: expect.any(Number),
                inputTokens: 11,
                model: MODEL,
                outputTokens: 7,
                path: "/v1/chat/completions",
                provider: FIRST_PROVIDER,
                status: 200,
            },
        ]);

        const files = ["auth-broker.activity.db", "auth-broker.activity.db-wal"];
        const stored = await Promise.all(files.map((name) => Bun.file(join(getConfigRootDir(), name)).bytes()));
        for (const bytes of stored) {
            expect(Buffer.from(bytes).includes(content)).toBe(false);
        }
    });
});

describe("with an ACL", () => {
    beforeEach(() => startApp({ acl: ACL }));

    test("refuses callers without a grant", async () => {
        for (const headers of [STRANGER, {}]) {
            const inference = await post("/v1/messages", PROMPT, headers);
            expect(inference.status).toBe(403);
            const models = await realFetch(new URL("/v1/models", app.baseUrl), { headers });
            expect(models.status).toBe(403);
        }
        expect(upstreamKeys).toEqual([]);
    });

    test.each([
        { caller: FULL, isGranted: true },
        { caller: MEMBER, isGranted: false },
    ])("searches X only for callers with access to xAI: $isGranted", async ({ caller, isGranted }) => {
        upstreamReplies = [anthropicToolCalls([{ input: { query: "news site:x.com" }, name: "web_search" }])];
        const model = `${SECOND_PROVIDER}/${MODEL}`;
        const response = await post("/v1/chat/completions", { ...PROMPT, model, tools: [SEARCH_TOOL] }, caller);

        expect(response.status).toBe(200);
        expect(searchedHosts.includes("api.x.ai")).toBe(isGranted);
        expect(searchedHosts).toContain("mcp.exa.ai");
    });

    test.each([
        { caller: CHAINED, keys: ["first-key", "second-key"], name: "falls back", status: 200 },
        { caller: LIMITED, keys: ["first-key"], name: "refuses an ungranted fallback", status: 404 },
    ])("$name once the first provider's limit is spent", async ({ caller, keys, status }) => {
        const body = { ...PROMPT, model: `${FIRST_PROVIDER}/${MODEL}` };
        const headers = { ...caller, "x-fallback-models": `${SECOND_PROVIDER}/${MODEL}` };
        await post("/v1/chat/completions", body, headers);
        const response = await post("/v1/chat/completions", body, headers);

        expect(response.status).toBe(status);
        expect(upstreamKeys).toEqual([...keys]);
    });

    test("offers and uses only the granted providers", async () => {
        const { data } = modelsSchema.parse(await readJson("/v1/models", MEMBER));
        expect([...new Set(data.map((model) => model.owned_by))]).toEqual([SECOND_PROVIDER]);

        const bare = await post("/v1/messages", PROMPT, MEMBER);
        expect(bare.status).toBe(200);
        const named = await post("/v1/messages", { ...PROMPT, model: `${FIRST_PROVIDER}/${MODEL}` }, MEMBER);
        expect(named.status).toBe(404);
        expect(upstreamKeys).toEqual(["second-key"]);
    });

    test.each([false, true])("counts usage towards the caller's limit, stream: %p", async (stream) => {
        const body = { ...PROMPT, stream };
        const first = await post("/v1/chat/completions", body, LIMITED);
        expect(first.status).toBe(200);
        await first.text();

        const second = await post("/v1/chat/completions", body, LIMITED);
        expect(second.status).toBe(404);
        const other = await post("/v1/chat/completions", body, FULL);
        expect(other.status).toBe(200);
        expect(upstreamKeys).toEqual(["first-key", "first-key"]);

        const { requests, usage } = activitySchema.parse(await readJson("/api/activity", LIMITED));
        expect(usage).toEqual([{ caller: "limited@example.com", requests: 1, tokens: TOKENS_PER_REPLY }]);
        const statuses = requests.filter(({ path }) => path === "/v1/chat/completions").map(({ status }) => status);
        expect(new Set(statuses)).toEqual(new Set([200, 404]));
    });
});

async function listedModels(headers: Record<string, string>): Promise<string[]> {
    const { data } = modelsSchema.parse(await readJson("/v1/models", headers));
    return data.map(({ id }) => id);
}

// The broker fetches the lists in the background and signals nothing when one lands.
async function waitUntilListed(id: string, headers: Record<string, string>): Promise<void> {
    const deadline = Date.now() + 10_000;
    let listed = await listedModels(headers);
    while (!listed.includes(id)) {
        if (Date.now() > deadline) {
            throw new Error(`${id} was never listed`);
        }
        await Bun.sleep(50);
        listed = await listedModels(headers);
    }
}

describe("with the models the providers list", () => {
    const listedModel = "anthropic/claude-sonnet-9";
    let modelListRequested: PromiseWithResolvers<void>;

    // ZenMux lists one model that no omp version bundles, and every other provider fails.
    const modelFetch: FetchImpl = async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname !== "zenmux.ai" || !url.pathname.endsWith("/models")) {
            return new Response(null, { status: 503 });
        }
        modelListRequested.resolve();
        return Response.json({ data: [{ display_name: "Claude Sonnet 9", id: listedModel, owned_by: "anthropic" }] });
    };

    beforeEach(() => {
        modelListRequested = Promise.withResolvers();
    });

    test("offers a listed model, keeps the bundled ones, and lets only granted callers use it", async () => {
        await startApp({ acl: ACL }, { modelFetch });
        const model = `${SECOND_PROVIDER}/${listedModel}`;
        await waitUntilListed(model, MEMBER);

        expect(await listedModels(MEMBER)).toContain(`${SECOND_PROVIDER}/${MODEL}`);
        expect(await listedModels(FULL)).toContain(`${FIRST_PROVIDER}/${MODEL}`);
        expect(await listedModels(LIMITED)).not.toContain(model);

        const granted = await post("/v1/messages", { ...PROMPT, model }, MEMBER);
        expect(granted.status).toBe(200);
        const refused = await post("/v1/messages", { ...PROMPT, model }, LIMITED);
        expect(refused.status).toBe(404);
        expect(upstreamKeys).toEqual(["second-key"]);
    });

    test("never runs a stored key as a command", async () => {
        const marker = join(tmpdir(), `omp-auth-broker-command-${crypto.randomUUID()}`);
        await startApp(undefined, { modelFetch, secondKey: `!touch ${marker}; echo second-key` });
        await modelListRequested.promise;
        await post("/v1/messages", { ...PROMPT, model: `${SECOND_PROVIDER}/${MODEL}` });

        expect(await Bun.file(marker).exists()).toBe(false);
    });
});
