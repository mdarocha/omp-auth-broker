import { readFile } from "node:fs/promises";

import { isRecord } from "./http";

export const DEFAULT_PORT = 8765;

const MCP_OAUTH_OWNERS = ["broker", "client"] as const;

/** Where `mcp_oauth:*` credentials live: in the shared vault, or in each omp client's own `agent.db`. */
export type McpOAuthOwner = (typeof MCP_OAUTH_OWNERS)[number];

export interface BrokerSettings {
    port: number;
    hostname?: string;
    logJson?: boolean;
    mcpOAuth?: McpOAuthOwner;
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
    const port = validatePort(value.port);
    const hostname = validateHostname(value.hostname);
    const logJson = validateLogJson(value.logJson);
    const mcpOAuth = validateMcpOAuth(value.mcpOAuth);
    return {
        port,
        ...(hostname === undefined ? {} : { hostname }),
        ...(logJson === undefined ? {} : { logJson }),
        ...(mcpOAuth === undefined ? {} : { mcpOAuth }),
    };
}

function validatePort(port: unknown): number {
    const portNumber = port === undefined ? DEFAULT_PORT : port;
    if (typeof portNumber !== "number" || !Number.isInteger(portNumber) || portNumber < 0 || portNumber > 65_535) {
        throw new Error('Invalid settings key "port": expected an integer from 0 to 65535');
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
