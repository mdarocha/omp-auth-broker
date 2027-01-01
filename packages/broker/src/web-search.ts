import type { AuthStorage, Model } from "@oh-my-pi/pi-ai";
import { calculateCost, getBundledModel, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import type { ClientUsageIdentity } from "@oh-my-pi/pi-ai/usage";
import { isRecord } from "./http";
import { recordGatewayUsage } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { tokenUsage } from "@oh-my-pi/pi-ai";

const TOOL_NAME = "web_search";
/** Searches through the provider of the model that answers. */
const HOSTED_ENGINE = "hosted";
/** Uses the Exa key in the vault, or Exa's free tier without one. */
const EXA_ENGINE = "exa";
const PUBLIC_ENGINE = "public";
/** The provider id omp gives search engines. */
const ENGINE_PROVIDER = "web";
const RECENCIES = ["day", "week", "month", "year"] as const;
const MAX_SEARCH_ROUNDS = 5;

type JsonObject = Record<string, unknown>;

export interface SearchContext {
    client: ClientUsageIdentity;
    /** Whether the caller may use a provider's credentials. */
    isAvailable: (provider: string) => boolean;
    model: Model;
    signal: AbortSignal;
    storage: AuthStorage;
}

interface ToolCall {
    function: { arguments: string; name: string };
    id: string;
}

function isToolCall(value: unknown): value is ToolCall {
    return (
        isRecord(value) &&
        typeof value.id === "string" &&
        isRecord(value.function) &&
        typeof value.function.arguments === "string" &&
        typeof value.function.name === "string"
    );
}

/** The model's message in a Chat Completions response, and the tools it calls. */
function readReply(completion: unknown): { calls: ToolCall[]; choice: JsonObject; message: JsonObject } {
    const choice: unknown = isRecord(completion) && Array.isArray(completion.choices) ? completion.choices[0] : {};
    if (!isRecord(choice) || !isRecord(choice.message)) {
        throw new TypeError("The inference router sent no message");
    }
    const { message } = choice;
    return { calls: Array.isArray(message.tool_calls) ? message.tool_calls.filter(isToolCall) : [], choice, message };
}

function isSearchTool(tool: unknown): boolean {
    return isRecord(tool) && tool.type === TOOL_NAME;
}

/** Whether a Chat Completions request has the `web_search` tool, which the client expects the server to run. */
export function wantsWebSearch({ tools }: JsonObject): boolean {
    return Array.isArray(tools) && tools.some(isSearchTool);
}

function searchEngines({ isAvailable, storage }: SearchContext): string[] {
    // Without a key in the vault, Exa's free tier costs nobody anything.
    const mayUseExa = isAvailable(EXA_ENGINE) || storage.keys.source(EXA_ENGINE) === undefined;
    return mayUseExa ? [HOSTED_ENGINE, EXA_ENGINE, PUBLIC_ENGINE] : [HOSTED_ENGINE, PUBLIC_ENGINE];
}

function searchFunction(context: SearchContext): JsonObject {
    return {
        function: {
            description:
                "Search the web for current information. The query supports site:, -site:, after: and before: YYYY-MM-DD, and quoted phrases.",
            name: TOOL_NAME,
            parameters: {
                properties: {
                    provider: {
                        description: "Search engine. Omit it to try all of them in order.",
                        enum: ["auto", ...searchEngines(context)],
                        type: "string",
                    },
                    query: { type: "string" },
                    recency: { description: "Only results this recent.", enum: RECENCIES, type: "string" },
                },
                required: ["query"],
                type: "object",
            },
        },
        type: "function",
    };
}

function searchSettings(context: SearchContext): Settings {
    const [primary, ...fallbacks] = searchEngines(context).map((engine) => `${ENGINE_PROVIDER}/${engine}`);
    return Settings.isolated({
        // For queries about x.com, omp picks xAI whatever the chain says.
        disabledProviders: getBundledProviders().filter(
            (provider) => provider !== ENGINE_PROVIDER && !context.isAvailable(provider),
        ),
        modelRoles: { web: primary },
        "providers.webSearchProviderChoice": true,
        "retry.fallbackChains": { web: fallbacks },
    });
}

/** Counts the tokens of a hosted search, which omp leaves to its session journal. Other engines report none. */
function recordSearchUsage({ model, usage: reported }: SearchResponse, context: SearchContext): void {
    if (!reported) {
        return;
    }

    // Providers search with a cheaper model of their own than the one that asked.
    const searchModel: Model | undefined = getBundledModel(context.model.provider, model ?? context.model.id);
    const billed = searchModel ?? context.model;
    const usage = tokenUsage(reported.inputTokens, reported.outputTokens);
    calculateCost(billed, usage);
    recordGatewayUsage(context.storage, billed, context.client, usage);
}

function parseArguments(json: string): JsonObject {
    try {
        const value: unknown = JSON.parse(json);
        return isRecord(value) ? value : {};
    } catch {
        return {};
    }
}

async function search(call: ToolCall, context: SearchContext): Promise<string> {
    const { provider, query, recency } = parseArguments(call.function.arguments);
    if (typeof query !== "string" || query.trim() === "") {
        return "Error: query must be a non-empty string";
    }

    // Exa reads its options from omp's global settings. Later calls return the same instance.
    await Settings.init({ inMemory: true });
    const { content, details } = await runSearchQuery(
        {
            provider: typeof provider === "string" ? provider : undefined,
            query,
            recency: RECENCIES.find((value) => value === recency),
        },
        {
            authStorage: context.storage,
            sessionModel: context.model,
            settings: searchSettings(context),
            signal: context.signal,
        },
    );
    recordSearchUsage(details.response, context);
    return content.map(({ text }) => text).join("\n");
}

function runSearches(calls: ToolCall[], context: SearchContext): Promise<JsonObject[]> {
    return Promise.all(
        calls.map(async (call) => ({ content: await search(call, context), role: "tool", tool_call_id: call.id })),
    );
}

/** The reply with only the client's own tool calls. */
async function withoutSearches(response: Response): Promise<Response> {
    const completion: unknown = await response.json();
    const { calls, choice, message } = readReply(completion);
    const clientCalls = calls.filter((call) => call.function.name !== TOOL_NAME);
    return Response.json({
        ...(isRecord(completion) ? completion : {}),
        choices: [{ ...choice, message: { ...message, tool_calls: clientCalls } }],
    });
}

/**
 * Answers a Chat Completions request that has the `web_search` tool: offers the model a function instead, runs its
 * searches and asks again, until it replies or calls a tool of the client.
 */
export async function answerWithWebSearch(
    request: JsonObject,
    context: SearchContext,
    complete: (request: JsonObject) => Promise<Response>,
): Promise<Response> {
    const tools = Array.isArray(request.tools) ? request.tools : [];
    const offered = { ...request, tools: [...tools.filter((tool) => !isSearchTool(tool)), searchFunction(context)] };

    const converse = async (messages: unknown[], roundsLeft: number): Promise<Response> => {
        const choice = roundsLeft === 0 ? { tool_choice: "none" } : {};
        const response = await complete({ ...offered, ...choice, messages });
        if (!response.ok) {
            return response;
        }

        const { calls, message } = readReply(await response.clone().json());
        const searches = calls.filter((call) => call.function.name === TOOL_NAME);
        if (searches.length > 0 && searches.length === calls.length && roundsLeft > 0) {
            return converse([...messages, message, ...(await runSearches(searches, context))], roundsLeft - 1);
        }
        // The client cannot answer a search call, and its own calls have to run first. The model can search again after.
        return searches.length > 0 ? withoutSearches(response) : response;
    };

    return converse(Array.isArray(request.messages) ? request.messages : [], MAX_SEARCH_ROUNDS);
}
