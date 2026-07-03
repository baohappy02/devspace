import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidRequestError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { openDatabase, type DatabaseHandle } from "./db/client.js";

export interface PersistedAccessTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedRefreshTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedTokenPair {
  accessTokenHash: string;
  accessToken: PersistedAccessTokenRecord;
  refreshTokenHash: string;
  refreshToken: PersistedRefreshTokenRecord;
}

export interface LegacyOAuthImportOptions {
  clientsFile?: string;
  tokensFile?: string;
  allowedRedirectHosts: string[];
  supportedScopes: string[];
}

function redirectHostAllowed(redirectUri: string, allowedHosts: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }

  if (["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) return true;
  return allowedHosts.includes(parsed.hostname);
}

export class SqliteOAuthStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
    this.deleteExpiredTokens(Math.floor(Date.now() / 1000));
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.database.sqlite
      .prepare("select client_json from oauth_clients where client_id = ?")
      .get(clientId) as { client_json: string } | undefined;

    return row ? (JSON.parse(row.client_json) as OAuthClientInformationFull) : undefined;
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
    allowedRedirectHosts: string[],
  ): OAuthClientInformationFull {
    const now = Math.floor(Date.now() / 1000);
    const registered = normalizeClient(client, allowedRedirectHosts, false, now);
    this.saveClient(registered);

    return registered;
  }

  saveAccessToken(tokenHash: string, record: PersistedAccessTokenRecord): void {
    this.database.sqlite
      .prepare(
        `insert into oauth_access_tokens (token_hash, client_id, scopes_json, expires_at, resource)
         values (?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
      );
  }

  getAccessToken(tokenHash: string): PersistedAccessTokenRecord | undefined {
    const row = this.database.sqlite
      .prepare(
        "select client_id, scopes_json, expires_at, resource from oauth_access_tokens where token_hash = ?",
      )
      .get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
        }
      | undefined;

    return row ? rowToAccessTokenRecord(row) : undefined;
  }

  deleteAccessToken(tokenHash: string): void {
    this.database.sqlite.prepare("delete from oauth_access_tokens where token_hash = ?").run(tokenHash);
  }

  saveRefreshToken(tokenHash: string, record: PersistedRefreshTokenRecord): void {
    this.database.sqlite
      .prepare(
        `insert into oauth_refresh_tokens (token_hash, client_id, scopes_json, expires_at, resource)
         values (?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
      );
  }

  saveTokenPair(pair: PersistedTokenPair, consumedRefreshTokenHash?: string): boolean {
    const save = this.database.sqlite.transaction(() => {
      if (consumedRefreshTokenHash) {
        const result = this.database.sqlite
          .prepare("delete from oauth_refresh_tokens where token_hash = ?")
          .run(consumedRefreshTokenHash);
        if (result.changes !== 1) return false;
      }

      this.saveAccessToken(pair.accessTokenHash, pair.accessToken);
      this.saveRefreshToken(pair.refreshTokenHash, pair.refreshToken);
      return true;
    });

    return save.immediate();
  }

  getRefreshToken(tokenHash: string): PersistedRefreshTokenRecord | undefined {
    const row = this.database.sqlite
      .prepare(
        "select client_id, scopes_json, expires_at, resource from oauth_refresh_tokens where token_hash = ?",
      )
      .get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
        }
      | undefined;

    return row ? rowToRefreshTokenRecord(row) : undefined;
  }

  deleteRefreshToken(tokenHash: string): void {
    this.database.sqlite.prepare("delete from oauth_refresh_tokens where token_hash = ?").run(tokenHash);
  }

  importLegacyJsonStores(options: LegacyOAuthImportOptions): void {
    if (this.hasStoredOAuthState()) return;

    this.importLegacyClients(options.clientsFile, options.allowedRedirectHosts);
    this.importLegacyTokens(options.tokensFile, options.supportedScopes);
  }

  close(): void {
    this.database.close();
  }

  private saveClient(client: OAuthClientInformationFull): void {
    const issuedAt = client.client_id_issued_at ?? Math.floor(Date.now() / 1000);
    this.database.sqlite
      .prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)")
      .run(client.client_id, JSON.stringify(client), issuedAt);
  }

  private hasStoredOAuthState(): boolean {
    const client = this.database.sqlite.prepare("select 1 from oauth_clients limit 1").get();
    const access = this.database.sqlite.prepare("select 1 from oauth_access_tokens limit 1").get();
    const refresh = this.database.sqlite.prepare("select 1 from oauth_refresh_tokens limit 1").get();
    return Boolean(client || access || refresh);
  }

  private importLegacyClients(clientsFile: string | undefined, allowedRedirectHosts: string[]): void {
    const parsed = readJsonFile(clientsFile, "oauth clients");
    const clients = Array.isArray(parsed?.clients) ? parsed.clients : [];
    const now = Math.floor(Date.now() / 1000);

    for (const client of clients) {
      try {
        const normalized = normalizeClient(client, allowedRedirectHosts, true, now);
        this.saveClient(normalized);
      } catch {
        console.warn("oauth clients: skipped invalid legacy client entry");
      }
    }
  }

  private importLegacyTokens(tokensFile: string | undefined, supportedScopes: string[]): void {
    const parsed = readJsonFile(tokensFile, "oauth tokens");
    const now = Math.floor(Date.now() / 1000);
    this.importLegacyTokenMap(parsed?.accessTokens, "access", supportedScopes, now);
    this.importLegacyTokenMap(parsed?.refreshTokens, "refresh", supportedScopes, now);
  }

  private importLegacyTokenMap(
    entries: unknown,
    kind: "access" | "refresh",
    supportedScopes: string[],
    now: number,
  ): void {
    if (!Array.isArray(entries)) return;

    for (const entry of entries) {
      const normalized = this.normalizeLegacyToken(entry, supportedScopes, now);
      if (!normalized) continue;

      if (kind === "access") {
        this.saveAccessToken(normalized.hash, normalized.record);
      } else {
        this.saveRefreshToken(normalized.hash, normalized.record);
      }
    }
  }

  private normalizeLegacyToken(
    entry: unknown,
    supportedScopes: string[],
    now: number,
  ): { hash: string; record: PersistedAccessTokenRecord } | undefined {
    if (!isLegacyTokenRecord(entry)) return undefined;
    if (!this.getClient(entry.clientId)) return undefined;
    if (!entry.scopes.every((scope) => supportedScopes.includes(scope))) return undefined;
    if (entry.expiresAt <= now) return undefined;

    return {
      hash: entry.hash,
      record: {
        clientId: entry.clientId,
        scopes: entry.scopes,
        expiresAt: entry.expiresAt,
        resource: formatStoredResource(parseStoredResource(entry.resource)),
      },
    };
  }

  private deleteExpiredTokens(nowSeconds: number): void {
    this.database.sqlite.prepare("delete from oauth_access_tokens where expires_at < ?").run(nowSeconds);
    this.database.sqlite.prepare("delete from oauth_refresh_tokens where expires_at < ?").run(nowSeconds);
  }
}

