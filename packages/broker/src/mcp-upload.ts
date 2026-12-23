import { credentialUploadRequestSchema } from "@oh-my-pi/pi-ai/auth-broker/wire-schemas";
import type { CredentialUploadResponse } from "@oh-my-pi/pi-ai/auth-broker";
import { isManagedMcpOAuthCredentialId } from "./mcp-refresh";
import { json } from "./http";
import { redactCredentialForWire } from "@oh-my-pi/pi-ai/auth/pool";

const UPLOAD_PATH = "/v1/credential";
// Vault row ids start at 1, so no snapshot ever serves this one.
const UNSERVED_ROW_ID = 0;

/**
 * Answer an MCP OAuth upload without storing it, or return `undefined` for any other request.
 * omp keeps a login in its own `agent.db` when the broker accepts it but the next snapshot does not serve the returned row.
 */
export async function declineMcpUpload(request: Request): Promise<Response | undefined> {
    if (request.method !== "POST" || new URL(request.url).pathname !== UPLOAD_PATH) {
        return undefined;
    }

    // The broker reports a malformed body itself, so such a request is left to it.
    const body: unknown = await request
        .clone()
        .json()
        .catch(() => undefined);
    if (!credentialUploadRequestSchema.allows(body) || !isManagedMcpOAuthCredentialId(body.provider)) {
        return undefined;
    }

    const { credential, provider } = body;
    return json({
        entries: [
            { credential: redactCredentialForWire(credential), id: UNSERVED_ROW_ID, identityKey: null, provider },
        ],
    } satisfies CredentialUploadResponse);
}
