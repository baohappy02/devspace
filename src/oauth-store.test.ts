import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { databasePath, openDatabase } from "./db/client.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { SqliteOAuthClientsStore, SqliteOAuthStore } from "./oauth-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-oauth-test-"));
const oauthConfig = {
  ownerToken: "test-owner-token-that-is-long-enough",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 2592000,
  scopes: ["devspace"],
  allowedRedirectHosts: ["chatgpt.com"],
};
const mcpUrl = new URL("https://agent.example.com/mcp");
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";

try {
  await testDatabaseConfiguration(join(root, "database-configuration"));
  testPersistenceAndTokenHashing(join(root, "persistence"));
  await testLegacyJsonImport(join(root, "legacy-import"));
  await testLegacyJsonImportSkippedWhenSqliteHasState(join(root, "legacy-import-nonempty"));
  await testProviderImportsLegacyJsonOnStartup(join(root, "provider-legacy-import"));
  testExpiredTokenCleanup(join(root, "expiration"));
  testTransactionalTokenRotation(join(root, "rotation"));
  await testProviderRestartRotationAndRevocation(join(root, "provider"));
} finally {
  await rm(root, { recursive: true, force: true });
}

async function writeLegacyOAuthFiles(stateDir: string, clientId: string): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  await writeFile(
    join(stateDir, "oauth-clients.json"),
    JSON.stringify(
      {
        clients: [
          {
            client_id: clientId,
            client_id_issued_at: 123,
            redirect_uris: [redirectUri],
            client_name: "Legacy ChatGPT",
          },
        ],
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(stateDir, "oauth-tokens.json"),
    JSON.stringify(
      {
        accessTokens: [
          {
            hash: "legacy-access-hash",
            clientId,
            scopes: ["devspace"],
            expiresAt,
            resource: mcpUrl.href,
          },
          {
            hash: "legacy-expired-access-hash",
            clientId,
            scopes: ["devspace"],
            expiresAt: Math.floor(Date.now() / 1000) - 1,
            resource: mcpUrl.href,
          },
          {
            hash: "legacy-wrong-scope-access-hash",
            clientId,
            scopes: ["admin"],
            expiresAt,
            resource: mcpUrl.href,
          },
        ],
        refreshTokens: [
          {
            hash: "legacy-refresh-hash",
            clientId,
            scopes: ["devspace"],
            expiresAt,
            resource: mcpUrl.href,
          },
        ],
      },
      null,
      2,
    ),
  );
}

async function testLegacyJsonImport(stateDir: string): Promise<void> {
  await writeLegacyOAuthFiles(stateDir, "legacy-client");
  const store = new SqliteOAuthStore(stateDir);
  try {
    store.importLegacyJsonStores({
      clientsFile: join(stateDir, "oauth-clients.json"),
      tokensFile: join(stateDir, "oauth-tokens.json"),
      allowedRedirectHosts: oauthConfig.allowedRedirectHosts,
      supportedScopes: oauthConfig.scopes,
    });

    const client = store.getClient("legacy-client");
    assert.equal(client?.client_id, "legacy-client");
    assert.equal(client?.client_id_issued_at, 123);
    assert.equal(store.getAccessToken("legacy-access-hash")?.resource, mcpUrl.href);
    assert.equal(store.getRefreshToken("legacy-refresh-hash")?.clientId, "legacy-client");
    assert.equal(store.getAccessToken("legacy-expired-access-hash"), undefined);
    assert.equal(store.getAccessToken("legacy-wrong-scope-access-hash"), undefined);
  } finally {
    store.close();
  }
}

async function testLegacyJsonImportSkippedWhenSqliteHasState(stateDir: string): Promise<void> {
  await writeLegacyOAuthFiles(stateDir, "legacy-client");
  const store = new SqliteOAuthStore(stateDir);
  try {
    const existingClient = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
      redirect_uris: [redirectUri],
      client_name: "Existing ChatGPT",
    });

    store.importLegacyJsonStores({
      clientsFile: join(stateDir, "oauth-clients.json"),
      tokensFile: join(stateDir, "oauth-tokens.json"),
      allowedRedirectHosts: oauthConfig.allowedRedirectHosts,
      supportedScopes: oauthConfig.scopes,
    });

    assert.ok(store.getClient(existingClient.client_id));
    assert.equal(store.getClient("legacy-client"), undefined);
    assert.equal(store.getAccessToken("legacy-access-hash"), undefined);
    assert.equal(store.getRefreshToken("legacy-refresh-hash"), undefined);
  } finally {
    store.close();
  }
}

