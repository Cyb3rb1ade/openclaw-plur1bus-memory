import { existsSync } from "node:fs";
import { identityId } from "./embedding-identity.js";

/**
 * Open an agent's memory table without creating anything.
 *
 * @param {string} dbPath Store folder of one agent
 * @param {object} [lancedb] Loaded LanceDB module
 * @returns {Promise<{db: object, table: object}>} Open handles
 */
export async function openExistingMemories(dbPath, lancedb) {
  // connect() creates a missing folder, so a mistyped agent would leave a store behind.
  if (!existsSync(dbPath)) throw new Error(`no memories table under ${dbPath}`);
  lancedb ??= await import("@lancedb/lancedb");
  const db = await lancedb.connect(dbPath);
  try {
    return { db, table: await db.openTable("memories") };
  } catch (error) {
    await db.close?.();
    throw error;
  }
}

/** Inspect a LanceDB vector column and release all handles on every exit. */
export async function readExistingTableDimension(dbPath, lancedb) {
  // Connecting would create the directory.
  if (!lancedb && !existsSync(dbPath)) return { status: "no-table" };
  try {
    lancedb ??= await import("@lancedb/lancedb");
  } catch (e) {
    return { status: "unknown", error: `LanceDB import failed: ${e.message}` };
  }
  try {
    const db = await lancedb.connect(dbPath);
    let table;
    try {
      let tables;
      try {
        tables = await db.tableNames();
      } catch (e) {
        return { status: "unknown", error: `tableNames() failed: ${e.message}` };
      }
      if (!tables.includes("memories")) {
        return { status: "no-table" };
      }
      table = await db.openTable("memories");
      const schema = await table.schema();
      const vectorField = schema.fields.find(f => f.name === "vector");
      if (!vectorField) {
        return { status: "unknown", error: "vector field not found in schema" };
      }
      const dim = vectorField?.type?.listSize;
      if (!dim || typeof dim !== "number") {
        return { status: "unknown", error: `vector field listSize invalid: ${dim}` };
      }
      let identity;
      if (tables.includes("_embedding_identity")) {
        const metadata = await db.openTable("_embedding_identity");
        try { const rows = await metadata.query().limit(2).toArray(); if (rows.length !== 1) throw new Error("invalid identity metadata"); identity = JSON.parse(rows[0].identity); }
        finally { await metadata.close?.(); }
      }
      return { status: "ok", dimension: dim, ...(identity ? { identity } : {}) };
    } finally {
      try { await table?.close?.(); }
      finally { await db.close?.(); }
    }
  } catch (e) {
    return { status: "unknown", error: e.message };
  }
}

export function checkDimensionCompatibility(guardResult, targetDim) {
  if (guardResult.status === "no-table") return "no-existing-table";
  if (guardResult.status === "unknown") return "unknown";
  if (guardResult.dimension === targetDim) return "ok";
  return "mismatch";
}

/** Compare complete vector spaces; absent metadata is explicitly legacy. */
export function checkIdentityCompatibility(guardResult, targetIdentity) {
  if (guardResult.status === "no-table") return "no-existing-table";
  if (guardResult.status !== "ok") return "unknown";
  if (guardResult.dimension !== targetIdentity.dimension) return "mismatch";
  if (!guardResult.identity) return "legacy";
  return identityId(guardResult.identity) === identityId(targetIdentity) ? "ok" : "mismatch";
}
