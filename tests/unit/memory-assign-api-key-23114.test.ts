/**
 * #23114 — Assigning an API key to unassigned/stale memories:
 *   - MemoryUpdatePutSchema accepts non-empty trimmed apiKeyId and rejects blank/padded values
 *   - POST /api/memory + retrieveMemories isolates retrieval per API key
 *   - PUT /api/memory/[id] assigns an API key to an unassigned/stale memory so retrieval returns it
 *   - PUT /api/memory/[id] validates that the target API key exists (or is env-key)
 *   - Duplicate (apiKeyId, key) clashes fail closed with 409 Conflict instead of overwriting
 *   - Qdrant payload re-sync updates apiKeyId in place when the point exists, falls back to
 *     upsert on 404, and stays best-effort when Qdrant fails
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-memory-assign-23114-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.VECTOR_STORE_DISABLE_VEC = "true";
process.env.API_KEY_SECRET = "test-secret-memory-assign-23114";

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const memoryRoute = await import("../../src/app/api/memory/route.ts");
const memoryIdRoute = await import("../../src/app/api/memory/[id]/route.ts");
const store = await import("../../src/lib/memory/store.ts");
const {
  syncSemanticMemoryPoint,
  upsertSemanticMemoryPoint,
  deleteSemanticMemoryPoint,
  _setQdrantTimeoutsForTest,
} = await import("../../src/lib/memory/qdrant.ts");
const { invalidateMemorySettingsCache } = await import("../../src/lib/memory/settings.ts");
const { retrieveMemories, retrievePreview } = await import("../../src/lib/memory/retrieval.ts");
const { memoryManager } = await import("../../src/lib/memory/index.ts");
const { ObsidianBackend } = await import("../../src/lib/memory/obsidianBackend.ts");
const { getVectorStore, _resetVectorStoreSingleton } =
  await import("../../src/lib/memory/vectorStore.ts");
const { MemoryType } = await import("../../src/lib/memory/types.ts");
const { MemoryUpdatePutSchema } = await import("../../src/shared/schemas/memory.ts");
const memoryVec = await import("../../src/lib/db/memoryVec.ts");
const { SYNTHETIC_ENV_API_KEY_ID, SYNTHETIC_SELF_LOOP_API_KEY_ID } =
  await import("../../src/shared/constants/apiKeyIdentities.ts");

const ORIGINAL_FETCH = globalThis.fetch;

async function drainSetImmediate(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
  label = "condition"
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function resetStorage(): Promise<void> {
  await drainSetImmediate();
  core.resetDbInstance();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      if (fs.existsSync(TEST_DATA_DIR)) {
        fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      break;
    } catch (error: unknown) {
      const code = (error as { code?: string } | null)?.code;
      if ((code === "EBUSY" || code === "EPERM") && attempt < 9) {
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      } else {
        throw error;
      }
    }
  }
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  await updateSettings({ requireLogin: false, qdrantEnabled: false, qdrantHost: "" });
  invalidateMemorySettingsCache();
}

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) };
}

function makeJsonRequest(url: string, method: "POST" | "PUT", body: unknown): Request {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test.beforeEach(async () => {
  _setQdrantTimeoutsForTest(null);
  globalThis.fetch = ORIGINAL_FETCH;
  await resetStorage();
});

test.afterEach(async () => {
  _setQdrantTimeoutsForTest(null);
  globalThis.fetch = ORIGINAL_FETCH;
  await drainSetImmediate();
});

test.after(async () => {
  _setQdrantTimeoutsForTest(null);
  globalThis.fetch = ORIGINAL_FETCH;
  await drainSetImmediate();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("MemoryUpdatePutSchema accepts valid apiKeyId and rejects blank or padded values", () => {
  assert.equal(MemoryUpdatePutSchema.safeParse({ apiKeyId: "key-1" }).success, true);
  assert.equal(MemoryUpdatePutSchema.safeParse({ apiKeyId: "" }).success, false);
  assert.equal(MemoryUpdatePutSchema.safeParse({ apiKeyId: "   " }).success, false);
  assert.equal(MemoryUpdatePutSchema.safeParse({ apiKeyId: " key-1 " }).success, false);
  assert.equal(MemoryUpdatePutSchema.safeParse({ apiKeyId: 123 }).success, false);
});

test("POST /api/memory with an API key is returned by retrieval for that key only", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");

  const res = await memoryRoute.POST(
    makeJsonRequest("http://localhost/api/memory", "POST", {
      type: MemoryType.FACTUAL,
      key: "deploy.region",
      content: "Primary production cluster runs in eu-west-1",
      apiKeyId: keyA.id,
    })
  );
  assert.equal(res.status, 200);

  const hitsA = await retrieveMemories(keyA.id, {
    query: "production cluster",
    retrievalStrategy: "hybrid",
  });
  const hitsB = await retrieveMemories(keyB.id, {
    query: "production cluster",
    retrievalStrategy: "hybrid",
  });

  assert.equal(hitsA.length, 1);
  assert.equal(hitsA[0].key, "deploy.region");
  assert.equal(hitsA[0].apiKeyId, keyA.id);
  assert.deepEqual(hitsB, []);
});

test("PUT /api/memory/[id] assigns an API key to an unassigned memory and makes it retrievable", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");

  // Unassigned legacy memory created with empty apiKeyId
  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "user.timezone",
    content: "Operator works in Lisbon UTC+0 timezone",
    metadata: { source: "legacy" },
    expiresAt: null,
  });

  // Before assign: neither key retrieves it
  assert.deepEqual(
    await retrieveMemories(keyA.id, { query: "Lisbon timezone", retrievalStrategy: "hybrid" }),
    []
  );
  assert.deepEqual(await retrieveMemories(keyA.id, { retrievalStrategy: "exact" }), []);

  // Assign via PUT /api/memory/[id]
  const res = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", {
      apiKeyId: keyA.id,
    }),
    makeParams(orphan.id)
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true });

  // Cache invalidated and persisted
  const updated = await store.getMemory(orphan.id);
  assert.equal(updated?.apiKeyId, keyA.id);
  assert.equal(updated?.content, "Operator works in Lisbon UTC+0 timezone");

  // Retrieval now returns it for keyA (exact + hybrid) and never for keyB
  const exactHitsA = await retrieveMemories(keyA.id, { retrievalStrategy: "exact" });
  assert.deepEqual(
    exactHitsA.map((m) => m.id),
    [orphan.id]
  );

  const hybridHitsA = await retrieveMemories(keyA.id, {
    query: "Lisbon timezone",
    retrievalStrategy: "hybrid",
  });
  assert.deepEqual(
    hybridHitsA.map((m) => m.id),
    [orphan.id]
  );

  assert.deepEqual(
    await retrieveMemories(keyB.id, { query: "Lisbon timezone", retrievalStrategy: "hybrid" }),
    []
  );

  // Assigning apiKeyId without changing content/key must not needlessly queue vector reindex
  await drainSetImmediate();
  memoryVec.markMemoryNeedsReindex(orphan.id, false);
  const resReassign = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", {
      apiKeyId: keyB.id,
    }),
    makeParams(orphan.id)
  );
  assert.equal(resReassign.status, 200);
  await drainSetImmediate();
  const pending = memoryVec.getMemoryReindexQueue(100);
  assert.equal(
    pending.some((item) => item.id === orphan.id),
    false
  );
});

test("PUT /api/memory/[id] can reassign a memory whose previous API key was deleted", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const stale = await store.createMemory({
    apiKeyId: "deleted-key-id",
    sessionId: "",
    type: MemoryType.PROCEDURAL,
    key: "release.steps",
    content: "Run focused tests before opening a pull request",
    metadata: {},
    expiresAt: null,
  });

  const res = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${stale.id}`, "PUT", { apiKeyId: keyA.id }),
    makeParams(stale.id)
  );
  assert.equal(res.status, 200);

  const hitsA = await retrieveMemories(keyA.id, { retrievalStrategy: "exact" });
  assert.deepEqual(
    hitsA.map((m) => m.id),
    [stale.id]
  );
  assert.deepEqual(await retrieveMemories("deleted-key-id", { retrievalStrategy: "exact" }), []);
});

test("PUT /api/memory/[id] validates target apiKeyId existence while allowing env-key", async () => {
  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "env.preference",
    content: "Prefer concise diffs",
    metadata: {},
    expiresAt: null,
  });

  // Unknown key is rejected with 400 and does not mutate the memory
  const unknownRes = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", {
      apiKeyId: "key-does-not-exist",
    }),
    makeParams(orphan.id)
  );
  assert.equal(unknownRes.status, 400);
  assert.equal((await store.getMemory(orphan.id))?.apiKeyId, "");

  // Also ensure an explicit synthetic self-loop id cannot pass even if a DB row shares its id
  core
    .getDbInstance()
    .prepare(
      "INSERT OR IGNORE INTO api_keys (id, name, key, machine_id, created_at) VALUES (?, ?, ?, ?, ?)"
    )
    .run(
      SYNTHETIC_SELF_LOOP_API_KEY_ID,
      "shadow-self-loop",
      "sk-shadow",
      "machine-1",
      new Date().toISOString()
    );
  const selfLoopRes = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", {
      apiKeyId: SYNTHETIC_SELF_LOOP_API_KEY_ID,
    }),
    makeParams(orphan.id)
  );
  assert.equal(selfLoopRes.status, 400);
  assert.equal((await store.getMemory(orphan.id))?.apiKeyId, "");

  // Deployment environment key is allowed
  const envRes = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", {
      apiKeyId: SYNTHETIC_ENV_API_KEY_ID,
    }),
    makeParams(orphan.id)
  );
  assert.equal(envRes.status, 200);
  const envHits = await retrieveMemories(SYNTHETIC_ENV_API_KEY_ID, { retrievalStrategy: "exact" });
  assert.deepEqual(
    envHits.map((m) => m.id),
    [orphan.id]
  );
});

test("PUT /api/memory/[id] rejects (apiKeyId, key) clash with 409 Conflict and preserves both rows", async () => {
  const keyA = await createApiKey("Team A", "machine-1");

  const existingOwned = await store.createMemory({
    apiKeyId: keyA.id,
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "user.city",
    content: "Porto",
    metadata: {},
    expiresAt: null,
  });

  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "user.city",
    content: "Lisbon",
    metadata: {},
    expiresAt: null,
  });

  const conflictRes = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", {
      apiKeyId: keyA.id,
    }),
    makeParams(orphan.id)
  );
  assert.equal(conflictRes.status, 409);
  const conflictBody = (await conflictRes.json()) as {
    error?: { code?: string; message?: string; conflictingId?: string };
  };
  assert.equal(conflictBody.error?.code, "MEMORY_KEY_CONFLICT");
  assert.equal(conflictBody.error?.conflictingId, existingOwned.id);
  assert.ok(conflictBody.error?.message);

  // Neither row was mutated or overwritten (verified both via API cache and directly in SQLite)
  assert.equal((await store.getMemory(existingOwned.id))?.content, "Porto");
  assert.equal((await store.getMemory(existingOwned.id))?.apiKeyId, keyA.id);
  assert.equal((await store.getMemory(orphan.id))?.content, "Lisbon");
  assert.equal((await store.getMemory(orphan.id))?.apiKeyId, "");
  const dbRows = core
    .getDbInstance()
    .prepare("SELECT id, api_key_id, key, content FROM memories WHERE id IN (?, ?)")
    .all(existingOwned.id, orphan.id) as Array<{
    id: string;
    api_key_id: string;
    key: string;
    content: string;
  }>;
  const byId = new Map(dbRows.map((r) => [r.id, r]));
  assert.deepEqual(byId.get(existingOwned.id), {
    id: existingOwned.id,
    api_key_id: keyA.id,
    key: "user.city",
    content: "Porto",
  });
  assert.deepEqual(byId.get(orphan.id), {
    id: orphan.id,
    api_key_id: "",
    key: "user.city",
    content: "Lisbon",
  });

  // Renaming the key alongside assignment resolves the clash cleanly
  const renamedRes = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", {
      key: "user.city.legacy",
      apiKeyId: keyA.id,
    }),
    makeParams(orphan.id)
  );
  assert.equal(renamedRes.status, 200);
  const hitsA = await retrieveMemories(keyA.id, { retrievalStrategy: "exact" });
  assert.deepEqual(hitsA.map((m) => m.key).sort(), ["user.city", "user.city.legacy"]);
});

test("updateMemory re-syncs Qdrant payload apiKeyId in place when the point exists", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "sess-1",
    type: MemoryType.SEMANTIC,
    key: "arch.notes",
    content: "Use WAL journaling for SQLite",
    metadata: { tag: "db" },
    expiresAt: null,
  });

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_assign",
  });

  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({ url, method, body });

    if (url.endsWith(`/collections/test_mem_assign/points/${orphan.id}`) && method === "GET") {
      return new Response(
        JSON.stringify({
          result: {
            id: orphan.id,
            payload: { key: "arch.notes", content: "Use WAL journaling for SQLite", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes("/points/payload") && method === "POST") {
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response("unexpected call", { status: 500 });
  }) as typeof fetch;

  const res = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", { apiKeyId: keyA.id }),
    makeParams(orphan.id)
  );
  assert.equal(res.status, 200);

  await waitForCondition(
    () => calls.some((c) => c.url.includes("/points/payload") && c.method === "POST"),
    2000,
    "detached Qdrant set-payload call"
  );
  const payloadCall = calls.find((c) => c.url.includes("/points/payload") && c.method === "POST");
  assert.ok(payloadCall, "expected Qdrant set-payload call when updating apiKeyId");
  assert.deepEqual(payloadCall.body?.points, [orphan.id]);
  const sentPayload = payloadCall.body?.payload as Record<string, unknown>;
  assert.equal(sentPayload?.apiKeyId, keyA.id);
  // Payload-only updates must never overwrite embedded text fields (`key`/`content`)
  assert.equal(sentPayload?.key, undefined);
  assert.equal(sentPayload?.content, undefined);
  // In-place payload update must not call any embeddings endpoint
  assert.equal(
    calls.some((c) => c.url.includes("/embeddings")),
    false,
    "in-place apiKeyId sync should not re-embed"
  );
});

test("updateMemory stays best-effort when Qdrant sync fails during apiKeyId assignment", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "qdrant.down",
    content: "Should still save to SQLite if Qdrant is unreachable",
    metadata: {},
    expiresAt: null,
  });

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_assign",
  });

  let fetchAttempts = 0;
  globalThis.fetch = (async () => {
    fetchAttempts += 1;
    throw new Error("ECONNREFUSED");
  }) as typeof fetch;

  const res = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", { apiKeyId: keyA.id }),
    makeParams(orphan.id)
  );
  assert.equal(res.status, 200);
  assert.equal((await store.getMemory(orphan.id))?.apiKeyId, keyA.id);
  await waitForCondition(() => fetchAttempts >= 1, 2000, "detached Qdrant failure attempt");
  await drainSetImmediate();
});

test("PUT /api/memory/[id] keeps content edits and unchanged stale apiKeyId working, while rejecting key rename clashes", async () => {
  const keyA = await createApiKey("Team A", "machine-1");

  const stale = await store.createMemory({
    apiKeyId: "deleted-key-legacy",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "legacy.note",
    content: "Before edit",
    metadata: {},
    expiresAt: null,
  });

  // Editing content or sending the same stale apiKeyId should remain idempotent (200)
  const sameKeyRes = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${stale.id}`, "PUT", {
      apiKeyId: "deleted-key-legacy",
      content: "After edit",
    }),
    makeParams(stale.id)
  );
  assert.equal(sameKeyRes.status, 200);
  assert.equal((await store.getMemory(stale.id))?.content, "After edit");

  // Concurrent guard: if memoryManager.get sees the old stale apiKeyId and another writer assigns
  // a valid keyA before memoryManager.update runs, the stale content edit must NOT revert ownership.
  const originalGet = memoryManager.get.bind(memoryManager);
  let intercepted = false;
  (memoryManager as { get: typeof memoryManager.get }).get = async (lookupId: string) => {
    const found = await originalGet(lookupId);
    if (!intercepted && lookupId === stale.id && found) {
      intercepted = true;
      await store.updateMemory(stale.id, { apiKeyId: keyA.id });
    }
    return found;
  };
  try {
    const concurrentEditRes = await memoryIdRoute.PUT(
      makeJsonRequest(`http://localhost/api/memory/${stale.id}`, "PUT", {
        apiKeyId: "deleted-key-legacy",
        content: "After concurrent edit",
      }),
      makeParams(stale.id)
    );
    assert.equal(concurrentEditRes.status, 200);
    assert.equal(intercepted, true);
    const afterConcurrent = await store.getMemory(stale.id);
    assert.equal(afterConcurrent?.content, "After concurrent edit");
    assert.equal(
      afterConcurrent?.apiKeyId,
      keyA.id,
      "unchanged stale apiKeyId must be stripped and never overwrite concurrent valid assignment"
    );
  } finally {
    (memoryManager as { get: typeof memoryManager.get }).get = originalGet;
  }

  // Two memories under the same keyA cannot be renamed onto each other's key
  const m1 = await store.createMemory({
    apiKeyId: keyA.id,
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "pref.a",
    content: "A",
    metadata: {},
    expiresAt: null,
  });
  const m2 = await store.createMemory({
    apiKeyId: keyA.id,
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "pref.b",
    content: "B",
    metadata: {},
    expiresAt: null,
  });

  const renameClash = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${m2.id}`, "PUT", { key: "pref.a" }),
    makeParams(m2.id)
  );
  assert.equal(renameClash.status, 409);
  assert.equal((await store.getMemory(m1.id))?.content, "A");
  assert.equal((await store.getMemory(m2.id))?.key, "pref.b");
});

test("syncSemanticMemoryPoint falls back to upsert on 404 and does not call payload on 500", async () => {
  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_sync",
    qdrantEmbeddingModel: "invalid-model-without-slash",
  });

  const pointInput = {
    id: "mem-404-test",
    apiKeyId: "key-1",
    sessionId: "",
    key: "sync.test",
    content: "Fallback test",
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: null,
  };

  // Case 1: GET point returns 404 -> falls back to upsertSemanticMemoryPoint (which invokes embedText)
  const calls404: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls404.push({ url, method: init?.method ?? "GET" });
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const res404 = await syncSemanticMemoryPoint(pointInput, { reembed: false });
  assert.equal(res404.ok, false);
  // Confirms execution entered upsertSemanticMemoryPoint -> embedText validation
  assert.match(res404.error ?? "", /Invalid embedding model/);
  assert.equal(calls404.length, 1);
  assert.equal(calls404[0].method, "GET");

  // Case 2: GET point returns 500 -> fails cleanly without posting payload or calling embedText
  const calls500: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls500.push({ url, method: init?.method ?? "GET" });
    return new Response("internal error", { status: 500 });
  }) as typeof fetch;

  const res500 = await syncSemanticMemoryPoint(pointInput, { reembed: false });
  assert.equal(res500.ok, false);
  assert.equal(res500.error, "internal error");
  assert.equal(calls500.length, 1);

  // Case 3: GET point returns 200 but POST /points/payload returns 500
  const callsPayloadFail: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    callsPayloadFail.push({ url, method });
    if (method === "GET") {
      return new Response(
        JSON.stringify({
          result: {
            id: pointInput.id,
            payload: { key: pointInput.key, content: pointInput.content, apiKeyId: "key-1" },
          },
        }),
        { status: 200 }
      );
    }
    return new Response("payload failed", { status: 500 });
  }) as typeof fetch;

  const resPayloadFail = await syncSemanticMemoryPoint(pointInput, { reembed: false });
  assert.equal(resPayloadFail.ok, false);
  assert.equal(resPayloadFail.error, "payload failed");
  assert.equal(callsPayloadFail.length, 2);

  // Case 4: GET point returns 200 with malformed JSON -> fails closed without calling payload POST
  const callsBadJson: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    callsBadJson.push({ url, method: init?.method ?? "GET" });
    return new Response("{malformed-json", { status: 200 });
  }) as typeof fetch;

  const resBadJson = await syncSemanticMemoryPoint(pointInput, { reembed: false });
  assert.equal(resBadJson.ok, false);
  assert.match(resBadJson.error ?? "", /Invalid JSON/i);
  assert.equal(callsBadJson.length, 1);
});

test("updateMemory serializes concurrent Qdrant syncs per memory id so latest apiKeyId wins", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");
  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "race.ownership",
    content: "Ownership race regression",
    metadata: {},
    expiresAt: null,
  });

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_race",
  });

  let releaseFirstGet: (() => void) | null = null;
  let firstGetEntered: (() => void) | null = null;
  const firstGetStarted = new Promise<void>((resolve) => {
    firstGetEntered = resolve;
  });
  let getCount = 0;
  const writtenApiKeyIds: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${orphan.id}`)) {
      getCount += 1;
      if (getCount === 1) {
        firstGetEntered?.();
        await new Promise<void>((resolve) => {
          releaseFirstGet = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          result: {
            id: orphan.id,
            payload: {
              key: "race.ownership",
              content: "Ownership race regression",
              apiKeyId: "",
            },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        payload?: { apiKeyId?: string };
      };
      writtenApiKeyIds.push(String(body.payload?.apiKeyId ?? ""));
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  // Start request A (assign -> keyA) and pause it mid-flight on Qdrant GET
  const reqA = memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", { apiKeyId: keyA.id }),
    makeParams(orphan.id)
  );
  let resA: Response;
  let resB: Response;
  try {
    await withTimeout(firstGetStarted, 2000, "Timed out waiting for request A Qdrant GET");

    // While request A is waiting on Qdrant, request B reassigns the same memory to keyB
    const reqB = memoryIdRoute.PUT(
      makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", { apiKeyId: keyB.id }),
      makeParams(orphan.id)
    );

    // Wait until request B has committed keyB into SQLite before releasing request A's delayed GET.
    // Without per-id FIFO serialization, B would race ahead into Qdrant and A would overwrite it.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const row = core
        .getDbInstance()
        .prepare("SELECT api_key_id FROM memories WHERE id = ?")
        .get(orphan.id) as { api_key_id: string } | undefined;
      if (row?.api_key_id === keyB.id) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const midRow = core
      .getDbInstance()
      .prepare("SELECT api_key_id FROM memories WHERE id = ?")
      .get(orphan.id) as { api_key_id: string } | undefined;
    assert.equal(midRow?.api_key_id, keyB.id, "request B should commit keyB to SQLite first");
    assert.equal(getCount, 1, "request B must stay queued behind request A before entering Qdrant");
    assert.equal(
      writtenApiKeyIds.length,
      0,
      "no payload write should occur before request A resumes"
    );

    // Release request A's delayed Qdrant GET and wait for both updates + detached syncs to settle
    releaseFirstGet?.();
    [resA, resB] = await Promise.all([reqA, reqB]);
  } finally {
    releaseFirstGet?.();
  }
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);

  await waitForCondition(() => writtenApiKeyIds.length >= 2, 2000, "serialized Qdrant sync writes");
  // Authoritative SQLite row and final Qdrant payload must both hold keyB (never reverted to keyA)
  assert.equal((await store.getMemory(orphan.id))?.apiKeyId, keyB.id);
  assert.equal(getCount, 2);
  assert.equal(writtenApiKeyIds.length, 2);
  assert.equal(writtenApiKeyIds[writtenApiKeyIds.length - 1], keyB.id);
});

test("syncSemanticMemoryPoint 404 fallback completes full upsert with new apiKeyId and retrieval guards SQLite ownership", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-embed-23114",
    name: "test-openai-embed",
    isActive: true,
  });

  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "qdrant.fallback",
    content: "Memory created before Qdrant was enabled",
    metadata: { origin: "legacy" },
    expiresAt: new Date("2028-01-01T00:00:00.000Z"),
  });

  // Legitimate memory owned by keyA so we also verify fallback when stale Qdrant hits are filtered out
  const localForA = await store.createMemory({
    apiKeyId: keyA.id,
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "qdrant.local.a",
    content: "Qdrant enabled fallback record owned by keyA",
    metadata: {},
    expiresAt: null,
  });

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_fallback",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
    memoryVectorStore: "qdrant",
    memoryEmbeddingSource: "remote",
    memoryEmbeddingProviderModel: "openai/text-embedding-3-small",
  });
  invalidateMemorySettingsCache();

  const putBodies: Array<Record<string, unknown>> = [];
  const searchCalls: Array<{ filterApiKeyId?: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";

    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith(`/points/${orphan.id}`)) {
      return new Response("Not found", { status: 404 });
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_fallback")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (method === "POST" && url.includes("/points/search")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        filter?: { must?: Array<{ key?: string; match?: { value?: string } }> };
      };
      const apiKeyFilter = body.filter?.must?.find((m) => m.key === "apiKeyId")?.match?.value;
      searchCalls.push({ filterApiKeyId: apiKeyFilter });
      // Always return orphan.id (now owned by keyB in SQLite) to simulate a stale Qdrant payload
      return new Response(
        JSON.stringify({
          result: [{ id: orphan.id, score: 0.99, payload: { apiKeyId: apiKeyFilter ?? "" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  // Assign orphan -> keyB; 404 triggers detached full upsert carrying keyB and expiresAtUnix
  const res = await memoryIdRoute.PUT(
    makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", { apiKeyId: keyB.id }),
    makeParams(orphan.id)
  );
  assert.equal(res.status, 200);
  await waitForCondition(() => putBodies.length >= 1, 2000, "detached 404 fallback Qdrant upsert");
  assert.equal(putBodies.length, 1);
  const point = (putBodies[0].points as Array<{ id: string; payload: Record<string, unknown> }>)[0];
  assert.equal(point.id, orphan.id);
  assert.equal(point.payload.apiKeyId, keyB.id);
  assert.equal(
    point.payload.expiresAtUnix,
    Math.floor(new Date("2028-01-01T00:00:00.000Z").getTime() / 1000)
  );

  // Stale Qdrant hit for keyA must be filtered out across semantic, hybrid, and retrievePreview,
  // falling back to keyA's own SQLite memory without leaking orphan.id
  for (const strategy of ["semantic", "hybrid"] as const) {
    const hitsA = await retrieveMemories(keyA.id, {
      query: "Qdrant enabled",
      retrievalStrategy: strategy,
    });
    assert.deepEqual(
      hitsA.map((m) => m.id),
      [localForA.id],
      `strategy=${strategy} must drop stale Qdrant hit for keyB and fall back to keyA's local memory`
    );
  }

  const previewA = await retrievePreview(keyA.id, "Qdrant enabled", {
    strategy: "semantic",
    maxTokens: 2000,
    limit: 10,
  });
  assert.deepEqual(
    previewA.items.map((item) => item.memory.id),
    [localForA.id]
  );

  // Global preview (apiKeyId=null) remains unscoped and returns the Qdrant hit
  const previewGlobal = await retrievePreview(null, "Qdrant enabled", {
    strategy: "semantic",
    maxTokens: 2000,
    limit: 10,
  });
  assert.deepEqual(
    previewGlobal.items.map((item) => item.memory.id),
    [orphan.id]
  );

  // keyB legitimately retrieves orphan.id directly from Qdrant
  const ownedHits = await retrieveMemories(keyB.id, {
    query: "Qdrant enabled",
    retrievalStrategy: "semantic",
  });
  assert.deepEqual(
    ownedHits.map((m) => m.id),
    [orphan.id]
  );

  // Prove Qdrant /points/search was actually invoked for every retrieval above (no false pass)
  assert.deepEqual(
    searchCalls.map((c) => c.filterApiKeyId),
    [keyA.id, keyA.id, keyA.id, undefined, keyB.id]
  );
});

test("sqlite-vec searchVector and searchHybrid immediately isolate by reassigned apiKeyId without re-embedding", async (t) => {
  const savedDisable = process.env.VECTOR_STORE_DISABLE_VEC;
  delete process.env.VECTOR_STORE_DISABLE_VEC;
  _resetVectorStoreSingleton();

  try {
    const vec = getVectorStore();
    if (!vec) {
      t.skip("sqlite-vec native extension unavailable on this host");
      return;
    }

    const keyA = await createApiKey("Team A", "machine-1");
    const keyB = await createApiKey("Team B", "machine-1");
    const orphan = await store.createMemory({
      apiKeyId: "",
      sessionId: "",
      type: MemoryType.SEMANTIC,
      key: "vec.assign",
      content: "Vector isolation after ownership assignment",
      metadata: {},
      expiresAt: null,
    });

    const ready = await vec.ensureReady({
      source: "static",
      model: "test-vec-4d",
      dimensions: 4,
      signature: "test-vec-4d:4",
      reason: "test",
    });
    assert.equal(ready.ready, true);

    const embedding = new Float32Array([1, 0, 0, 0]);
    await vec.upsertVector(orphan.id, embedding);

    // Before assignment: neither key sees the vector hit
    assert.deepEqual(await vec.searchVector(embedding, 5, keyA.id), []);
    assert.deepEqual(await vec.searchHybrid(embedding, "isolation assignment", 5, keyA.id), []);

    // Assign to keyA via route (no vector re-embed needed)
    const res = await memoryIdRoute.PUT(
      makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", { apiKeyId: keyA.id }),
      makeParams(orphan.id)
    );
    assert.equal(res.status, 200);

    const hitsA = await vec.searchVector(embedding, 5, keyA.id);
    assert.deepEqual(
      hitsA.map((h) => h.memoryId),
      [orphan.id]
    );
    const hybridA = await vec.searchHybrid(embedding, "isolation assignment", 5, keyA.id);
    assert.deepEqual(
      hybridA.map((h) => h.memoryId),
      [orphan.id]
    );
    assert.deepEqual(await vec.searchVector(embedding, 5, keyB.id), []);
  } finally {
    if (savedDisable === undefined) delete process.env.VECTOR_STORE_DISABLE_VEC;
    else process.env.VECTOR_STORE_DISABLE_VEC = savedDisable;
    _resetVectorStoreSingleton();
  }
});

test("ObsidianBackend.update inserts apiKeyId into legacy frontmatter that lacked the field", async () => {
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-obsidian-23114-"));
  try {
    const legacyId = "legacy-note-1";
    const notePath = path.join(vaultDir, "legacy.md");
    fs.writeFileSync(
      notePath,
      [
        "---",
        `id: ${legacyId}`,
        "type: factual",
        "key: legacy.note",
        "createdAt: 2026-01-01T00:00:00.000Z",
        "updatedAt: 2026-01-01T00:00:00.000Z",
        "---",
        "",
        "Legacy note without apiKeyId",
      ].join("\n"),
      "utf-8"
    );

    const backend = new ObsidianBackend(vaultDir);
    await backend.initialize();
    assert.equal((await backend.get(legacyId))?.apiKeyId, "");

    assert.equal(await backend.update(legacyId, { apiKeyId: "key-assigned" }), true);
    const reloaded = await backend.get(legacyId);
    assert.equal(reloaded?.apiKeyId, "key-assigned");
    assert.equal(reloaded?.content.trim(), "Legacy note without apiKeyId");
  } finally {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

test("PUT /api/memory/[id] does not block on unresponsive Qdrant and deleteMemory cancels stalled Qdrant sync", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "qdrant.hang",
    content: "Should commit without waiting for Qdrant",
    metadata: {},
    expiresAt: null,
  });

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_hang",
  });

  let stalledGetSignal: AbortSignal | undefined;
  let stalledGetEntered: (() => void) | null = null;
  const stalledGetStarted = new Promise<void>((resolve) => {
    stalledGetEntered = resolve;
  });
  let deleteCallCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${orphan.id}`)) {
      stalledGetSignal = init?.signal ?? undefined;
      stalledGetEntered?.();
      return await new Promise<Response>((_, reject) => {
        if (stalledGetSignal?.aborted) {
          reject(stalledGetSignal.reason ?? new Error("Aborted"));
          return;
        }
        stalledGetSignal?.addEventListener(
          "abort",
          () => reject(stalledGetSignal?.reason ?? new Error("Aborted")),
          { once: true }
        );
      });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCallCount += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  // 1) PUT must return immediately after SQLite commit even while Qdrant GET is hung
  const putRes = await withTimeout(
    memoryIdRoute.PUT(
      makeJsonRequest(`http://localhost/api/memory/${orphan.id}`, "PUT", { apiKeyId: keyA.id }),
      makeParams(orphan.id)
    ),
    1500,
    "PUT blocked on hung Qdrant sync"
  );
  assert.equal(putRes.status, 200);
  assert.equal((await store.getMemory(orphan.id))?.apiKeyId, keyA.id);

  // Wait for the detached sync to enter Qdrant GET
  await withTimeout(stalledGetStarted, 1500, "Timed out waiting for background Qdrant GET");

  // 2) deleteMemory must cancel the stalled update sync immediately and delete from Qdrant + SQLite
  const deleted = await withTimeout(
    store.deleteMemory(orphan.id),
    1500,
    "deleteMemory blocked behind hung Qdrant sync"
  );
  assert.equal(deleted, true);
  assert.equal(
    stalledGetSignal?.aborted,
    true,
    "deleteMemory should abort in-flight Qdrant update"
  );
  assert.equal(deleteCallCount, 1);
  assert.equal(await store.getMemory(orphan.id), null);
});

test("deleteMemory cancels stalled embedding re-embed work without cooling down provider connection", async () => {
  const conn = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-embed-cancel-23114",
    name: "test-openai-embed-cancel",
    isActive: true,
  });
  const item = await store.createMemory({
    apiKeyId: "key-embed-cancel",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "embed.hang",
    content: "Initial content",
    metadata: {},
    expiresAt: null,
  });

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_embed_cancel",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });

  let embedSignal: AbortSignal | undefined;
  let embedEntered: (() => void) | null = null;
  const embedStarted = new Promise<void>((resolve) => {
    embedEntered = resolve;
  });
  let deleteCallCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      embedSignal = init?.signal ?? undefined;
      embedEntered?.();
      return await new Promise<Response>((_, reject) => {
        if (embedSignal?.aborted) {
          reject(embedSignal.reason ?? new Error("Aborted"));
          return;
        }
        embedSignal?.addEventListener(
          "abort",
          () => reject(embedSignal?.reason ?? new Error("Aborted")),
          { once: true }
        );
      });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCallCount += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  // Content edit triggers Qdrant re-embed, but updateMemory must return immediately
  const ok = await withTimeout(
    store.updateMemory(item.id, { content: "Updated content triggering re-embed" }),
    1500,
    "updateMemory blocked on hung embedding"
  );
  assert.equal(ok, true);

  await withTimeout(embedStarted, 1500, "Timed out waiting for embedding request");

  const deleted = await withTimeout(
    store.deleteMemory(item.id),
    1500,
    "deleteMemory blocked behind hung embedding"
  );
  assert.equal(deleted, true);
  assert.equal(embedSignal?.aborted, true, "deleteMemory should abort in-flight embedding request");
  assert.equal(deleteCallCount, 1);
  assert.equal(await store.getMemory(item.id), null);

  // Aborting on behalf of delete must not cool down or deactivate the provider connection
  await drainSetImmediate();
  const connRow = core
    .getDbInstance()
    .prepare(
      "SELECT is_active, test_status, rate_limited_until FROM provider_connections WHERE id = ?"
    )
    .get(conn.id) as
    | { is_active: number; test_status: string | null; rate_limited_until: string | null }
    | undefined;
  assert.equal(connRow?.is_active, 1);
  assert.equal(connRow?.rate_limited_until ?? null, null);
});

test("Qdrant sync, upsert, and delete bound hung network and embedding calls via timeout", async () => {
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-timeout-23114",
    name: "test-openai-timeout",
    isActive: true,
  });
  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_timeout",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });

  const observedSignals: Array<AbortSignal | undefined> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const sig = init?.signal ?? undefined;
    observedSignals.push(sig);
    return await new Promise<Response>((_, reject) => {
      if (sig?.aborted) {
        reject(sig.reason ?? new Error("Aborted"));
        return;
      }
      sig?.addEventListener("abort", () => reject(sig.reason ?? new Error("Aborted")), {
        once: true,
      });
    });
  }) as typeof fetch;

  const sample = {
    id: "mem-timeout-1",
    apiKeyId: "key-1",
    sessionId: "",
    key: "timeout.test",
    content: "Timeout test",
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: null,
  };

  const syncRes = await withTimeout(
    syncSemanticMemoryPoint(sample, { reembed: false, timeoutMs: 40 }),
    1500,
    "sync hung"
  );
  assert.equal(syncRes.ok, false);
  assert.match(syncRes.error ?? "", /timed out|abort/i);

  const upsertRes = await withTimeout(
    upsertSemanticMemoryPoint(sample, { timeoutMs: 40 }),
    1500,
    "upsert hung"
  );
  assert.equal(upsertRes.ok, false);
  assert.match(upsertRes.error ?? "", /timed out|abort/i);

  const deleteRes = await withTimeout(
    deleteSemanticMemoryPoint(sample.id, { timeoutMs: 40 }),
    1500,
    "delete hung"
  );
  assert.equal(deleteRes.ok, false);
  assert.match(deleteRes.error ?? "", /timed out|abort/i);

  assert.equal(observedSignals.length, 3);
  assert.ok(
    observedSignals.every((s) => s?.aborted === true),
    "every timed-out fetch must receive an aborted AbortSignal"
  );
});

test("deleteMemory advances immediately even when hung Qdrant GET ignores AbortSignal", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const item = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "noncooperative.get",
    content: "Non-cooperative fetch must not freeze chain",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_noncoop",
  });

  let getEntered: (() => void) | null = null;
  const getStarted = new Promise<void>((resolve) => {
    getEntered = resolve;
  });
  let deleteCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${item.id}`)) {
      getEntered?.();
      // Deliberately ignore init.signal and never resolve or reject
      return await new Promise<Response>(() => {});
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCalls += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  assert.equal(await store.updateMemory(item.id, { apiKeyId: keyA.id }), true);
  await withTimeout(getStarted, 1500, "Timed out waiting for non-cooperative GET");

  const deleted = await withTimeout(
    store.deleteMemory(item.id),
    1500,
    "deleteMemory must advance past a non-cooperative hung GET"
  );
  assert.equal(deleted, true);
  assert.equal(deleteCalls, 1);
  assert.equal(await store.getMemory(item.id), null);
});

test("deleteMemory serializes after an outbound PUT and reconciles a late-landed timed-out PUT", async () => {
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-b1-23114",
    name: "test-openai-b1",
    isActive: true,
  });
  // Part A: outbound PUT /points?wait=true is NOT aborted early by deleteMemory; delete runs after
  const itemA = await store.createMemory({
    apiKeyId: "key-b1-a",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b1.serial",
    content: "Initial A",
    metadata: {},
    expiresAt: null,
  });
  const itemB = await store.createMemory({
    apiKeyId: "key-b1-b",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b1.late",
    content: "Initial B",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_b1",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });

  const remotePoints = new Map<string, Record<string, unknown>>();
  const opsA: string[] = [];
  let putEnteredA: (() => void) | null = null;
  const putStartedA = new Promise<void>((resolve) => {
    putEnteredA = resolve;
  });
  let releasePutA: (() => void) | null = null;
  let putSignalA: AbortSignal | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.2, 0.3, 0.4, 0.5] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_b1")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putSignalA = init?.signal ?? undefined;
      opsA.push("put:start");
      putEnteredA?.();
      await new Promise<void>((resolve) => {
        releasePutA = resolve;
      });
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ id: string; payload: Record<string, unknown> }>;
      };
      for (const p of body.points ?? []) remotePoints.set(p.id, p.payload);
      opsA.push("put:end");
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { points?: string[] };
      for (const pid of body.points ?? []) remotePoints.delete(pid);
      opsA.push("delete");
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    assert.equal(await store.updateMemory(itemA.id, { content: "Edited A" }), true);
    await withTimeout(putStartedA, 1500, "Timed out waiting for outbound PUT (Part A)");

    const deletePromiseA = store.deleteMemory(itemA.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(
      putSignalA?.aborted,
      false,
      "deleteMemory must not abort an already-sent mutating PUT prematurely"
    );
    assert.deepEqual(opsA, ["put:start"]);

    releasePutA?.();
    assert.equal(
      await withTimeout(deletePromiseA, 1500, "deleteMemory should finish right after PUT"),
      true
    );
  } finally {
    releasePutA?.();
  }
  assert.deepEqual(opsA, ["put:start", "put:end", "delete"]);
  assert.equal(remotePoints.has(itemA.id), false);
  assert.equal(await store.getMemory(itemA.id), null);

  // Part B: if an outbound PUT times out and lands remotely AFTER deleteMemory finished,
  // late settlement triggers reconciliation that removes the resurrected point.
  _setQdrantTimeoutsForTest({ fetchMs: 60, syncMs: 80, deleteMs: 1000 });

  let putEnteredB: (() => void) | null = null;
  const putStartedB = new Promise<void>((resolve) => {
    putEnteredB = resolve;
  });
  let releaseLatePutB: (() => void) | null = null;
  let deleteCountB = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.2, 0.3, 0.4, 0.5] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_b1")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putEnteredB?.();
      // Ignore abort signal to simulate a write already accepted by Qdrant that lands late
      await new Promise<void>((resolve) => {
        releaseLatePutB = resolve;
      });
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ id: string; payload: Record<string, unknown> }>;
      };
      for (const p of body.points ?? []) remotePoints.set(p.id, p.payload);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCountB += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { points?: string[] };
      for (const pid of body.points ?? []) remotePoints.delete(pid);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    assert.equal(await store.updateMemory(itemB.id, { content: "Edited B" }), true);
    await withTimeout(putStartedB, 1500, "Timed out waiting for outbound PUT (Part B)");

    // Wait for bounded timeout to release the chain so deleteMemory completes
    assert.equal(
      await withTimeout(
        store.deleteMemory(itemB.id),
        1500,
        "deleteMemory should advance after bounded write timeout"
      ),
      true
    );
    assert.equal(deleteCountB, 1);
    assert.equal(await store.getMemory(itemB.id), null);

    // Now the timed-out PUT finally commits remotely, resurrecting itemB in remotePoints
    releaseLatePutB?.();

    // Reconciliation must detect the deleted SQLite row and delete the resurrected point
    await waitForCondition(
      () => deleteCountB >= 2 && !remotePoints.has(itemB.id),
      2000,
      "compensating Qdrant delete after late-landed PUT"
    );
  } finally {
    releaseLatePutB?.();
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(remotePoints.has(itemB.id), false);
});

test("timed-out in-flight re-embed keeps pendingReembed so a subsequent apiKeyId-only update still re-embeds", async () => {
  const keyB = await createApiKey("Team B", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-s1-23114",
    name: "test-openai-s1",
    isActive: true,
  });

  const item = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "s1.reembed",
    content: "Old text A",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_s1",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  // Bound job #1 so the first embedding attempt times out quickly while job #2 succeeds cleanly
  _setQdrantTimeoutsForTest({ fetchMs: 120, syncMs: 120, deleteMs: 1000 });

  let embedAttempts = 0;
  let firstEmbedEntered: (() => void) | null = null;
  const firstEmbedStarted = new Promise<void>((resolve) => {
    firstEmbedEntered = resolve;
  });
  let payloadCalls = 0;
  const upsertPayloads: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      embedAttempts += 1;
      if (embedAttempts === 1) {
        firstEmbedEntered?.();
        const sig = init?.signal ?? undefined;
        return await new Promise<Response>((_, reject) => {
          if (sig?.aborted) {
            reject(sig.reason ?? new Error("Aborted"));
            return;
          }
          sig?.addEventListener("abort", () => reject(sig.reason ?? new Error("Aborted")), {
            once: true,
          });
        });
      }
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.9, 0.1, 0.0, 0.0] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_s1")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadCalls += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ payload?: Record<string, unknown> }>;
      };
      if (body.points?.[0]?.payload) upsertPayloads.push(body.points[0].payload);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // 1) Content edit starts re-embed job #1 (which will time out at 120ms)
    assert.equal(await store.updateMemory(item.id, { content: "New text B" }), true);
    await withTimeout(firstEmbedStarted, 1500, "Timed out waiting for first embedding attempt");

    // 2) While job #1 is in flight, enqueue an apiKeyId-only update (reembed=false)
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyB.id }), true);

    // 3) Once job #1 times out, job #2 must inherit pendingReembed and perform a full upsert
    await waitForCondition(
      () => upsertPayloads.length >= 1,
      2000,
      "inherited full re-embed upsert"
    );
    await drainSetImmediate();
  } finally {
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(embedAttempts, 2);
  assert.equal(
    payloadCalls,
    0,
    "must not downgrade to payload-only while re-embed is still pending"
  );
  assert.equal(upsertPayloads.length, 1);
  assert.equal(upsertPayloads[0].apiKeyId, keyB.id);
  assert.equal(upsertPayloads[0].content, "New text B");
});

test("queued Qdrant updates coalesce superseded pending jobs while preserving reembed=true", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-coalesce-23114",
    name: "test-openai-coalesce",
    isActive: true,
  });

  const orphan = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "coalesce.test",
    content: "Original text",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_coalesce",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });

  let releaseFirstGet: (() => void) | null = null;
  let firstGetEntered: (() => void) | null = null;
  const firstGetStarted = new Promise<void>((resolve) => {
    firstGetEntered = resolve;
  });
  let pointGetCount = 0;
  let payloadPostCount = 0;
  let embedCalls = 0;
  const upsertPayloads: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${orphan.id}`)) {
      pointGetCount += 1;
      if (pointGetCount === 1) {
        firstGetEntered?.();
        await new Promise<void>((resolve) => {
          releaseFirstGet = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          result: {
            id: orphan.id,
            payload: { key: "coalesce.test", content: "Original text", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadPostCount += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (url.includes("/embeddings")) {
      embedCalls += 1;
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.5, 0.5, 0.5, 0.5] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_coalesce")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ payload?: Record<string, unknown> }>;
      };
      if (body.points?.[0]?.payload) upsertPayloads.push(body.points[0].payload);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // 1) Start first update (payload-only) and pause it on Qdrant GET
    assert.equal(await store.updateMemory(orphan.id, { apiKeyId: keyA.id }), true);
    await withTimeout(firstGetStarted, 1500, "Timed out waiting for first Qdrant GET");

    // 2) While job #1 is in flight, enqueue a content change (reembed=true),
    //    followed by an apiKeyId-only change (reembed=false).
    //    Job #3 must coalesce job #2 and inherit reembed=true so the text edit is still re-embedded.
    assert.equal(
      await store.updateMemory(orphan.id, { content: "Edited text while queued" }),
      true
    );
    assert.equal(await store.updateMemory(orphan.id, { apiKeyId: keyB.id }), true);

    releaseFirstGet?.();
    await waitForCondition(() => upsertPayloads.length >= 1, 2000, "coalesced re-embed upsert");
    await drainSetImmediate();
  } finally {
    releaseFirstGet?.();
  }

  // Without coalescing, job #3 would perform a second point GET + second payload POST after job #2
  assert.equal(pointGetCount, 1, "only job #1 should issue a point GET");
  assert.equal(payloadPostCount, 1, "only job #1 should issue a payload POST");
  assert.equal(embedCalls, 1, "coalesced queued updates should re-embed exactly once");
  assert.equal(upsertPayloads.length, 1);
  assert.equal(upsertPayloads[0].apiKeyId, keyB.id);
  assert.equal(upsertPayloads[0].content, "Edited text while queued");
});

test("sqlite-vec retrieval and preview re-verify SQLite api_key_id ownership on TOCTOU ownership change", async (t) => {
  const savedDisable = process.env.VECTOR_STORE_DISABLE_VEC;
  delete process.env.VECTOR_STORE_DISABLE_VEC;
  _resetVectorStoreSingleton();

  try {
    const vec = getVectorStore();
    if (!vec) {
      t.skip("sqlite-vec native extension unavailable on this host");
      return;
    }

    const keyA = await createApiKey("Team A", "machine-1");
    const keyB = await createApiKey("Team B", "machine-1");
    await createProviderConnection({
      provider: "openai",
      authType: "apikey",
      apiKey: "sk-test-toctou-23114",
      name: "test-openai-toctou",
      isActive: true,
    });

    const target = await store.createMemory({
      apiKeyId: keyA.id,
      sessionId: "",
      type: MemoryType.SEMANTIC,
      key: "toctou.secret",
      content: "Owned by A then reassigned to B mid-retrieval",
      metadata: {},
      expiresAt: null,
    });

    await updateSettings({
      qdrantEnabled: false,
      memoryVectorStore: "sqlite-vec",
      memoryEmbeddingSource: "remote",
      memoryEmbeddingProviderModel: "openai/text-embedding-3-small",
    });
    invalidateMemorySettingsCache();

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/embeddings")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ object: "embedding", index: 0, embedding: [1, 0, 0, 0] }],
            model: "text-embedding-3-small",
            usage: { prompt_tokens: 4, total_tokens: 4 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    }) as typeof fetch;

    const origSearchVector = vec.searchVector.bind(vec);
    const origSearchHybrid = vec.searchHybrid.bind(vec);
    const origEnsureReady = vec.ensureReady.bind(vec);

    const vectorCalls: Array<string | undefined> = [];
    const hybridCalls: Array<string | undefined> = [];

    // Simulate TOCTOU: vector search returns target.id while ownership flips to keyB before reload
    vec.ensureReady = async () => ({ ready: true, reason: "test-mock" });
    vec.searchVector = async (_vector, _topK, apiKeyId) => {
      vectorCalls.push(apiKeyId);
      assert.equal(await store.updateMemory(target.id, { apiKeyId: keyB.id }), true);
      return [{ memoryId: target.id, distance: 0.1, score: 0.91 }];
    };
    vec.searchHybrid = async (_vector, _query, _topK, apiKeyId) => {
      hybridCalls.push(apiKeyId);
      assert.equal(await store.updateMemory(target.id, { apiKeyId: keyB.id }), true);
      return [
        {
          memoryId: target.id,
          vecRank: 1,
          ftsRank: 1,
          rrfScore: 0.032,
          vecDistance: 0.1,
          ftsScore: -1.0,
        },
      ];
    };

    try {
      // 1) retrieveMemories (semantic) must NOT leak keyB's row to keyA
      assert.equal(await store.updateMemory(target.id, { apiKeyId: keyA.id }), true);
      const semHits = await retrieveMemories(keyA.id, {
        query: "reassigned mid-retrieval",
        retrievalStrategy: "semantic",
      });
      assert.deepEqual(
        semHits,
        [],
        "semantic vector reload must enforce SQLite apiKeyId ownership"
      );
      assert.deepEqual(vectorCalls, [keyA.id]);

      // 2) retrieveMemories (hybrid) must NOT leak keyB's row to keyA
      assert.equal(await store.updateMemory(target.id, { apiKeyId: keyA.id }), true);
      const hybHits = await retrieveMemories(keyA.id, {
        query: "reassigned mid-retrieval",
        retrievalStrategy: "hybrid",
      });
      assert.deepEqual(hybHits, [], "hybrid vector reload must enforce SQLite apiKeyId ownership");
      assert.deepEqual(hybridCalls, [keyA.id]);

      // 3) retrievePreview (semantic, scoped to keyA) must NOT leak keyB's row
      assert.equal(await store.updateMemory(target.id, { apiKeyId: keyA.id }), true);
      const prevSem = await retrievePreview(keyA.id, "reassigned mid-retrieval", {
        strategy: "semantic",
        maxTokens: 2000,
        limit: 10,
      });
      assert.deepEqual(
        prevSem.items,
        [],
        "semantic preview vector reload must enforce SQLite apiKeyId ownership"
      );
      assert.deepEqual(vectorCalls, [keyA.id, keyA.id]);

      // 4) retrievePreview (hybrid, scoped to keyA) must NOT leak keyB's row
      assert.equal(await store.updateMemory(target.id, { apiKeyId: keyA.id }), true);
      const prevHyb = await retrievePreview(keyA.id, "reassigned mid-retrieval", {
        strategy: "hybrid",
        maxTokens: 2000,
        limit: 10,
      });
      assert.deepEqual(
        prevHyb.items,
        [],
        "hybrid preview vector reload must enforce SQLite apiKeyId ownership"
      );
      assert.deepEqual(hybridCalls, [keyA.id, keyA.id]);

      // 5) retrievePreview (global apiKeyId=null) preserves unscoped behavior
      const prevGlobalSem = await retrievePreview(null, "reassigned mid-retrieval", {
        strategy: "semantic",
        maxTokens: 2000,
        limit: 10,
      });
      assert.deepEqual(
        prevGlobalSem.items.map((i) => i.memory.id),
        [target.id]
      );
      assert.deepEqual(vectorCalls, [keyA.id, keyA.id, undefined]);

      const prevGlobalHyb = await retrievePreview(null, "reassigned mid-retrieval", {
        strategy: "hybrid",
        maxTokens: 2000,
        limit: 10,
      });
      assert.deepEqual(
        prevGlobalHyb.items.map((i) => i.memory.id),
        [target.id]
      );
      assert.deepEqual(hybridCalls, [keyA.id, keyA.id, undefined]);
    } finally {
      vec.searchVector = origSearchVector;
      vec.searchHybrid = origSearchHybrid;
      vec.ensureReady = origEnsureReady;
    }
  } finally {
    if (savedDisable === undefined) delete process.env.VECTOR_STORE_DISABLE_VEC;
    else process.env.VECTOR_STORE_DISABLE_VEC = savedDisable;
    _resetVectorStoreSingleton();
  }
});

test("delayed reconciliation removes a point when client fetch rejects on abort but Qdrant still commits late", async () => {
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-b1-abort-23114",
    name: "test-openai-b1-abort",
    isActive: true,
  });

  const item = await store.createMemory({
    apiKeyId: "key-b1-abort",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b1.abort.commit",
    content: "Initial content",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_b1_abort",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  // Local wait = 50ms, transport abort = 100ms, delayed reconcile = 120ms after unknown outcome
  _setQdrantTimeoutsForTest({
    fetchMs: 50,
    syncMs: 50,
    deleteMs: 1000,
    reconcileDelayMs: 120,
  });

  const remotePoints = new Map<string, Record<string, unknown>>();
  let putEntered: (() => void) | null = null;
  const putStarted = new Promise<void>((resolve) => {
    putEntered = resolve;
  });
  let serverLateCommitTimer: ReturnType<typeof setTimeout> | undefined;
  let clientSawAbortReject = false;
  let serverCommittedLate = false;
  let deleteCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_b1_abort")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putEntered?.();
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ id: string; payload: Record<string, unknown> }>;
      };
      const sig = init?.signal ?? undefined;
      return await new Promise<Response>((_, reject) => {
        const onAbort = () => {
          clientSawAbortReject = true;
          // Client fetch rejects immediately on abort, yet Qdrant finishes committing 30ms later
          serverLateCommitTimer = setTimeout(() => {
            for (const p of body.points ?? []) remotePoints.set(p.id, p.payload);
            serverCommittedLate = true;
          }, 30);
          reject(sig?.reason ?? new Error("Aborted"));
        };
        if (sig?.aborted) {
          onAbort();
          return;
        }
        sig?.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { points?: string[] };
      for (const pid of body.points ?? []) remotePoints.delete(pid);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    assert.equal(await store.updateMemory(item.id, { content: "Edited content" }), true);
    await withTimeout(putStarted, 1500, "Timed out waiting for outbound PUT");

    // deleteMemory completes once bounded write timeout releases the chain
    assert.equal(
      await withTimeout(store.deleteMemory(item.id), 1500, "deleteMemory should advance"),
      true
    );
    assert.equal(await store.getMemory(item.id), null);

    // Wait for transport abort -> late server commit -> delayed reconciliation delete
    await waitForCondition(
      () =>
        clientSawAbortReject &&
        serverCommittedLate &&
        deleteCalls >= 2 &&
        !remotePoints.has(item.id),
      2500,
      "delayed reconciliation delete after abort-rejected PUT committed late on server"
    );
  } finally {
    if (serverLateCommitTimer !== undefined) clearTimeout(serverLateCommitTimer);
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(clientSawAbortReject, true);
  assert.equal(serverCommittedLate, true);
  assert.equal(remotePoints.has(item.id), false);
});

test("late full upsert overwriting newer vector reconciles with full re-embed of latest SQLite row", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-b2-vector-23114",
    name: "test-openai-b2-vector",
    isActive: true,
  });

  const item = await store.createMemory({
    apiKeyId: keyA.id,
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b2.vector",
    content: "Initial",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_b2_vec",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  _setQdrantTimeoutsForTest({
    fetchMs: 70,
    syncMs: 70,
    deleteMs: 1000,
    reconcileDelayMs: 100,
  });

  const remoteStore = new Map<string, { vector: number[]; payload: Record<string, unknown> }>();
  let putACaptured: (() => void) | null = null;
  const putAStarted = new Promise<void>((resolve) => {
    putACaptured = resolve;
  });
  let releaseLatePutA: (() => void) | null = null;
  let putCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
      const text = String(reqBody.input ?? "");
      // Distinct embeddings for Content A vs Content B
      const vec = text.includes("Content B") ? [0, 1, 0, 0] : [1, 0, 0, 0];
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: vec }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_b2_vec")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points: Array<{ id: string; vector: number[]; payload: Record<string, unknown> }>;
      };
      if (putCount === 1) {
        putACaptured?.();
        // Hold first PUT (Content A) until Content B has already written vector B
        await new Promise<void>((resolve) => {
          releaseLatePutA = resolve;
        });
      }
      for (const p of body.points) {
        remoteStore.set(p.id, { vector: p.vector, payload: p.payload });
      }
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // 1) Update to Content A starts full PUT #1 (vector [1,0,0,0]) and times out locally
    assert.equal(await store.updateMemory(item.id, { content: "Content A" }), true);
    await withTimeout(putAStarted, 1500, "Timed out waiting for PUT A");

    // 2) Update to Content B + keyB succeeds after PUT #1 releases the queue locally
    assert.equal(
      await store.updateMemory(item.id, { content: "Content B", apiKeyId: keyB.id }),
      true
    );
    await waitForCondition(
      () => remoteStore.get(item.id)?.payload.content === "Content B",
      2000,
      "PUT B landing in remote store"
    );
    assert.deepEqual(remoteStore.get(item.id)?.vector, [0, 1, 0, 0]);

    // 3) Now late PUT #1 finally lands, overwriting remote vector & payload with stale Content A
    releaseLatePutA?.();

    // 4) Late-write reconciliation must run with reembed=true (PUT #3) and restore vector B + Content B + keyB
    await waitForCondition(
      () =>
        putCount >= 3 &&
        remoteStore.get(item.id)?.payload.content === "Content B" &&
        remoteStore.get(item.id)?.vector[1] === 1,
      2500,
      "reconciling full upsert restoring vector B"
    );
  } finally {
    releaseLatePutA?.();
    _setQdrantTimeoutsForTest(null);
  }

  const finalPoint = remoteStore.get(item.id);
  assert.ok(finalPoint);
  assert.deepEqual(finalPoint.vector, [0, 1, 0, 0]);
  assert.equal(finalPoint.payload.content, "Content B");
  assert.equal(finalPoint.payload.apiKeyId, keyB.id);
});

test("after queue drains from a failed re-embed, a later apiKeyId-only update upgrades to full upsert when remote payload text drifted", async () => {
  const keyB = await createApiKey("Team B", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-s1-drift-23114",
    name: "test-openai-s1-drift",
    isActive: true,
  });

  const item = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "s1.drift",
    content: "Old text A",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_s1_drift",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  _setQdrantTimeoutsForTest({ fetchMs: 80, syncMs: 80, deleteMs: 1000 });

  let embedAttempts = 0;
  let firstEmbedAborted = false;
  let pointGetCount = 0;
  let payloadPosts = 0;
  const putPoints: Array<{ vector: number[]; payload: Record<string, unknown> }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      embedAttempts += 1;
      if (embedAttempts === 1) {
        // First re-embed times out and queue drains completely
        const sig = init?.signal ?? undefined;
        return await new Promise<Response>((_, reject) => {
          sig?.addEventListener(
            "abort",
            () => {
              firstEmbedAborted = true;
              reject(sig.reason ?? new Error("Aborted"));
            },
            { once: true }
          );
        });
      }
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0, 0, 1, 0] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith(`/points/${item.id}`)) {
      pointGetCount += 1;
      // Remote Qdrant still holds stale "Old text A" from before the failed re-embed
      return new Response(
        JSON.stringify({
          result: {
            id: item.id,
            payload: { apiKeyId: "", key: "s1.drift", content: "Old text A" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_s1_drift")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadPosts += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points: Array<{ vector: number[]; payload: Record<string, unknown> }>;
      };
      putPoints.push(...body.points);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // 1) Content edit fails via timeout and queue completely drains (state deleted from map)
    assert.equal(await store.updateMemory(item.id, { content: "New text B" }), true);
    await waitForCondition(() => embedAttempts >= 1, 1500, "first timed-out embed");
    // Wait past the 80ms timeout so the in-memory chain completely drains
    await new Promise((resolve) => setTimeout(resolve, 140));
    _setQdrantTimeoutsForTest(null);

    // 2) Later, an apiKeyId-only update runs on a brand new chain; GET /points/{id} detects
    //    remote content ("Old text A") !== SQLite ("New text B") and upgrades to full upsert
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyB.id }), true);
    await waitForCondition(() => putPoints.length >= 1, 2000, "drift-triggered full upsert");
  } finally {
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(firstEmbedAborted, true, "first timed-out re-embed must receive abort signal");
  assert.equal(
    pointGetCount,
    1,
    "second update must run on a fresh chain and inspect GET /points/{id} for drift"
  );
  assert.equal(embedAttempts, 2);
  assert.equal(
    payloadPosts,
    0,
    "must upgrade to full upsert instead of payload-only when text drifted"
  );
  assert.equal(putPoints.length, 1);
  assert.deepEqual(putPoints[0].vector, [0, 0, 1, 0]);
  assert.equal(putPoints[0].payload.content, "New text B");
  assert.equal(putPoints[0].payload.apiKeyId, keyB.id);
});

test("deleteMemory aborts a preparatory-stage reconcile GET immediately instead of waiting for timeout", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const item = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "s2.reconcile.cancel",
    content: "Reconcile cancel test",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_s2_cancel",
  });
  _setQdrantTimeoutsForTest({ fetchMs: 60, syncMs: 60, deleteMs: 1000, reconcileDelayMs: 40 });

  let payloadCalls = 0;
  let releaseLatePayload: (() => void) | null = null;
  let reconcileGetSignal: AbortSignal | undefined;
  let reconcileGetEntered: (() => void) | null = null;
  const reconcileGetStarted = new Promise<void>((resolve) => {
    reconcileGetEntered = resolve;
  });
  let getCalls = 0;
  let deleteCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${item.id}`)) {
      getCalls += 1;
      if (getCalls === 1) {
        return new Response(
          JSON.stringify({
            result: {
              id: item.id,
              payload: {
                key: "s2.reconcile.cancel",
                content: "Reconcile cancel test",
                apiKeyId: "",
              },
            },
          }),
          { status: 200 }
        );
      }
      // Second GET is from reconcileLateQdrantWrite -> hang in preparatory stage
      reconcileGetSignal = init?.signal ?? undefined;
      reconcileGetEntered?.();
      return await new Promise<Response>((_, reject) => {
        reconcileGetSignal?.addEventListener(
          "abort",
          () => reject(reconcileGetSignal?.reason ?? new Error("Aborted")),
          { once: true }
        );
      });
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadCalls += 1;
      await new Promise<void>((resolve) => {
        releaseLatePayload = resolve;
      });
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCalls += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // 1) Payload write times out locally at 60ms, then settles late to enqueue reconcile
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyA.id }), true);
    await waitForCondition(() => payloadCalls === 1, 1500, "initial payload POST");
    await new Promise((resolve) => setTimeout(resolve, 90));
    // Restore long timeouts so if reconcile GET is NOT aborted by deleteMemory it would stall 15s
    _setQdrantTimeoutsForTest(null);
    releaseLatePayload?.();

    await withTimeout(reconcileGetStarted, 1500, "Timed out waiting for reconcile GET");

    // 2) deleteMemory must abort the preparatory reconcile GET immediately
    assert.equal(
      await withTimeout(
        store.deleteMemory(item.id),
        1500,
        "deleteMemory should abort preparatory reconcile GET immediately"
      ),
      true
    );
  } finally {
    releaseLatePayload?.();
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(reconcileGetSignal?.aborted, true);
  assert.equal(deleteCalls, 1);
  assert.equal(await store.getMemory(item.id), null);
});

test("network reset before local timeout still schedules delayed reconciliation when server commits late", async () => {
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-b1-econnreset-23114",
    name: "test-openai-b1-econnreset",
    isActive: true,
  });

  const item = await store.createMemory({
    apiKeyId: "key-b1-reset",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b1.econnreset",
    content: "Initial content",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_b1_reset",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  // Long local timeout (5s) proves ECONNRESET occurred well before local timeout
  _setQdrantTimeoutsForTest({
    fetchMs: 5000,
    syncMs: 5000,
    deleteMs: 1000,
    reconcileDelayMs: 120,
  });

  const remotePoints = new Map<string, Record<string, unknown>>();
  let putDispatched = false;
  let serverLateCommitted = false;
  let serverLateTimer: ReturnType<typeof setTimeout> | undefined;
  let deleteCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_b1_reset")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putDispatched = true;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ id: string; payload: Record<string, unknown> }>;
      };
      // Server finishes committing 50ms later even though client socket reset immediately
      serverLateTimer = setTimeout(() => {
        for (const p of body.points ?? []) remotePoints.set(p.id, p.payload);
        serverLateCommitted = true;
      }, 50);
      throw new Error("ECONNRESET before local timeout");
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { points?: string[] };
      for (const pid of body.points ?? []) remotePoints.delete(pid);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    assert.equal(await store.updateMemory(item.id, { content: "Edited content" }), true);
    await waitForCondition(() => putDispatched, 1500, "ECONNRESET PUT dispatch");

    // Delete runs after ECONNRESET released the chain, before server finishes late commit
    assert.equal(await store.deleteMemory(item.id), true);
    assert.equal(deleteCalls, 1);
    assert.equal(await store.getMemory(item.id), null);

    // Server commits late at 50ms, then delayed reconciliation deletes the resurrected point at 120ms
    await waitForCondition(
      () => serverLateCommitted && deleteCalls >= 2 && !remotePoints.has(item.id),
      2500,
      "delayed reconciliation delete after pre-timeout ECONNRESET"
    );
  } finally {
    if (serverLateTimer !== undefined) clearTimeout(serverLateTimer);
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(remotePoints.has(item.id), false);
});

test("reconcile PUT that itself times out and lands after deletion triggers bounded follow-up delete", async () => {
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-b2-reconcile-23114",
    name: "test-openai-b2-reconcile",
    isActive: true,
  });

  const item = await store.createMemory({
    apiKeyId: "key-b2-rec",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b2.reconcile.put",
    content: "Initial",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_b2_rec",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  _setQdrantTimeoutsForTest({
    fetchMs: 60,
    syncMs: 60,
    deleteMs: 1000,
    reconcileDelayMs: 60,
  });

  const remotePoints = new Map<string, Record<string, unknown>>();
  let putCount = 0;
  let releaseOriginalPut: (() => void) | null = null;
  let releaseReconcilePut: (() => void) | null = null;
  let originalPutEntered: (() => void) | null = null;
  const originalPutStarted = new Promise<void>((resolve) => {
    originalPutEntered = resolve;
  });
  let reconcilePutEntered: (() => void) | null = null;
  const reconcilePutStarted = new Promise<void>((resolve) => {
    reconcilePutEntered = resolve;
  });
  let deleteCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.3, 0.3, 0.3, 0.3] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_b2_rec")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ id: string; payload: Record<string, unknown> }>;
      };
      if (putCount === 1) {
        originalPutEntered?.();
        await new Promise<void>((resolve) => {
          releaseOriginalPut = resolve;
        });
      } else if (putCount === 2) {
        reconcilePutEntered?.();
        await new Promise<void>((resolve) => {
          releaseReconcilePut = resolve;
        });
      }
      for (const p of body.points ?? []) remotePoints.set(p.id, p.payload);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { points?: string[] };
      for (const pid of body.points ?? []) remotePoints.delete(pid);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // 1) Original PUT #1 times out locally at 60ms, then settles late to enqueue reconcile PUT #2
    assert.equal(await store.updateMemory(item.id, { content: "Content A" }), true);
    await withTimeout(originalPutStarted, 1500, "Timed out waiting for original PUT #1");
    await new Promise((resolve) => setTimeout(resolve, 90));
    releaseOriginalPut?.();

    // 2) Reconcile PUT #2 starts and ALSO times out locally at 60ms
    await withTimeout(reconcilePutStarted, 1500, "Timed out waiting for reconcile PUT #2");

    // 3) User deletes the memory once reconcile PUT #2's local wait expires
    assert.equal(
      await withTimeout(store.deleteMemory(item.id), 1500, "deleteMemory should advance"),
      true
    );
    assert.equal(deleteCalls, 1);
    assert.equal(await store.getMemory(item.id), null);

    // 4) Reconcile PUT #2 finally lands remotely, resurrecting the deleted point
    releaseReconcilePut?.();

    // 5) Follow-up reconciliation must detect the deleted SQLite row and delete the point again
    await waitForCondition(
      () => deleteCalls >= 2 && !remotePoints.has(item.id),
      2500,
      "follow-up delete after late-landed reconcile PUT"
    );
  } finally {
    releaseOriginalPut?.();
    releaseReconcilePut?.();
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(putCount, 2);
  assert.equal(remotePoints.has(item.id), false);
});

test("settled late write B does not cancel pending unknown-outcome reconciliation timer for earlier write A", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");
  const item = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "b3.isolation",
    content: "Timer isolation content",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_b3_iso",
  });
  // Write A rejects with ECONNRESET -> registers unknown timer for 260ms.
  // Write B settles late at ~100ms -> runs its own immediate reconcile without cancelling A's timer.
  // Write A's server-side commit lands at 170ms (after B's reconcile, before A's 260ms timer).
  _setQdrantTimeoutsForTest({
    fetchMs: 60,
    syncMs: 60,
    deleteMs: 1000,
    reconcileDelayMs: 260,
  });

  let remoteApiKeyId = "";
  let payloadPostCount = 0;
  let releaseWriteB: (() => void) | null = null;
  let writeBEntered: (() => void) | null = null;
  const writeBStarted = new Promise<void>((resolve) => {
    writeBEntered = resolve;
  });
  let writeAServerTimer: ReturnType<typeof setTimeout> | undefined;
  let writeALateCommitted = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${item.id}`)) {
      return new Response(
        JSON.stringify({
          result: {
            id: item.id,
            payload: {
              key: "b3.isolation",
              content: "Timer isolation content",
              apiKeyId: remoteApiKeyId,
            },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadPostCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        payload?: { apiKeyId?: string };
      };
      const targetKey = String(body.payload?.apiKeyId ?? "");
      if (payloadPostCount === 1) {
        // Write A: immediate ECONNRESET -> schedules A's 260ms timer, while server commits A at 170ms
        writeAServerTimer = setTimeout(() => {
          remoteApiKeyId = targetKey;
          writeALateCommitted = true;
        }, 170);
        throw new Error("ECONNRESET on write A");
      }
      if (payloadPostCount === 2) {
        // Write B: times out locally at 60ms, then settles late when released
        writeBEntered?.();
        await new Promise<void>((resolve) => {
          releaseWriteB = resolve;
        });
        remoteApiKeyId = targetKey;
        return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
      }
      // Subsequent reconcile writes apply immediately
      remoteApiKeyId = targetKey;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // T1: Write A fails with ECONNRESET (unknown) -> registers writeA's 260ms timer
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyA.id }), true);
    await waitForCondition(() => payloadPostCount >= 1, 1500, "write A dispatch");

    // T2: Write B starts, times out locally at 60ms, then settles late -> runs immediate reconcile #3
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyB.id }), true);
    await withTimeout(writeBStarted, 1500, "Timed out waiting for write B");
    await new Promise((resolve) => setTimeout(resolve, 80));
    releaseWriteB?.();

    // T3: Write B's immediate reconcile completes (payloadPostCount === 3, remote === keyB)
    await waitForCondition(
      () => payloadPostCount >= 3 && remoteApiKeyId === keyB.id,
      1500,
      "write B immediate reconcile"
    );

    // T4 -> T5: Write A commits stale keyA at 170ms; Write A's uncancelled 260ms timer must fire
    // afterwards (payloadPostCount >= 4) and restore remoteApiKeyId back to keyB.
    await waitForCondition(
      () => writeALateCommitted && payloadPostCount >= 4 && remoteApiKeyId === keyB.id,
      2500,
      "write A preserved delayed reconcile restoring keyB"
    );
  } finally {
    if (writeAServerTimer !== undefined) clearTimeout(writeAServerTimer);
    releaseWriteB?.();
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(writeALateCommitted, true);
  assert.equal(remoteApiKeyId, keyB.id);
});

test("HTTP 504 gateway timeout (both pre-timeout and late) triggers delayed reconciliation delete", async () => {
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-504-23114",
    name: "test-openai-504",
    isActive: true,
  });

  // Case A: HTTP 504 arrives BEFORE local timeout, while backend Qdrant commits 50ms later
  const itemA = await store.createMemory({
    apiKeyId: "key-504-a",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b1.gateway.504.immediate",
    content: "Initial A",
    metadata: {},
    expiresAt: null,
  });
  const itemB = await store.createMemory({
    apiKeyId: "key-504-b",
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "b1.gateway.504.late",
    content: "Initial B",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_504",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  _setQdrantTimeoutsForTest({
    fetchMs: 5000,
    syncMs: 5000,
    deleteMs: 1000,
    reconcileDelayMs: 120,
  });

  const remotePoints = new Map<string, Record<string, unknown>>();
  let putDispatchedA = false;
  let lateCommittedA = false;
  let timerA: ReturnType<typeof setTimeout> | undefined;
  let deleteCallsA = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_504")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putDispatchedA = true;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ id: string; payload: Record<string, unknown> }>;
      };
      timerA = setTimeout(() => {
        for (const p of body.points ?? []) remotePoints.set(p.id, p.payload);
        lateCommittedA = true;
      }, 50);
      return new Response("Gateway Timeout", { status: 504 });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCallsA += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { points?: string[] };
      for (const pid of body.points ?? []) remotePoints.delete(pid);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    assert.equal(await store.updateMemory(itemA.id, { content: "Edited A" }), true);
    await waitForCondition(() => putDispatchedA, 1500, "504 PUT A dispatch");
    assert.equal(await store.deleteMemory(itemA.id), true);
    assert.equal(deleteCallsA, 1);

    await waitForCondition(
      () => lateCommittedA && deleteCallsA >= 2 && !remotePoints.has(itemA.id),
      2500,
      "delayed reconcile delete after pre-timeout HTTP 504"
    );
  } finally {
    if (timerA !== undefined) clearTimeout(timerA);
  }
  assert.equal(remotePoints.has(itemA.id), false);

  // Case B: HTTP 504 arrives AFTER local wait timeout, and backend commits 40ms after the 504
  _setQdrantTimeoutsForTest({
    fetchMs: 60,
    syncMs: 60,
    deleteMs: 1000,
    reconcileDelayMs: 120,
  });

  let putEnteredB: (() => void) | null = null;
  const putStartedB = new Promise<void>((resolve) => {
    putEnteredB = resolve;
  });
  let releaseLate504B: (() => void) | null = null;
  let lateCommittedB = false;
  let timerB: ReturnType<typeof setTimeout> | undefined;
  let deleteCallsB = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/embeddings")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_504")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putEnteredB?.();
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points?: Array<{ id: string; payload: Record<string, unknown> }>;
      };
      await new Promise<void>((resolve) => {
        releaseLate504B = resolve;
      });
      // Backend commits 40ms AFTER the late 504 response reaches the client; delayed reconcile
      // (120ms) must fire after that commit rather than prematurely via immediate settled reconcile
      timerB = setTimeout(() => {
        for (const p of body.points ?? []) remotePoints.set(p.id, p.payload);
        lateCommittedB = true;
      }, 40);
      return new Response("Gateway Timeout", { status: 504 });
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCallsB += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { points?: string[] };
      for (const pid of body.points ?? []) remotePoints.delete(pid);
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    assert.equal(await store.updateMemory(itemB.id, { content: "Edited B" }), true);
    await withTimeout(putStartedB, 1500, "Timed out waiting for PUT B");

    // Local wait timeout (60ms) releases queue so deleteMemory completes
    assert.equal(
      await withTimeout(store.deleteMemory(itemB.id), 1500, "deleteMemory B should advance"),
      true
    );
    assert.equal(deleteCallsB, 1);

    // Late 504 arrives after deleteMemory, scheduling delayed reconciliation (120ms), while backend
    // commits at +40ms
    releaseLate504B?.();
    await waitForCondition(
      () => lateCommittedB && deleteCallsB >= 2 && !remotePoints.has(itemB.id),
      2500,
      "delayed reconcile delete after late HTTP 504"
    );
  } finally {
    if (timerB !== undefined) clearTimeout(timerB);
    releaseLate504B?.();
    _setQdrantTimeoutsForTest(null);
  }
  assert.equal(remotePoints.has(itemB.id), false);
});

test("stalled response bodies abort underlying transport (400/504/200) without misclassifying deterministic 4xx", async () => {
  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_stalled_body",
  });

  const sampleInput = {
    id: "mem-stalled-body",
    apiKeyId: "key-1",
    sessionId: "",
    key: "body.stall",
    content: "Body stall test",
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: null,
  };

  // Case 1: HTTP 400 with stalled error body -> aborts transport & stream, ZERO late-write compensation
  let transportSignal400: AbortSignal | undefined;
  let streamCancelled400 = false;
  const events400: Array<{ mode: string; outcome: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith("/points/mem-stalled-body")) {
      return new Response(
        JSON.stringify({
          result: {
            id: "mem-stalled-body",
            payload: { key: "body.stall", content: "Body stall test", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      transportSignal400 = init?.signal ?? undefined;
      const neverEndingBody = new ReadableStream<Uint8Array>({
        cancel() {
          streamCancelled400 = true;
        },
      });
      return new Response(neverEndingBody, { status: 400 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  const res400 = await withTimeout(
    syncSemanticMemoryPoint(sampleInput, {
      reembed: false,
      timeoutMs: 60,
      onLateWriteSettled: (mode, outcome) => events400.push({ mode, outcome }),
    }),
    1500,
    "syncSemanticMemoryPoint hung on stalled 400 response body"
  );
  assert.equal(res400.ok, false);
  assert.equal(res400.error, "HTTP 400");
  assert.equal(transportSignal400?.aborted, true);
  await waitForCondition(() => streamCancelled400, 500, "stalled 400 stream cancellation");
  assert.deepEqual(events400, [], "deterministic 400 must never trigger unknown compensation");

  // Case 2: HTTP 504 with stalled error body -> aborts transport & stream, EXACTLY ONE unknown compensation
  let transportSignal504: AbortSignal | undefined;
  let streamCancelled504 = false;
  const events504: Array<{ mode: string; outcome: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith("/points/mem-stalled-body")) {
      return new Response(
        JSON.stringify({
          result: {
            id: "mem-stalled-body",
            payload: { key: "body.stall", content: "Body stall test", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      transportSignal504 = init?.signal ?? undefined;
      const neverEndingBody = new ReadableStream<Uint8Array>({
        cancel() {
          streamCancelled504 = true;
        },
      });
      return new Response(neverEndingBody, { status: 504 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  const res504 = await withTimeout(
    syncSemanticMemoryPoint(sampleInput, {
      reembed: false,
      timeoutMs: 60,
      onLateWriteSettled: (mode, outcome) => events504.push({ mode, outcome }),
    }),
    1500,
    "syncSemanticMemoryPoint hung on stalled 504 response body"
  );
  assert.equal(res504.ok, false);
  assert.equal(res504.error, "HTTP 504");
  assert.equal(transportSignal504?.aborted, true);
  await waitForCondition(() => streamCancelled504, 500, "stalled 504 stream cancellation");
  assert.deepEqual(events504, [{ mode: "payload", outcome: "unknown" }]);

  // Case 3: HTTP 200 whose body.cancel() never resolves -> aborts transport on timeout without compensation
  let transportSignal200: AbortSignal | undefined;
  const events200: Array<{ mode: string; outcome: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith("/points/mem-stalled-body")) {
      return new Response(
        JSON.stringify({
          result: {
            id: "mem-stalled-body",
            payload: { key: "body.stall", content: "Body stall test", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      transportSignal200 = init?.signal ?? undefined;
      const hungCancelBody = new ReadableStream<Uint8Array>({
        cancel() {
          return new Promise<void>(() => {});
        },
      });
      return new Response(hungCancelBody, { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  const res200 = await withTimeout(
    syncSemanticMemoryPoint(sampleInput, {
      reembed: false,
      timeoutMs: 60,
      onLateWriteSettled: (mode, outcome) => events200.push({ mode, outcome }),
    }),
    1500,
    "syncSemanticMemoryPoint hung on 200 body cancel"
  );
  assert.equal(res200.ok, true);
  assert.equal(
    transportSignal200?.aborted,
    true,
    "200 response whose body.cancel() stalls must abort underlying transport"
  );
  assert.deepEqual(events200, [], "confirmed 200 must not trigger unknown compensation");

  // Case 4: late deterministic HTTP 400 after local timeout aborts transport & does NOT reconcile
  let releaseLate400: (() => void) | null = null;
  let transportSignalLate400: AbortSignal | undefined;
  const eventsLate400: Array<{ mode: string; outcome: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith("/points/mem-stalled-body")) {
      return new Response(
        JSON.stringify({
          result: {
            id: "mem-stalled-body",
            payload: { key: "body.stall", content: "Body stall test", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      transportSignalLate400 = init?.signal ?? undefined;
      await new Promise<void>((resolve) => {
        releaseLate400 = resolve;
      });
      const hungCancelBody = new ReadableStream<Uint8Array>({
        cancel() {
          return new Promise<void>(() => {});
        },
      });
      return new Response(hungCancelBody, { status: 400 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    const resLate400 = await withTimeout(
      syncSemanticMemoryPoint(sampleInput, {
        reembed: false,
        timeoutMs: 60,
        onLateWriteSettled: (mode, outcome) => eventsLate400.push({ mode, outcome }),
      }),
      1500,
      "syncSemanticMemoryPoint should time out locally"
    );
    assert.equal(resLate400.ok, false);
    releaseLate400?.();
    await waitForCondition(
      () => transportSignalLate400?.aborted === true,
      1000,
      "late 400 transport abort cleanup"
    );
    await drainSetImmediate();
  } finally {
    releaseLate400?.();
  }
  assert.deepEqual(
    eventsLate400,
    [],
    "late deterministic 400 must not schedule any reconciliation"
  );

  // Case 5: oversized error response stops reading at 4096-byte budget and aborts transport
  let pulls = 0;
  let transportSignalOversize: AbortSignal | undefined;
  let oversizeCancelled = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith("/points/mem-stalled-body")) {
      return new Response(
        JSON.stringify({
          result: {
            id: "mem-stalled-body",
            payload: { key: "body.stall", content: "Body stall test", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      transportSignalOversize = init?.signal ?? undefined;
      const oversizedBody = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(2048).fill(0x61)); // 'a' x 2048
        },
        cancel() {
          oversizeCancelled = true;
        },
      });
      return new Response(oversizedBody, { status: 400 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  const resOversize = await withTimeout(
    syncSemanticMemoryPoint(sampleInput, { reembed: false, timeoutMs: 500 }),
    1500,
    "oversized error body should stop at 4KB budget"
  );
  assert.equal(resOversize.ok, false);
  assert.equal(resOversize.error?.length, 300);
  assert.ok(pulls <= 3, `expected stream reading to stop at 4KB budget, got ${pulls} pulls`);
  assert.equal(transportSignalOversize?.aborted, true);
  await waitForCondition(() => oversizeCancelled, 500, "oversized body stream cancellation");
});

test("late payload-only write during A->B->A edit never masks vector drift and reconcile restores vector A", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const keyB = await createApiKey("Team B", "machine-1");
  await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    apiKey: "sk-test-aba-drift-23114",
    name: "test-openai-aba-drift",
    isActive: true,
  });

  const item = await store.createMemory({
    apiKeyId: keyA.id,
    sessionId: "",
    type: MemoryType.SEMANTIC,
    key: "aba.drift",
    content: "Content A",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_aba",
    qdrantEmbeddingModel: "openai/text-embedding-3-small",
  });
  // Use a large reconcileDelayMs (5000ms) so unknown-outcome timers cannot fire prematurely;
  // recovery must be triggered strictly by late payload #1 settling after step 3.
  _setQdrantTimeoutsForTest({
    fetchMs: 70,
    syncMs: 70,
    deleteMs: 1000,
    reconcileDelayMs: 5000,
  });

  // Remote initially has Content A + Vector A ([1,0,0,0])
  const remotePoint = {
    vector: [1, 0, 0, 0],
    payload: {
      apiKeyId: keyA.id,
      sessionId: "",
      key: "aba.drift",
      content: "Content A",
      metadata: {},
      expiresAtUnix: null,
    } as Record<string, unknown>,
  };

  let releaseLatePayload1: (() => void) | null = null;
  let payload1Entered: (() => void) | null = null;
  const payload1Started = new Promise<void>((resolve) => {
    payload1Entered = resolve;
  });
  let payloadCount = 0;
  let failNextEmbed = false;
  let embedCallCount = 0;
  let putCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${item.id}`)) {
      return new Response(
        JSON.stringify({ result: { id: item.id, payload: { ...remotePoint.payload } } }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        payload?: Record<string, unknown>;
      };
      // Assert payload-only writes never include key/content
      assert.equal(body.payload?.key, undefined);
      assert.equal(body.payload?.content, undefined);
      if (payloadCount === 1) {
        payload1Entered?.();
        await new Promise<void>((resolve) => {
          releaseLatePayload1 = resolve;
        });
      }
      // Merge payload fields just like Qdrant's POST /points/payload does
      Object.assign(remotePoint.payload, body.payload ?? {});
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    if (url.includes("/embeddings")) {
      embedCallCount += 1;
      if (failNextEmbed) {
        failNextEmbed = false;
        const sig = init?.signal ?? undefined;
        return await new Promise<Response>((_, reject) => {
          sig?.addEventListener("abort", () => reject(sig.reason ?? new Error("Aborted")), {
            once: true,
          });
        });
      }
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
      const vec = String(reqBody.input ?? "").includes("Content B") ? [0, 1, 0, 0] : [1, 0, 0, 0];
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: vec }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "GET" && url.endsWith("/collections/test_mem_aba")) {
      return new Response(
        JSON.stringify({
          result: { config: { params: { vectors: { size: 4, distance: "Cosine" } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT" && url.includes("/points?wait=true")) {
      putCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        points: Array<{ vector: number[]; payload: Record<string, unknown> }>;
      };
      remotePoint.vector = body.points[0].vector;
      remotePoint.payload = { ...body.points[0].payload };
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    // 1) Ownership update (keyB) starts payload-only POST #1 and times out locally at 70ms
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyB.id }), true);
    await withTimeout(payload1Started, 1500, "Timed out waiting for payload #1");
    await new Promise((resolve) => setTimeout(resolve, 90));

    // 2) User updates content to B -> full upsert succeeds -> remote has (Content B, Vector B)
    assert.equal(await store.updateMemory(item.id, { content: "Content B" }), true);
    await waitForCondition(
      () => putCount === 1 && remotePoint.payload.content === "Content B",
      2000,
      "PUT Content B"
    );
    assert.deepEqual(remotePoint.vector, [0, 1, 0, 0]);

    // 3) User changes content back to A, but re-embed fails via timeout and queue drains
    failNextEmbed = true;
    assert.equal(await store.updateMemory(item.id, { content: "Content A" }), true);
    await waitForCondition(() => embedCallCount >= 2, 1500, "failed re-embed back to A");
    await new Promise((resolve) => setTimeout(resolve, 110));

    // 4) Before releasing late payload #1, assert remote is still stale (Content B, Vector B, putCount=1)
    assert.equal(putCount, 1);
    assert.equal(remotePoint.payload.content, "Content B");
    assert.deepEqual(remotePoint.vector, [0, 1, 0, 0]);

    // Release step 1's late payload-only POST #1. Because it omits `key`/`content`,
    // remote still shows `content: "Content B"` alongside Vector B (drift NOT masked!).
    _setQdrantTimeoutsForTest(null);
    releaseLatePayload1?.();

    // 5) Reconcile runs with mode="payload", sees remote content "Content B" !== SQLite "Content A",
    //    and automatically upgrades to full upsert (PUT #2) restoring Vector A + Content A + keyB!
    await waitForCondition(
      () =>
        putCount >= 2 &&
        remotePoint.payload.content === "Content A" &&
        remotePoint.vector[0] === 1 &&
        remotePoint.payload.apiKeyId === keyB.id,
      2500,
      "A->B->A reconcile upgrading to full upsert restoring vector A"
    );
  } finally {
    releaseLatePayload1?.();
    _setQdrantTimeoutsForTest(null);
  }

  assert.deepEqual(remotePoint.vector, [1, 0, 0, 0]);
  assert.equal(remotePoint.payload.content, "Content A");
  assert.equal(remotePoint.payload.apiKeyId, keyB.id);
});

test("reconciliation depth is strictly bounded under persistent ECONNRESET failures", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const item = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "s3.depth.cap",
    content: "Depth cap test",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_depth_cap",
  });
  _setQdrantTimeoutsForTest({
    fetchMs: 1000,
    syncMs: 1000,
    deleteMs: 1000,
    reconcileDelayMs: 30,
  });

  let payloadAttempts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${item.id}`)) {
      return new Response(
        JSON.stringify({
          result: {
            id: item.id,
            payload: { key: "s3.depth.cap", content: "Depth cap test", apiKeyId: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadAttempts += 1;
      throw new Error("persistent ECONNRESET");
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyA.id }), true);
    // 1 initial write + depth 0, 1, 2 reconciliations = 4 total attempts, then stop
    await waitForCondition(() => payloadAttempts >= 4, 2000, "4 bounded write attempts");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      payloadAttempts,
      4,
      "reconciliation must stop at MAX_QDRANT_RECONCILE_DEPTH=2 (4 total attempts)"
    );
  } finally {
    _setQdrantTimeoutsForTest(null);
  }
});

test("reconciliation does not delete a remote Qdrant point when SQLite lookup throws a read error", async () => {
  const keyA = await createApiKey("Team A", "machine-1");
  const item = await store.createMemory({
    apiKeyId: "",
    sessionId: "",
    type: MemoryType.FACTUAL,
    key: "s2.db.error",
    content: "DB error must not trigger remote delete",
    metadata: {},
    expiresAt: null,
  });
  await drainSetImmediate();

  await updateSettings({
    qdrantEnabled: true,
    qdrantHost: "http://127.0.0.1:6333",
    qdrantCollection: "test_mem_db_err",
  });
  _setQdrantTimeoutsForTest({
    fetchMs: 1000,
    syncMs: 1000,
    deleteMs: 1000,
    reconcileDelayMs: 60,
  });

  let payloadAttempts = 0;
  let deleteCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith(`/points/${item.id}`)) {
      return new Response(
        JSON.stringify({
          result: {
            id: item.id,
            payload: {
              key: "s2.db.error",
              content: "DB error must not trigger remote delete",
              apiKeyId: "",
            },
          },
        }),
        { status: 200 }
      );
    }
    if (method === "POST" && url.includes("/points/payload")) {
      payloadAttempts += 1;
      throw new Error("ECONNRESET");
    }
    if (method === "POST" && url.includes("/points/delete")) {
      deleteCalls += 1;
      return new Response(JSON.stringify({ result: { status: "completed" } }), { status: 200 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 500 });
  }) as typeof fetch;

  const db = core.getDbInstance();
  const origPrepare = db.prepare.bind(db);
  let injectedErrors = 0;

  try {
    assert.equal(await store.updateMemory(item.id, { apiKeyId: keyA.id }), true);
    await waitForCondition(() => payloadAttempts === 1, 1500, "initial ECONNRESET");

    // Simulate transient SQLite failure when delayed reconciliation checks the row
    (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      if (sql.includes("SELECT * FROM memories WHERE id = ?")) {
        injectedErrors += 1;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return origPrepare(sql);
    }) as typeof db.prepare;

    await waitForCondition(() => injectedErrors >= 1, 1500, "reconcile SQLite lookup error");
    await new Promise((resolve) => setTimeout(resolve, 60));
  } finally {
    (db as { prepare: typeof db.prepare }).prepare = origPrepare;
    _setQdrantTimeoutsForTest(null);
  }

  assert.equal(
    deleteCalls,
    0,
    "reconciliation must never delete a remote point on transient SQLite read error"
  );
});
