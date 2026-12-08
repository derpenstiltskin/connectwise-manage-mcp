/**
 * With Entra ID OAuth on, a rejected bearer token must be answered with a 401
 * that carries `WWW-Authenticate: Bearer error="invalid_token", ...`. MCP
 * clients such as Claude use that challenge to redeem their refresh token;
 * without it an expired access token looks like a dead connection and the
 * user has to reconnect by hand.
 */

import { createHmac } from "node:crypto";
import { request as httpRequest, type Server as HttpServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("jose", async () => {
  const actual = await vi.importActual<typeof import("jose")>("jose");
  return {
    ...actual,
    createRemoteJWKSet: vi.fn(() => vi.fn()),
    jwtVerify: vi.fn(),
  };
});

import { errors, jwtVerify } from "jose";
import { startHttpTransport } from "../index.js";

const S2S_SECRET = "s2s-test-secret-4b1e8d";
const SERVER_URL = "https://mcp.example.com";

const ENV: Record<string, string> = {
  CONDUIT_S2S_SECRET: S2S_SECRET,
  MCP_HTTP_HOST: "127.0.0.1",
  MCP_HTTP_PORT: "0",
  AUTH_MODE: "env",
  MCP_OAUTH_ENABLED: "true",
  AZURE_TENANT_ID: "tenant-guid",
  AZURE_CLIENT_ID: "client-guid",
  AZURE_AUDIENCE: "api://client-guid",
  MCP_SERVER_URL: SERVER_URL,
};

const saved = new Map<string, string | undefined>();
const servers: HttpServer[] = [];

function s2sHeader(): string {
  const message = `t=${Math.floor(Date.now() / 1000)}`;
  return `${message},v1=${createHmac("sha256", S2S_SECRET).update(message).digest("hex")}`;
}

async function start(): Promise<number> {
  for (const [key, value] of Object.entries(ENV)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
  const server = await startHttpTransport();
  servers.push(server);
  const info = server.address();
  if (!info || typeof info === "string") throw new Error("expected a TCP address");
  return info.port;
}

function postMcp(
  port: number,
  headers: Record<string, string>,
): Promise<{ status: number; wwwAuthenticate: string | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: "/mcp",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-gateway-s2s": s2sHeader(),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            wwwAuthenticate: res.headers["www-authenticate"],
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(jwtVerify).mockReset();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

describe("/mcp 401 challenge with Entra ID OAuth", () => {
  it("answers an expired token with an invalid_token challenge", async () => {
    vi.mocked(jwtVerify).mockRejectedValue(
      new errors.JWTExpired('"exp" claim timestamp check failed', {}, "exp", "check_failed"),
    );
    const port = await start();

    const res = await postMcp(port, { authorization: "Bearer expired.token.value" });

    expect(res.status).toBe(401);
    expect(res.wwwAuthenticate).toBe(
      `Bearer error="invalid_token", error_description="The access token is invalid or expired", ` +
        `resource_metadata="${SERVER_URL}/.well-known/oauth-protected-resource"`,
    );
    expect(JSON.parse(res.body)).toMatchObject({ error: "auth_failed" });
  });

  it("keeps the bare challenge when no token is sent", async () => {
    const port = await start();

    const res = await postMcp(port, {});

    expect(res.status).toBe(401);
    expect(res.wwwAuthenticate).toBe(
      `Bearer resource_metadata="${SERVER_URL}/.well-known/oauth-protected-resource"`,
    );
  });

  it("sends no challenge on a 403 for a missing app role", async () => {
    vi.mocked(jwtVerify).mockResolvedValue({
      payload: { tid: "tenant-guid", roles: [], upn: "u@example.com" },
      protectedHeader: { alg: "RS256" },
    } as unknown as Awaited<ReturnType<typeof jwtVerify>>);
    const port = await start();

    const res = await postMcp(port, { authorization: "Bearer valid.but.no-role" });

    expect(res.status).toBe(403);
    expect(res.wwwAuthenticate).toBeUndefined();
  });
});
