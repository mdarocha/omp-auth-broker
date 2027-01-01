import { logger } from "@oh-my-pi/pi-utils";

const FALLBACK_MODELS_HEADER = "x-fallback-models";
/** What the router answers once the client has disconnected. */
const CLIENT_CLOSED_REQUEST = 499;

/** Models the client wants tried, in order, after the one in the request body. */
export function fallbackModels(headers: Headers): string[] {
    return (headers.get(FALLBACK_MODELS_HEADER) ?? "")
        .split(",")
        .map((model) => model.trim())
        .filter((model) => model !== "");
}

/**
 * Answers with the first model that succeeds, or with the last one's error. Any error moves on, 400 included:
 * providers use it for limits of a single model, such as an unsupported parameter or a context that is too long.
 */
export async function answerWithFallback(
    model: string,
    fallbacks: string[],
    answer: (model: string) => Promise<Response>,
): Promise<Response> {
    const response = await answer(model);
    const [next, ...rest] = fallbacks;
    if (response.ok || response.status === CLIENT_CLOSED_REQUEST || next === undefined) {
        return response;
    }

    logger.warn("model failed, trying the next one", { model, next, status: response.status });
    return answerWithFallback(next, rest, answer);
}