async function testProviderImportsLegacyJsonOnStartup(stateDir: string): Promise<void> {
  const accessToken = "legacy-access-token";
  const refreshToken = "legacy-refresh-token";
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "oauth-clients.json"),
    JSON.stringify(
      {
        clients: [
          {
            client_id: "legacy-provider-client",
            client_id_issued_at: 456,
            redirect_uris: [redirectUri],
            client_name: "Legacy Provider ChatGPT",
          },
        ],
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(stateDir, "oauth-tokens.json"),
    JSON.stringify(
      {
        accessTokens: [
          {
            hash: hashToken(accessToken),
            clientId: "legacy-provider-client",
            scopes: ["devspace"],
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            resource: mcpUrl.href,
          },
        ],
        refreshTokens: [
          {
            hash: hashToken(refreshToken),
            clientId: "legacy-provider-client",
            scopes: ["devspace"],
            expiresAt: Math.floor(Date.now() / 1000) + 2592000,
            resource: mcpUrl.href,
          },
        ],
      },
      null,
      2,
    ),
  );

  const provider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  try {
    const client = await provider.clientsStore.getClient?.("legacy-provider-client");
    assert.ok(client);
    const verified = await provider.verifyAccessToken(accessToken);
    assert.equal(verified.clientId, "legacy-provider-client");

    const refreshed = await provider.exchangeRefreshToken(client, refreshToken, ["devspace"], mcpUrl);
    assert.ok(refreshed.access_token);
    assert.ok(refreshed.refresh_token);
  } finally {
    provider.close();
  }
}

async function testDatabaseConfiguration(stateDir: string): Promise<void> {
  const database = openDatabase(stateDir);
  try {
    assert.equal(database.sqlite.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(database.sqlite.pragma("synchronous", { simple: true }), 1);
    assert.equal(database.sqlite.pragma("busy_timeout", { simple: true }), 5000);
    assert.equal(database.sqlite.pragma("foreign_keys", { simple: true }), 1);

    const migrations = database.sqlite
      .prepare("select version, name from devspace_schema_migrations order by version")
      .all();
    assert.deepEqual(migrations, [
      { version: 1, name: "workspace-state" },
      { version: 2, name: "oauth-state" },
    ]);
  } finally {
    database.close();
  }

  if (process.platform !== "win32") {
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(databasePath(stateDir))).mode & 0o777, 0o600);
  }
}

