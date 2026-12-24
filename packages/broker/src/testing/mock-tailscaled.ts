import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const HTTP_NOT_FOUND = 404;

export interface MockNode {
    /** Login of the owner. tailscaled reports "tagged-devices" for tagged nodes. */
    login: string;
    name: string;
    tags?: string[];
}

export interface MockTailscaled {
    /** Nodes by Tailscale IP address. */
    nodes: Map<string, MockNode>;
    socket: string;
    stop: () => Promise<void>;
}

/** Serves tailscaled's LocalAPI `whois` on a Unix socket. */
export async function startMockTailscaled(): Promise<MockTailscaled> {
    const directory = await mkdtemp(join(tmpdir(), "mock-tailscaled-"));
    const socket = join(directory, "tailscaled.sock");
    const nodes = new Map<string, MockNode>();
    const server = Bun.serve({
        unix: socket,
        fetch: (request) => {
            const { pathname, searchParams } = new URL(request.url);
            const node = nodes.get(searchParams.get("addr") ?? "");
            const isKnownHost = request.headers.get("host") === "local-tailscaled.sock";
            if (pathname !== "/localapi/v0/whois" || !node || !isKnownHost) {
                return new Response("no match for IP:port", { status: HTTP_NOT_FOUND });
            }
            return Response.json({
                Node: { Name: `${node.name}.`, Tags: node.tags },
                UserProfile: { LoginName: node.login },
            });
        },
    });
    return {
        nodes,
        socket,
        stop: async () => {
            await server.stop(true);
            await rm(directory, { force: true, recursive: true });
        },
    };
}
