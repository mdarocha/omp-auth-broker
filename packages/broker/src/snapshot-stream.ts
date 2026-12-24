import { errorMessage, isRecord } from "./http";
import type { AccessControl } from "./access";
import type { Caller } from "./identity";
import { filterSnapshot } from "./snapshot-filter";
import { logger } from "@oh-my-pi/pi-utils";
import { proxyToBroker } from "./proxy";
import { readSseEvents } from "@oh-my-pi/pi-utils/stream";

const ENCODER = new TextEncoder();
const KEEPALIVE = ENCODER.encode(": keepalive\n\n");

interface SnapshotStreamOptions {
    access: AccessControl;
    brokerBase: string;
    caller: Caller | undefined;
    request: Request;
}

function encodeFrame(kind: string, body: Record<string, unknown>): Uint8Array {
    return ENCODER.encode(`event: ${kind}\ndata: ${JSON.stringify({ ...body, kind })}\n\n`);
}

/** Turns the internal broker's frames into the ones a caller may see. */
class CallerFrames {
    readonly #options: SnapshotStreamOptions;
    readonly #servedIds = new Set<unknown>();
    #servedKey = "";

    constructor(options: SnapshotStreamOptions) {
        this.#options = options;
    }

    translate(event: Record<string, unknown>): Uint8Array | undefined {
        switch (event.kind) {
            case "snapshot": {
                return this.#snapshot(event);
            }
            case "entry": {
                return this.#entry(event);
            }
            case "removed": {
                return this.#servedIds.delete(event.id) ? this.#delta("removed", event) : undefined;
            }
            default: {
                return undefined;
            }
        }
    }

    /** A full snapshot if the caller's budgets changed since the last one. */
    async refresh(): Promise<Uint8Array | undefined> {
        const { access, brokerBase, caller, request } = this.#options;
        if (access.evaluate(caller).key === this.#servedKey) {
            return undefined;
        }
        const url = new URL("/v1/snapshot", request.url);
        const response = await proxyToBroker(new Request(url, { headers: request.headers }), brokerBase);
        return this.#snapshot(await response.json());
    }

    #snapshot(body: unknown): Uint8Array {
        const { access, caller } = this.#options;
        const callerAccess = access.evaluate(caller);
        const snapshot = filterSnapshot(body, callerAccess, access.revision());
        this.#servedKey = callerAccess.key;
        this.#servedIds.clear();
        for (const { id } of snapshot.credentials) {
            this.#servedIds.add(id);
        }
        return encodeFrame("snapshot", snapshot);
    }

    #entry(event: Record<string, unknown>): Uint8Array | undefined {
        const { access, caller } = this.#options;
        const { entry } = event;
        if (!isRecord(entry) || typeof entry.provider !== "string") {
            return undefined;
        }
        if (!access.evaluate(caller).isAvailable(entry.provider)) {
            return undefined;
        }
        this.#servedIds.add(entry.id);
        return this.#delta("entry", event);
    }

    #delta(kind: string, event: Record<string, unknown>): Uint8Array {
        return encodeFrame(kind, { ...event, generation: Number(event.generation) + this.#options.access.revision() });
    }
}

type BuildFrame = () => Promise<Uint8Array | undefined> | Uint8Array | undefined;

/** Sends one frame at a time: a delta that overtook a snapshot would be undone by it. */
class FrameQueue {
    readonly #controller: ReadableStreamDefaultController<Uint8Array>;
    readonly #closed: AbortController;
    #lastFrame = Promise.resolve();

    constructor(controller: ReadableStreamDefaultController<Uint8Array>, closed: AbortController) {
        this.#controller = controller;
        this.#closed = closed;
    }

    send(build: BuildFrame): Promise<void> {
        this.#lastFrame = this.#lastFrame.then(() => this.#sendNow(build)).catch((error) => this.close(error));
        return this.#lastFrame;
    }

    /** Ends the stream. The client then reconnects and starts from a full snapshot. */
    close(error?: unknown): void {
        if (this.#closed.signal.aborted) {
            return;
        }
        if (error !== undefined) {
            logger.warn("snapshot stream failed", { error: errorMessage(error) });
        }
        this.#closed.abort();
        this.#controller.close();
    }

    async #sendNow(build: BuildFrame): Promise<void> {
        const frame = this.#closed.signal.aborted ? undefined : await build();
        if (frame && !this.#closed.signal.aborted) {
            this.#controller.enqueue(frame);
        }
    }
}

/**
 * Proxy `GET /v1/snapshot/stream` with only the credentials available to the caller.
 * A budget that is spent or restored sends a fresh `snapshot` frame, which omp adopts at any point of a stream.
 */
export async function filterSnapshotStream(options: SnapshotStreamOptions): Promise<Response> {
    const upstream = await proxyToBroker(options.request, options.brokerBase);
    const { body } = upstream;
    if (!upstream.ok || !body) {
        return upstream;
    }

    const closed = new AbortController();
    const frames = new CallerFrames(options);
    const forward = async (queue: FrameQueue): Promise<void> => {
        const onComment = (): void => void queue.send(() => KEEPALIVE);
        for await (const { data } of readSseEvents(body, closed.signal, { onComment })) {
            const event: unknown = JSON.parse(data);
            await queue.send(() => (isRecord(event) ? frames.translate(event) : undefined));
        }
    };

    const stream = new ReadableStream<Uint8Array>({
        cancel: () => closed.abort(),
        start: (controller) => {
            const queue = new FrameQueue(controller, closed);
            const unsubscribe = options.access.onChange(() => void queue.send(() => frames.refresh()));
            closed.signal.addEventListener("abort", unsubscribe, { once: true });
            void forward(queue).then(
                () => queue.close(),
                (error: unknown) => queue.close(error),
            );
        },
    });
    return new Response(stream, { headers: upstream.headers, status: upstream.status });
}
