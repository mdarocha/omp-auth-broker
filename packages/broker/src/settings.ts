import { BlockList, isIP } from "node:net";
import { readFile } from "node:fs/promises";

import { isRecord } from "./http";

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

export interface OpenRouterSettings {
    /** File holding a management key. It is never stored in the vault, which clients can read. */
    managementKeyFile: string;
}

export interface BrokerSettings {
    port: number;
    hostname?: string;
    logJson?: boolean;
    mcpOAuth?: McpOAuthOwner;
    openRouter?: OpenRouterSettings;
    usageApi?: UsageApiSettings;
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
    const openRouter = validateOpenRouter(value.openRouter);
    const usageApi = validateUsageApi(value.usageApi);
    return {
        port,
        ...(hostname === undefined ? {} : { hostname }),
        ...(logJson === undefined ? {} : { logJson }),
        ...(mcpOAuth === undefined ? {} : { mcpOAuth }),
        ...(openRouter === undefined ? {} : { openRouter }),
        ...(usageApi === undefined ? {} : { usageApi }),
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

function validateOpenRouter(openRouter: unknown): OpenRouterSettings | undefined {
    if (openRouter === undefined) {
        return undefined;
    }
    if (!isRecord(openRouter) || typeof openRouter.managementKeyFile !== "string" || !openRouter.managementKeyFile) {
        throw new Error('Invalid settings key "openRouter": expected an object with a "managementKeyFile" path');
    }
    return { managementKeyFile: openRouter.managementKeyFile };
}

/** The OpenRouter management key, or `undefined` when none is configured. */
export async function readManagementKey(openRouter?: OpenRouterSettings): Promise<string | undefined> {
    if (!openRouter) {
        return undefined;
    }

    const contents = await readFile(openRouter.managementKeyFile, "utf8");
    const key = contents.trim();
    if (!key) {
        throw new Error(`The OpenRouter management key file ${JSON.stringify(openRouter.managementKeyFile)} is empty`);
    }
    return key;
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
