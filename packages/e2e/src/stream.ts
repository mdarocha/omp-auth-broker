import { z } from "zod";

const streamFrameSchema = z.object({ kind: z.string() }).passthrough();

/** Parsed frames of a `/v1/snapshot/stream` response. */
export async function* readFrames(response: Response): AsyncGenerator<z.infer<typeof streamFrameSchema>> {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of response.body!) {
        buffered += decoder.decode(chunk, { stream: true });
        const events = buffered.split("\n\n");
        buffered = events.pop() ?? "";
        for (const event of events) {
            const data = /^data: (.+)$/m.exec(event)?.[1];
            if (data) {
                yield streamFrameSchema.parse(JSON.parse(data));
            }
        }
    }
}
