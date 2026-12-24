import { BlockList, isIP } from "node:net";
import type { Acl } from "./acl";
import { readFile } from "node:fs/promises";

import { isAbsolute } from "node:path";
import { isRecord } from "./http";
import { validateAcl } from "./acl";

export const DEFAULT_PORT = 8765;
const DEFAULT_USAGE_PORT = 8766;

const PRIVATE_ADDRESSES = new BlockList();
PRIVATE_ADDRESSES.addSubnet("10.0.0.0", 8);
PRIVATE_ADDRESSES.addSubnet("172.16.0.0", 12);
PRIVATE_ADDRESSES.addSubnet("192.168.0.0", 16);
PRIVATE_ADDRESSES.addSubnet("127.0.0.0", 8);
PRIVATE_ADDRESSES.addSubnet("fc00::", 7, "ipv6");
PRIVATE_ADDRESSES.addAddress("::1", "ipv6");

const MCP_OAUTH_OWNERS = ["broker", "client"] as const;

/** Where `mcp_oauth:*` credentials live: in the shared vault, or in each omp client's own `agent.db`. */
export type McpOAuthOwner = (typeof MCP_OAUTH_OWNERS)[number];

/** Listener for the read-only usage API. */
export interface UsageApiSettings {
    /** A private or loopback IP address of this machine. */
    address: string;
    port: number;
}

export interface BrokerSettings {
    port: number;
    hostname?: string;
    logJson?: boolean;
    mcpOAuth?: McpOAuthOwner;
    usageApi?: UsageApiSettings;
    /** Without it, every caller may use and manage everything. */
    acl?: Acl;
    /** Path of tailscaled's LocalAPI socket. */
    tailscaleSocket?: string;
}

export async function loadSettings(path?: string): Promise<BrokerSettings> {
    if (path === undefined) {
        return { port: DEFAULT_PORT };
    }

    return validateSettings(await readSettingsFile(path));
}

async function readSettingsFile(path: string): Promise<Record<string, unknown>> {
    let value: unknown;
    try {
        value = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
        if (error instanceof SyntaxError) {
            throw new Error(`Invalid settings file ${JSON.stringify(path)}: malformed JSON`, { cause: error });
        }
        throw error;
    }

    if (!isRecord(value) || Array.isArray(value)) {
        throw new Error(`Invalid settings file ${JSON.stringify(path)}: expected a JSON object`);
    }
    return value;
}

function validateSettings(value: Record<string, unknown>): BrokerSettings {
    const port = validatePort("port", value.port, DEFAULT_PORT);
    const hostname = validateHostname(value.hostname);
    const logJson = validateLogJson(value.logJson);
    const mcpOAuth = validateMcpOAuth(value.mcpOAuth);
    const usageApi = validateUsageApi(value.usageApi);
    const acl = validateAcl(value.acl);
    const tailscaleSocket = validateTailscaleSocket(value.tailscaleSocket);
    return {
        port,
        ...(hostname === undefined ? {} : { hostname }),
        ...(logJson === undefined ? {} : { logJson }),
        ...(mcpOAuth === undefined ? {} : { mcpOAuth }),
        ...(usageApi === undefined ? {} : { usageApi }),
        ...(acl === undefined ? {} : { acl }),
        ...(tailscaleSocket === undefined ? {} : { tailscaleSocket }),
    };
}

function validatePort(key: string, port: unknown, defaultPort: number): number {
    const portNumber = port === undefined ? defaultPort : port;
    if (typeof portNumber !== "number" || !Number.isInteger(portNumber) || portNumber < 0 || portNumber > 65_535) {
        throw new Error(`Invalid settings key "${key}": expected an integer from 0 to 65535`);
    }
    return portNumber;
}

function validateHostname(hostname: unknown): string | undefined {
    if (hostname !== undefined && typeof hostname !== "string") {
        throw new Error('Invalid settings key "hostname": expected a string');
    }
    return hostname;
}

function validateLogJson(logJson: unknown): boolean | undefined {
    if (logJson !== undefined && typeof logJson !== "boolean") {
        throw new Error('Invalid settings key "logJson": expected a boolean');
    }
    return logJson;
}

function validateMcpOAuth(owner: unknown): McpOAuthOwner | undefined {
    const match = MCP_OAUTH_OWNERS.find((candidate) => candidate === owner);
    if (owner !== undefined && match === undefined) {
        throw new Error('Invalid settings key "mcpOAuth": expected "broker" or "client"');
    }
    return match;
}

function validateTailscaleSocket(socket: unknown): string | undefined {
    if (socket !== undefined && (typeof socket !== "string" || !isAbsolute(socket))) {
        throw new Error('Invalid settings key "tailscaleSocket": expected an absolute path');
    }
    return socket;
}

function validateUsageApi(usageApi: unknown): UsageApiSettings | undefined {
    if (usageApi === undefined) {
        return undefined;
    }
    if (!isRecord(usageApi) || typeof usageApi.address !== "string") {
        throw new Error('Invalid settings key "usageApi": expected an object with an "address"');
    }

    const { address } = usageApi;
    const family = isIP(address) === 6 ? "ipv6" : "ipv4";
    // Wildcard and public addresses would expose the listener beyond the LAN.
    if (!isIP(address) || !PRIVATE_ADDRESSES.check(address, family)) {
        throw new Error('Invalid settings key "usageApi.address": expected a private IP address, not a wildcard');
    }
    return { address, port: validatePort("usageApi.port", usageApi.port, DEFAULT_USAGE_PORT) };
}
