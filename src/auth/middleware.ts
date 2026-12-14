import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type RemoteJWKSetOptions } from "jose";
import { AuthError, type EntraConfig, type EntraIdentity } from "./types.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export function getEntraConfig(): EntraConfig {
  const tenantId = process.env.AZURE_TENANT_ID;
  const clientId = process.env.AZURE_CLIENT_ID;
  const audience = process.env.AZURE_AUDIENCE;
  const serverUrl = process.env.MCP_SERVER_URL;

  if (!tenantId || !clientId || !audience || !serverUrl) {
    throw new Error(
      "Missing required Entra ID environment variables: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_AUDIENCE, MCP_SERVER_URL",
    );
  }

  const extraAudiences = (process.env.AZURE_EXTRA_AUDIENCES ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);

  return {
    tenantId,
    clientId,
    audience,
    extraAudiences,
    requiredRole: process.env.AZURE_REQUIRED_ROLE ?? "CWM.Access",
    serverUrl: serverUrl.replace(/\/$/, ""),
    bearerToken: process.env.MCP_BEARER_TOKEN || undefined,
  };
}

// ---------------------------------------------------------------------------
// WWW-Authenticate challenge (RFC 6750 §3, RFC 9728 §5.1)
// ---------------------------------------------------------------------------

/**
 * The WWW-Authenticate value for a 401 from /mcp.
 *
 * With no error it is the bare challenge sent when the request carried no
 * token. With `invalid_token` it tells the client the token it sent was
 * rejected (usually expired), which is the signal MCP clients such as
 * Claude use to redeem their refresh token instead of dropping the
 * connection. Both carry resource_metadata so the client can find the
 * authorization server again.
 */
export function bearerChallenge(config: EntraConfig, error?: "invalid_token"): string {
  const metadata = `resource_metadata="${config.serverUrl}/.well-known/oauth-protected-resource"`;
  if (!error) return `Bearer ${metadata}`;
  return `Bearer error="${error}", error_description="The access token is invalid or expired", ${metadata}`;
}

// ---------------------------------------------------------------------------
// JWKS client (cached per-process by jose)
// ---------------------------------------------------------------------------

type JwksClient = ReturnType<typeof createRemoteJWKSet>;

export function createJwksClient(config: EntraConfig): JwksClient {
  const jwksUrl = new URL(
    `https://login.microsoftonline.com/${config.tenantId}/discovery/v2.0/keys`,
  );
  const options: RemoteJWKSetOptions = {
    cacheMaxAge: 60 * 60 * 1000, // 1 hour
  };
  return createRemoteJWKSet(jwksUrl, options);
}

// ---------------------------------------------------------------------------
// Token validation
// ---------------------------------------------------------------------------

interface EntraJwtPayload extends JWTPayload {
  upn?: string;
  unique_name?: string;
  preferred_username?: string;
  name?: string;
  roles?: string[];
  tid?: string;
  oid?: string;
}

export async function validateToken(
  token: string,
  config: EntraConfig,
  jwks: JwksClient,
): Promise<EntraIdentity> {
  // Try multiple audiences — Azure AD may issue tokens with api://clientId or
  // just clientId depending on app registration configuration.
  // AZURE_EXTRA_AUDIENCES supports additional formats such as the Teams
  // federated connector audience (api://auth-{uuid}/{clientId}).
  const audiencesToTry = [
    config.audience,
    config.clientId,
    `api://${config.clientId}`,
    ...config.extraAudiences,
  ].filter((a, i, arr) => arr.indexOf(a) === i); // deduplicate

  // jose checks aud before exp, so every audience the token does not carry
  // fails with an aud mismatch while the one it does carry reports the real
  // problem (typically JWTExpired). Keep that one so the 401 and the log say
  // "expired", not "unexpected aud".
  let lastError: unknown;
  let significantError: unknown;

  for (const aud of audiencesToTry) {
    try {
      const { payload } = await jwtVerify<EntraJwtPayload>(token, jwks, {
        issuer: `https://login.microsoftonline.com/${config.tenantId}/v2.0`,
        audience: aud,
      });

      // Validate tenant
      if (payload.tid && payload.tid !== config.tenantId) {
        throw new AuthError("Token tenant does not match expected tenant", 401);
      }

      // Validate app role
      const roles: string[] = payload.roles ?? [];
      if (!roles.includes(config.requiredRole)) {
        console.error(
          `[auth] Role check failed — token has roles: [${roles.join(", ")}], required: ${config.requiredRole}`,
        );
        throw new AuthError(
          `Access denied: missing required role '${config.requiredRole}'`,
          403,
        );
      }

      const upn =
        payload.upn ??
        payload.unique_name ??
        payload.preferred_username ??
        payload.sub ??
        "unknown";

      return {
        upn,
        name: payload.name,
        roles,
        oid: payload.oid ?? payload.sub ?? "",
      };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      lastError = err;
      if (!isAudienceMismatch(err)) significantError ??= err;
    }
  }

  const failure = significantError ?? lastError;

  // All audiences failed — log why, plus the token's aud and expiry for
  // diagnostics. Never the token itself.
  let tokenAudience = "undecodable";
  let expiredSecondsAgo = "";
  try {
    const parts = token.split(".");
    if (parts.length === 3) {
      const decoded = JSON.parse(
        Buffer.from(parts[1]!, "base64url").toString("utf8"),
      ) as EntraJwtPayload;
      tokenAudience = JSON.stringify(decoded.aud);
      if (typeof decoded.exp === "number") {
        const ago = Math.floor(Date.now() / 1000) - decoded.exp;
        if (ago > 0) expiredSecondsAgo = ` expiredSecondsAgo=${ago}`;
      }
    }
  } catch {
    // ignore decode errors
  }
  console.error(
    `[auth] JWT validation failed. reason=${failureReason(failure)}${expiredSecondsAgo} tokenAudience=${tokenAudience} triedAudiences=${JSON.stringify(audiencesToTry)}`,
  );

  throw new AuthError(
    `Invalid token: ${failure instanceof Error ? failure.message : String(failure)}`,
    401,
  );
}

function isAudienceMismatch(err: unknown): boolean {
  return err instanceof errors.JWTClaimValidationFailed && err.claim === "aud";
}

/** A short, log-safe reason: the jose error code (and claim), never a message. */
function failureReason(err: unknown): string {
  if (err instanceof errors.JWTClaimValidationFailed) return `${err.code}:${err.claim}`;
  if (err instanceof errors.JOSEError) return err.code;
  return err instanceof Error ? err.name : "unknown";
}
