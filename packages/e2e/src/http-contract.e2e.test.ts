import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFrames } from "./stream";
import { seedVaultCredential } from "../../broker/src/testing/mock-mcp-server";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import { z } from "zod";

const SEEDED_PROVIDER = "openrouter";
const RISK_PROVIDER = "antigravity-cli";
const JSON_HEADERS = { "content-type": "application/json" };
const STREAM_TIMEOUT_MS = 10_000;
const errorSchema = z.object({ error: z.string() });

let app: TestApp;

beforeAll(async () => {
    app = await startTestApp({
        seed: () => seedVaultCredential(SEEDED_PROVIDER, { key: "test-key", type: "api_key" }),
    });
});

afterAll(() => app.close());

function request(path: string, init?: RequestInit): Promise<Response> {
    return fetch(new URL(path, app.baseUrl), init);
}

function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return request(path, { body: JSON.stringify(body), headers: { ...JSON_HEADERS, ...headers }, method: "POST" });
}

test.each(["/", "/favicon.ico", "/api/snapshot", "/v1/snapshot"])("serves %s to loopback host names", async (path) => {
    const response = await request(path);
    expect(response.status).toBe(200);
});

test("serves the SVG, ICO and Apple touch favicons linked from the UI", async () => {
    const page = await request("/");
    const html = await page.text();
    const hrefPattern = /\bhref="([^"]+)"/;
    const hrefs = [...html.matchAll(/<link\b[^>]*\brel="(?:icon|apple-touch-icon)"[^>]*>/g)].map(
        (tag) => hrefPattern.exec(tag[0])?.[1] ?? "",
    );
    expect(hrefs.length).toBeGreaterThanOrEqual(3);
    for (const href of hrefs) {
        const response = await request(href);
        expect(response.status).toBe(200);
        const body = await response.arrayBuffer();
        expect(body.byteLength).toBeGreaterThan(0);
    }
});

test.each(["/api/snapshot", "/v1/snapshot"])("refuses %s for a foreign Host header", async (path) => {
    const response = await request(path, { headers: { host: "attacker.example" } });
    expect(response.status).toBe(421);
});

test("refuses cross-site and non-JSON control requests", async () => {
    const crossSite = await postJson("/api/logout", { provider: SEEDED_PROVIDER }, { "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);

    const form = await request("/api/logout", { body: `provider=${SEEDED_PROVIDER}`, method: "POST" });
    expect(form.status).toBe(415);

    const malformed = await request("/api/logout", { body: "{", headers: JSON_HEADERS, method: "POST" });
    expect(malformed.status).toBe(400);

    const snapshot = await request("/v1/snapshot");
    expect(await snapshot.text()).toContain(SEEDED_PROVIDER);
});

test.each(["/api/login/no-such-session/status", "/api/no-such-route", "/v1/no-such-route"])(
    "answers %s with 404",
    async (path) => {
        const response = await request(path);
        expect(response.status).toBe(404);
    },
);

test("rejects unknown providers and login sessions", async () => {
    const login = await postJson("/api/login", { provider: "no-such-provider" });
    expect(login.status).toBe(400);

    const code = await postJson("/api/login/no-such-session/code", { code: "code" });
    expect(code.status).toBe(404);
});

test("states the account risk instead of starting an unaccepted login", async () => {
    const response = await postJson("/api/login", { provider: RISK_PROVIDER });
    expect(response.status).toBe(400);
    expect(errorSchema.parse(await response.json()).error).toContain("third-party coding agents");
});

test("answers a conditional snapshot long-poll with 304 until the vault changes", async () => {
    const initial = await request("/v1/snapshot");
    const etag = initial.headers.get("etag");
    expect(etag).not.toBeNull();

    const unchanged = await request("/v1/snapshot?wait=50", { headers: { "if-none-match": etag! } });
    expect(unchanged.status).toBe(304);

    const pending = request("/v1/snapshot?wait=10000", { headers: { "if-none-match": etag! } });
    await postJson("/v1/credential", { credential: { key: "other-key", type: "api_key" }, provider: "groq" });
    const changed = await pending;
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    expect(await changed.text()).toContain("groq");
});

test("streams vault changes through the /v1 proxy", async () => {
    const response = await request("/v1/snapshot/stream", { signal: AbortSignal.timeout(STREAM_TIMEOUT_MS) });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const frames = readFrames(response);

    const snapshot = await frames.next();
    expect(snapshot.value).toMatchObject({ kind: "snapshot" });

    await postJson("/v1/credential", { credential: { key: "streamed-key", type: "api_key" }, provider: "mistral" });
    const added = await frames.next();
    expect(added.value).toMatchObject({ entry: { provider: "mistral" }, kind: "entry" });

    const { id } = z.object({ entry: z.object({ id: z.number() }) }).parse(added.value).entry;
    await postJson(`/v1/credential/${id}/disable`, {});
    const removed = await frames.next();
    expect(removed.value).toMatchObject({ id, kind: "removed" });
    await frames.return(undefined);
});