export class SqliteOAuthClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private readonly store: SqliteOAuthStore,
    private readonly allowedRedirectHosts: string[],
  ) {}

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.store.getClient(clientId);
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): OAuthClientInformationFull {
    return this.store.registerClient(client, this.allowedRedirectHosts);
  }
}

function rowToAccessTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedAccessTokenRecord {
  return {
    clientId: row.client_id,
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}

function rowToRefreshTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedRefreshTokenRecord {
  return {
    clientId: row.client_id,
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}

function normalizeClient(
  client: unknown,
  allowedRedirectHosts: string[],
  preserveClientId: boolean,
  now: number,
): OAuthClientInformationFull {
  if (!client || typeof client !== "object") {
    throw new InvalidRequestError("OAuth client must be an object");
  }

  const candidate = client as Record<string, unknown>;
  const redirectUris = Array.isArray(candidate.redirect_uris) ? candidate.redirect_uris : [];
  if (
    !redirectUris.every(
      (uri): uri is string => typeof uri === "string" && redirectHostAllowed(uri, allowedRedirectHosts),
    )
  ) {
    throw new InvalidRequestError("Client redirect_uri is not allowed for this DevSpace server");
  }

  const suppliedClientId =
    typeof candidate.client_id === "string" && candidate.client_id.length > 0
      ? candidate.client_id
      : undefined;
  const issuedAt = Number.isInteger(candidate.client_id_issued_at)
    ? Number(candidate.client_id_issued_at)
    : now;

  return {
    ...(candidate as Partial<OAuthClientInformationFull>),
    redirect_uris: redirectUris,
    client_id: preserveClientId && suppliedClientId ? suppliedClientId : `devspace-${randomUUID()}`,
    client_id_issued_at: issuedAt,
    token_endpoint_auth_method:
      typeof candidate.token_endpoint_auth_method === "string"
        ? candidate.token_endpoint_auth_method
        : "none",
    grant_types: Array.isArray(candidate.grant_types)
      ? (candidate.grant_types as string[])
      : ["authorization_code", "refresh_token"],
    response_types: Array.isArray(candidate.response_types)
      ? (candidate.response_types as string[])
      : ["code"],
  };
}

function readJsonFile(path: string | undefined, label: string): Record<string, unknown> | undefined {
  if (!path) return undefined;

  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }

    console.warn(`${label}: failed to import legacy JSON store; continuing with SQLite state`);
    return undefined;
  }
}

function isLegacyTokenRecord(entry: unknown): entry is {
  hash: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: unknown;
} {
  if (!entry || typeof entry !== "object") return false;
  const candidate = entry as Record<string, unknown>;
  return (
    typeof candidate.hash === "string" &&
    typeof candidate.clientId === "string" &&
    Array.isArray(candidate.scopes) &&
    candidate.scopes.every((scope) => typeof scope === "string") &&
    Number.isInteger(candidate.expiresAt)
  );
}

function formatStoredResource(resource: URL | undefined): string | undefined {
  return resource?.href;
}

function parseStoredResource(resource: unknown): URL | undefined {
  if (typeof resource !== "string" || resource.length === 0) return undefined;

  try {
    return new URL(resource);
  } catch {
    return undefined;
  }
}