function testPersistenceAndTokenHashing(stateDir: string): void {
  const accessToken = "access-token-example";
  const refreshToken = "refresh-token-example";
  const firstStore = new SqliteOAuthStore(stateDir);
  const firstClients = new SqliteOAuthClientsStore(firstStore, oauthConfig.allowedRedirectHosts);
  const client = firstClients.registerClient({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });

  firstStore.saveTokenPair({
    accessTokenHash: hashToken(accessToken),
    accessToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: mcpUrl.href,
    },
    refreshTokenHash: hashToken(refreshToken),
    refreshToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 2592000,
      resource: mcpUrl.href,
    },
  });
  firstStore.close();

  const database = openDatabase(stateDir);
  try {
    const accessHashes = database.sqlite
      .prepare("select token_hash from oauth_access_tokens")
      .pluck()
      .all() as string[];
    const refreshHashes = database.sqlite
      .prepare("select token_hash from oauth_refresh_tokens")
      .pluck()
      .all() as string[];
    assert.deepEqual(accessHashes, [hashToken(accessToken)]);
    assert.deepEqual(refreshHashes, [hashToken(refreshToken)]);
    assert.equal(accessHashes.includes(accessToken), false);
    assert.equal(refreshHashes.includes(refreshToken), false);
  } finally {
    database.close();
  }

  const restoredStore = new SqliteOAuthStore(stateDir);
  try {
    const restoredClient = restoredStore.getClient(client.client_id);
    assert.equal(restoredClient?.client_id, client.client_id);
    assert.equal(restoredStore.getAccessToken(hashToken(accessToken))?.resource, mcpUrl.href);
    assert.equal(restoredStore.getRefreshToken(hashToken(refreshToken))?.clientId, client.client_id);
  } finally {
    restoredStore.close();
  }
}

function testExpiredTokenCleanup(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);
  const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
    redirect_uris: [redirectUri],
  });
  const expiredAt = Math.floor(Date.now() / 1000) - 1;
  store.saveTokenPair({
    accessTokenHash: "expired-access-hash",
    accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
    refreshTokenHash: "expired-refresh-hash",
    refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
  });
  store.close();

  const reopened = new SqliteOAuthStore(stateDir);
  try {
    assert.equal(reopened.getAccessToken("expired-access-hash"), undefined);
    assert.equal(reopened.getRefreshToken("expired-refresh-hash"), undefined);
  } finally {
    reopened.close();
  }
}

function testTransactionalTokenRotation(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);
  try {
    const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
      redirect_uris: [redirectUri],
    });
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    store.saveRefreshToken("old-refresh-hash", {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt,
    });

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "new-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "new-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      true,
    );
    assert.equal(store.getRefreshToken("old-refresh-hash"), undefined);
    assert.ok(store.getAccessToken("new-access-hash"));
    assert.ok(store.getRefreshToken("new-refresh-hash"));

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "losing-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "losing-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      false,
    );
    assert.equal(store.getAccessToken("losing-access-hash"), undefined);
    assert.equal(store.getRefreshToken("losing-refresh-hash"), undefined);
  } finally {
    store.close();
  }
}

async function testProviderRestartRotationAndRevocation(stateDir: string): Promise<void> {
  const firstProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  const client = await firstProvider.clientsStore.registerClient?.({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });
  assert.ok(client);

  const code = "code-test-123";
  firstProvider["codes"].set(code, {
    clientId: client.client_id,
    params: {
      redirectUri,
      codeChallenge: "challenge",
      scopes: ["devspace"],
      resource: mcpUrl,
    },
    expiresAtMs: Date.now() + 60_000,
  });
  const issued = await firstProvider.exchangeAuthorizationCode(
    client,
    code,
    undefined,
    redirectUri,
    mcpUrl,
  );
  assert.ok(issued.refresh_token);
  firstProvider.close();

  const secondProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  try {
    const verified = await secondProvider.verifyAccessToken(issued.access_token);
    assert.equal(verified.clientId, client.client_id);

    const refreshed = await secondProvider.exchangeRefreshToken(
      client,
      issued.refresh_token,
      ["devspace"],
      mcpUrl,
    );
    assert.ok(refreshed.refresh_token);
    assert.notEqual(refreshed.access_token, issued.access_token);

    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, issued.refresh_token, ["devspace"], mcpUrl),
      InvalidGrantError,
    );

    await secondProvider.revokeToken(client, { token: refreshed.access_token });
    await assert.rejects(secondProvider.verifyAccessToken(refreshed.access_token), InvalidTokenError);

    await secondProvider.revokeToken(client, { token: refreshed.refresh_token });
    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, refreshed.refresh_token, ["devspace"], mcpUrl),
      InvalidGrantError,
    );
  } finally {
    secondProvider.close();
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}
