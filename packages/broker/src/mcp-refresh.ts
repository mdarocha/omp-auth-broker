import type { OAuthCredential, OAuthRefreshReason } from "@oh-my-pi/pi-ai";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { refreshProviderOAuthToken } from "@oh-my-pi/pi-ai/oauth";

const MCP_OAUTH_CREDENTIAL_PREFIX = "mcp_oauth:";
const MCP_OAUTH_PROFILE_CREDENTIAL_PREFIX = `${MCP_OAUTH_CREDENTIAL_PREFIX}profile:`;
const MCP_OAUTH_LEGACY_CREDENTIAL_PREFIX = "mcp_oauth_";
const DEFAULT_EXPIRES_IN_SECONDS = 3600;
const MILLISECONDS_PER_SECOND = 1000;

export interface McpStoredOAuthCredential extends OAuthCredential {
    tokenUrl?: string;
    clientId?: string;
    clientSecret?: string;
    resource?: string;
    authorizationUrl?: string;
}

interface RefreshTokenResponse {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
}

interface RefreshOptions {
    reason?: OAuthRefreshReason;
    signal?: AbortSignal;
}

function resolveResourceUri(resource: string | undefined): string | undefined {
    const trimmed = resource?.trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed !== resource) {
        throw new Error("OAuth resource URI must not include surrounding whitespace");
    }

    const parsed = URL.parse(trimmed);
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hash) {
        throw new Error(
            parsed?.hash
                ? "OAuth resource URI must not include a fragment"
                : "OAuth resource URI must use http or https",
        );
    }

    return trimmed;
}

function filterResourceIndicator(
    resource: string | undefined,
    anchorUrl: string,
    stripSameOriginResource: boolean,
): string | undefined {
    if (!resource) {
        return undefined;
    }

    const anchor = URL.parse(anchorUrl);
    const parsed = URL.parse(resource);
    if (!anchor || !parsed || parsed.origin !== anchor.origin) {
        return resource;
    }

    return stripSameOriginResource ? undefined : resource;
}

export function isManagedMcpOAuthCredentialId(provider: string): boolean {
    return provider.startsWith(MCP_OAUTH_CREDENTIAL_PREFIX) || provider.startsWith(MCP_OAUTH_LEGACY_CREDENTIAL_PREFIX);
}

export function mcpOAuthServerUrlFromCredentialId(credentialId: string): string | undefined {
    if (credentialId.startsWith(MCP_OAUTH_PROFILE_CREDENTIAL_PREFIX)) {
        const separator = credentialId.indexOf(":", MCP_OAUTH_PROFILE_CREDENTIAL_PREFIX.length);
        return separator === -1 ? undefined : credentialId.slice(separator + 1) || undefined;
    }

    if (credentialId.startsWith(MCP_OAUTH_CREDENTIAL_PREFIX)) {
        return credentialId.slice(MCP_OAUTH_CREDENTIAL_PREFIX.length) || undefined;
    }

    return undefined;
}

function resolveRefreshResource(
    credentialId: string,
    credential: McpStoredOAuthCredential,
    tokenUrl: string,
): string | undefined {
    const serverUrl = mcpOAuthServerUrlFromCredentialId(credentialId);
    const resourceIsFallback = !credential.resource && Boolean(serverUrl);

    return filterResourceIndicator(
        resolveResourceUri(credential.resource ?? (resourceIsFallback ? serverUrl : undefined)),
        credential.authorizationUrl ?? tokenUrl,
        resourceIsFallback,
    );
}

function buildRefreshParams(credential: McpStoredOAuthCredential, resource: string | undefined): URLSearchParams {
    const params = new URLSearchParams({ grant_type: "refresh_token", refresh_token: credential.refresh });
    const optionalParams = {
        client_id: credential.clientId?.trim(),
        resource,
        client_secret: credential.clientSecret,
        // Microsoft Entra v2 refuses a refresh that names no scope when the client is also the resource (AADSTS90009).
        scope: credential.scope?.trim(),
    };

    for (const [name, value] of Object.entries(optionalParams)) {
        if (value) {
            params.set(name, value);
        }
    }

    return params;
}

function parseRefreshTokenResponse(value: unknown): RefreshTokenResponse {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("MCP OAuth refresh returned an invalid response");
    }

    const accessToken = Reflect.get(value, "access_token");
    if (typeof accessToken !== "string" || accessToken.length === 0) {
        throw new Error("MCP OAuth refresh returned no access token");
    }

    const refreshToken = Reflect.get(value, "refresh_token");
    const expiresIn = Reflect.get(value, "expires_in");

    return {
        access_token: accessToken,
        ...(typeof refreshToken === "string" ? { refresh_token: refreshToken } : {}),
        ...(typeof expiresIn === "number" ? { expires_in: expiresIn } : {}),
    };
}

async function requestRefreshToken(
    tokenUrl: string,
    params: URLSearchParams,
    signal?: AbortSignal,
): Promise<RefreshTokenResponse> {
    const response = await fetch(tokenUrl, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal,
    });
    if (!response.ok) {
        throw new Error(`MCP OAuth refresh failed: ${response.status} ${await response.text()}`);
    }

    return parseRefreshTokenResponse(await response.json());
}

async function refreshMcpOAuthCredential(
    credentialId: string,
    credential: McpStoredOAuthCredential,
    signal?: AbortSignal,
): Promise<OAuthCredentials> {
    const { refresh, tokenUrl } = credential;
    if (!refresh || !tokenUrl) {
        throw new Error("MCP OAuth credential is missing refresh material");
    }

    const resource = resolveRefreshResource(credentialId, credential, tokenUrl);
    const data = await requestRefreshToken(tokenUrl, buildRefreshParams(credential, resource), signal);
    return {
        access: data.access_token,
        expires: Date.now() + (data.expires_in ?? DEFAULT_EXPIRES_IN_SECONDS) * MILLISECONDS_PER_SECOND,
        refresh: data.refresh_token ?? refresh,
    };
}

/** `AuthStorage` persists the result, merged over the stored row so MCP refresh material survives rotation. */
export function refreshBrokerOAuthCredential(
    provider: string,
    credential: McpStoredOAuthCredential,
    { reason, signal }: RefreshOptions = {},
): Promise<OAuthCredentials> {
    if (isManagedMcpOAuthCredentialId(provider)) {
        return refreshMcpOAuthCredential(provider, credential, signal);
    }

    return refreshProviderOAuthToken(provider, credential, signal, reason);
}
