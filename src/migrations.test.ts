import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, migrationNames } from "./migrate";
import { PostgresStore } from "./store/postgres";
import { SQLiteStore } from "./store/sqlite";
import { applyMigration, FakeD1, postgresSchema } from "./testing/fakes";

const AT = "2026-10-16T00:00:00.000Z";

/** A database at 0001 holding a row in every table, artifacts with versions among them. */
function seededAt0001(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  applyMigration(db, "0001_init.sql");
  db.exec(`
    INSERT INTO principals (id, kind, email, name, created_at) VALUES
      ('usr_ana', 'user', 'ana@string.example', 'Ana', '${AT}'),
      ('usr_buyer', 'user', 'buyer@example.com', '', '${AT}'),
      ('svc_helpdesk', 'service', NULL, 'helpdesk', '${AT}');
    INSERT INTO api_keys (id, principal_id, name, key_hash, prefix, scope, can_act_as, created_by, created_at)
      VALUES ('key_helpdesk', 'svc_helpdesk', 'production', 'digest', 'sk_art_abcdef', 'write', 1, 'usr_ana', '${AT}');
    INSERT INTO sessions (token_hash, principal_id, created_at, expires_at) VALUES ('digest', 'usr_ana', '${AT}', '2026-11-15T00:00:00.000Z');
    INSERT INTO artifacts (id, title, description, visibility, owner_id, current_version, created_by, created_at, updated_by, updated_at, deleted_at) VALUES
      ('art_private', 'Draft', '', 'private', 'usr_ana', 2, 'usr_ana', '${AT}', 'usr_ana', '${AT}', NULL),
      ('art_org', 'Plan', 'For everyone', 'org', 'usr_ana', 1, 'usr_ana', '${AT}', 'usr_ana', '${AT}', NULL),
      ('art_public', 'Report', '', 'public', 'usr_buyer', 1, 'svc_helpdesk', '${AT}', 'svc_helpdesk', '${AT}', NULL),
      ('art_deleted', 'Gone', '', 'private', 'usr_ana', 1, 'usr_ana', '${AT}', 'usr_ana', '${AT}', '${AT}');
    INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, created_by, on_behalf_of, created_at) VALUES
      ('art_private', 1, 'Draft', 'artifacts/art_private/up_1', '[]', 0, 'usr_ana', NULL, '${AT}'),
      ('art_private', 2, 'Draft', 'artifacts/art_private/up_2', '[]', 0, 'usr_ana', NULL, '${AT}'),
      ('art_org', 1, 'Plan', 'artifacts/art_org/up_1', '[]', 0, 'usr_ana', NULL, '${AT}'),
      ('art_public', 1, 'Report', 'artifacts/art_public/up_1', '[]', 0, 'svc_helpdesk', 'usr_buyer', '${AT}'),
      ('art_deleted', 1, 'Gone', 'artifacts/art_deleted/up_1', '[]', 0, 'usr_ana', NULL, '${AT}');
    INSERT INTO events (at, actor_id, on_behalf_of, action, artifact_id, detail)
      VALUES ('${AT}', 'svc_helpdesk', 'usr_buyer', 'artifact.create', 'art_public', '{}');
  `);
  return db;
}

/** After 0002, with the organization the sign-in code records on a page published by its staff. */
function seededAt0002(): Database {
  const db = seededAt0001();
  applyMigration(db, "0002_organizations.sql");
  db.exec("UPDATE artifacts SET organization_id = '18' WHERE id IN ('art_deleted', 'art_org', 'art_private')");
  return db;
}

/** Every 0001 column of every table, so a rebuild that drops or alters a value shows up. */
function snapshot(db: Database) {
  return {
    principals: db.query("SELECT id, kind, email, name, created_at, disabled_at FROM principals ORDER BY id").all(),
    artifacts: db
      .query(
        "SELECT id, title, description, visibility, owner_id, current_version, created_by, created_at, updated_by, updated_at, deleted_at FROM artifacts ORDER BY id"
      )
      .all(),
    versions: db.query("SELECT * FROM versions ORDER BY artifact_id, version").all(),
    apiKeys: db.query("SELECT * FROM api_keys ORDER BY id").all(),
    sessions: db.query("SELECT * FROM sessions ORDER BY token_hash").all(),
    events: db.query("SELECT * FROM events ORDER BY id").all()
  };
}

describe("0002_organizations", () => {
  test("keeps every 0001 row, adds empty organizations, and still takes 0001-shaped writes", () => {
    const db = seededAt0001();
    const before = snapshot(db);
    applyMigration(db, "0002_organizations.sql");

    expect(snapshot(db)).toEqual(before);
    expect(db.query("SELECT COUNT(*) AS n FROM principals WHERE organization_id IS NOT NULL").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM artifacts WHERE organization_id IS NOT NULL").get()).toEqual({ n: 0 });
    expect(db.query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'artifacts_by_organization'").get()).toEqual({
      sql: "CREATE INDEX artifacts_by_organization ON artifacts (organization_id, visibility, updated_at DESC)"
    });

    // The statements the 0001 Worker runs, so it keeps working between the migration and the code that needs it.
    db.query(
      `INSERT INTO principals (id, kind, email, name, created_at) VALUES ('usr_ben', 'user', 'ben@string.example', 'Ben', ?)
       ON CONFLICT (email) DO UPDATE SET name = CASE WHEN excluded.name = '' THEN principals.name ELSE excluded.name END`
    ).run(AT);
    db.query(
      `INSERT INTO artifacts (id, title, description, visibility, owner_id, current_version, created_by, created_at, updated_by, updated_at)
       VALUES ('art_new', 'New', '', 'org', 'usr_ben', 1, 'usr_ben', ?, 'usr_ben', ?)`
    ).run(AT, AT);
    db.query(
      `INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, message, created_by, on_behalf_of, created_at)
       VALUES ('art_new', 1, 'New', 'artifacts/art_new/up_1', '[]', 0, '', 'usr_ben', NULL, ?)`
    ).run(AT);
    db.query("UPDATE artifacts SET title = 'Renamed', visibility = 'public', updated_by = 'usr_ben', updated_at = ? WHERE id = 'art_new'").run(AT);
    db.query("INSERT INTO events (at, actor_id, on_behalf_of, action, artifact_id, detail) VALUES (?, 'usr_ben', NULL, 'artifact.settings', 'art_new', '{}')").run(AT);
    expect(db.query("SELECT visibility, organization_id FROM artifacts WHERE id = 'art_new'").get()).toEqual({ visibility: "public", organization_id: null });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0005_trash", () => {
  test("adds the trash columns and the system account, keeps every row, and still takes 0004-shaped writes", () => {
    const db = seededAt0001();
    for (const file of ["0002_organizations.sql", "0003_string_organization.sql", "0004_provenance.sql"]) applyMigration(db, file);
    // Deleted by the trash code before the migration, whose event holds the purge date. art_deleted
    // was deleted before the trash existed.
    db.query("UPDATE artifacts SET deleted_at = ? WHERE id = 'art_org'").run(AT);
    db.query("INSERT INTO events (at, actor_id, action, artifact_id, detail) VALUES (?, 'usr_ana', 'artifact.delete', 'art_org', ?)").run(
      AT,
      '{"title":"Plan","purge_after":"2026-11-15T00:00:00.000Z","surface":"mcp"}'
    );
    const before = snapshot(db);
    applyMigration(db, "0005_trash.sql");

    const after = snapshot(db);
    expect({ ...after, principals: after.principals.filter((row) => (row as { id: string }).id !== "svc_system") }).toEqual(before);
    expect(db.query("SELECT id, kind, email, name, disabled_at FROM principals WHERE id = 'svc_system'").get()).toEqual({
      id: "svc_system",
      kind: "service",
      email: null,
      name: "system",
      disabled_at: null
    });
    expect(db.query("SELECT id, purge_after, purged_at FROM artifacts ORDER BY id").all()).toEqual([
      { id: "art_deleted", purge_after: AT, purged_at: AT },
      { id: "art_org", purge_after: "2026-11-15T00:00:00.000Z", purged_at: null },
      { id: "art_private", purge_after: null, purged_at: null },
      { id: "art_public", purge_after: null, purged_at: null }
    ]);

    // The statements the 0004 Worker runs, so it keeps working between the migration and the code that needs it.
    db.query(
      `INSERT INTO artifacts (id, title, description, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at)
       VALUES ('art_new', 'New', '', 'org', '18', 'usr_ana', 1, 'usr_ana', ?, 'usr_ana', ?)`
    ).run(AT, AT);
    db.query("UPDATE artifacts SET deleted_at = ?, updated_by = 'usr_ana', updated_at = ? WHERE id = 'art_new' AND deleted_at IS NULL").run(AT, AT);
    expect(db.query("SELECT deleted_at, purge_after, purged_at FROM artifacts WHERE id = 'art_new'").get()).toEqual({
      deleted_at: AT,
      purge_after: null,
      purged_at: null
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0006_restored_from", () => {
  test("leaves every version unrestored, and still takes the version rows publishing wrote before it", () => {
    const db = seededAt0001();
    for (const file of ["0002_organizations.sql", "0003_string_organization.sql", "0004_provenance.sql", "0005_trash.sql"]) applyMigration(db, file);
    const before = db.query("SELECT * FROM versions ORDER BY artifact_id, version").all() as Record<string, unknown>[];
    applyMigration(db, "0006_restored_from.sql");

    // db.query caches by SQL text, and a cached SELECT * keeps the columns it was first compiled with.
    expect(db.prepare("SELECT * FROM versions ORDER BY artifact_id, version").all()).toEqual(before.map((row) => ({ ...row, restored_from: null })));
    db.query(
      `INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, message, created_by, on_behalf_of, created_at, surface, provenance)
       VALUES ('art_org', 2, 'Plan', 'artifacts/art_org/up_2', '[]', 0, '', 'usr_ana', NULL, ?, 'mcp', NULL)`
    ).run(AT);
    expect(db.query("SELECT restored_from FROM versions WHERE artifact_id = 'art_org' AND version = 2").get()).toEqual({ restored_from: null });
  });
});

describe("0007_projects", () => {
  test("files every organization's artifacts in its General project, leaves the rest unfiled, and still takes 0006-shaped writes", () => {
    const { db } = new FakeD1("0007");
    db.exec(`
      INSERT INTO principals (id, kind, email, name, organization_id, created_at) VALUES
        ('usr_ana', 'user', 'ana@string.example', 'Ana', '18', '${AT}'),
        ('usr_cara', 'user', 'cara@example.com', 'Cara', '42', '${AT}'),
        ('usr_buyer', 'user', 'buyer@example.com', '', NULL, '${AT}');
      INSERT INTO artifacts (id, title, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at, deleted_at) VALUES
        ('art_staff', 'Plan', 'org', '18', 'usr_ana', 1, 'usr_ana', '2026-10-02T00:00:00.000Z', 'usr_ana', '${AT}', NULL),
        ('art_staff_first', 'Older', 'private', '18', 'usr_ana', 1, 'usr_ana', '2026-10-01T00:00:00.000Z', 'usr_ana', '${AT}', NULL),
        ('art_customer', 'Report', 'org', '42', 'usr_cara', 1, 'usr_cara', '${AT}', 'usr_cara', '${AT}', NULL),
        ('art_customer_gone', 'Gone', 'private', '42', 'usr_cara', 1, 'usr_cara', '${AT}', 'usr_cara', '${AT}', '${AT}'),
        ('art_unfiled', 'Crawl', 'public', NULL, 'usr_buyer', 1, 'usr_buyer', '${AT}', 'usr_buyer', '${AT}', NULL);
    `);
    const columns = "id, title, description, visibility, owner_id, current_version, created_by, created_at, updated_by, updated_at, deleted_at, organization_id";
    const before = db.query(`SELECT ${columns} FROM artifacts ORDER BY id`).all();
    applyMigration(db, "0007_projects.sql");

    expect(db.query(`SELECT ${columns} FROM artifacts ORDER BY id`).all()).toEqual(before);
    expect(db.query("SELECT id, project_id FROM artifacts ORDER BY id").all()).toEqual([
      { id: "art_customer", project_id: "prj_default_42" },
      { id: "art_customer_gone", project_id: "prj_default_42" },
      { id: "art_staff", project_id: "prj_default_18" },
      { id: "art_staff_first", project_id: "prj_default_18" },
      { id: "art_unfiled", project_id: null }
    ]);
    expect(db.query("SELECT * FROM projects ORDER BY id").all()).toEqual([
      { id: "prj_default_18", organization_id: "18", parent_id: null, name: "General", description: "", is_template: 0, created_by: null, created_at: "2026-10-01T00:00:00.000Z", updated_by: null, updated_at: "2026-10-01T00:00:00.000Z", deleted_at: null },
      { id: "prj_default_42", organization_id: "42", parent_id: null, name: "General", description: "", is_template: 0, created_by: null, created_at: AT, updated_by: null, updated_at: AT, deleted_at: null }
    ]);

    // The statements the 0006 Worker runs, so it keeps working between the migration and the code that needs it.
    db.query(
      `INSERT INTO artifacts (id, title, description, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at)
       VALUES ('art_new', 'New', '', 'org', '18', 'usr_ana', 1, 'usr_ana', ?, 'usr_ana', ?)`
    ).run(AT, AT);
    db.query("UPDATE artifacts SET title = 'Renamed', visibility = 'public', organization_id = '18', updated_by = 'usr_ana', updated_at = ? WHERE id = 'art_new'").run(AT);
    db.query("UPDATE artifacts SET deleted_at = ?, updated_by = 'usr_ana', updated_at = ? WHERE id = 'art_new' AND deleted_at IS NULL").run(AT, AT);
    expect(db.query("SELECT project_id FROM artifacts WHERE id = 'art_new'").get()).toEqual({ project_id: null });

    // A top-level name is taken once per organization, a deleted project frees it, and nesting is per parent.
    const project = (id: string, organization: string, parent: string | null, name: string, deleted: string | null = null) =>
      db.query("INSERT INTO projects (id, organization_id, parent_id, name, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, organization, parent, name, AT, AT, deleted);
    expect(() => project("prj_dup", "18", null, "General")).toThrow("UNIQUE constraint failed: index 'projects_by_name'");
    project("prj_other_org", "77", null, "General");
    project("prj_nested", "18", "prj_default_18", "General");
    project("prj_gone", "18", null, "Old", AT);
    project("prj_old", "18", null, "Old");
    expect(() => project("prj_orphan", "18", "prj_missing", "Orphan")).toThrow("FOREIGN KEY constraint failed");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0008_abuse", () => {
  test("keeps every row, adds only empty columns and tables, and still takes 0007-shaped writes", () => {
    const db = seededAt0001();
    for (const file of ["0002_organizations.sql", "0003_string_organization.sql", "0004_provenance.sql", "0005_trash.sql", "0006_restored_from.sql", "0007_projects.sql"]) {
      applyMigration(db, file);
    }
    const before = snapshot(db);
    applyMigration(db, "0008_abuse.sql");

    // The added column is asserted empty below; every other value must be untouched.
    const after = snapshot(db);
    const apiKeys: unknown[] = after.apiKeys.map((row) => {
      const { quota_publishes_per_day: _, ...rest } = row as Record<string, unknown>;
      return rest;
    });
    expect({ ...after, apiKeys }).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE taken_down_at IS NOT NULL OR takedown_reason IS NOT NULL").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT quota_publishes_per_day FROM api_keys").all()).toEqual([{ quota_publishes_per_day: null }]);
    for (const table of ["abuse_reports", "organization_settings", "rate_limits"]) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }

    db.prepare(
      `INSERT INTO artifacts (id, title, description, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at)
       VALUES ('art_new', 'New', '', 'public', '18', 'usr_ana', 1, 'usr_ana', ?, 'usr_ana', ?)`
    ).run(AT, AT);
    db.prepare(
      `INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, message, created_by, on_behalf_of, created_at, surface, provenance)
       VALUES ('art_new', 1, 'New', 'artifacts/art_new/up_1', '[]', 0, '', 'usr_ana', NULL, ?, 'mcp', NULL)`
    ).run(AT);
    db.prepare(
      `INSERT INTO api_keys (id, principal_id, name, key_hash, prefix, scope, can_act_as, created_by, created_at, expires_at)
       VALUES ('key_new', 'usr_ana', 'laptop', 'digest2', 'sk_art_ghijkl', 'write', 0, 'usr_ana', ?, NULL)`
    ).run(AT);
    db.prepare("INSERT INTO abuse_reports (id, artifact_id, reason, ip_hash, created_at) VALUES ('rep_1', 'art_new', 'spam', 'h', ?)").run(AT);
    expect(() => db.prepare("INSERT INTO abuse_reports (id, artifact_id, reason, ip_hash, created_at) VALUES ('rep_2', 'art_none', 'spam', 'h', ?)").run(AT)).toThrow();
    expect(() => db.prepare("UPDATE api_keys SET quota_publishes_per_day = -1 WHERE id = 'key_new'").run()).toThrow();
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0009_principals_grants", () => {
  /** A database migrated up to 0009 from 0001 rows, with a project, a disabled person and an organization on someone. */
  function seededBefore0009(): Database {
    const db = seededAt0002();
    for (const file of migrationNames("sqlite")) if (file >= "0003" && file < "0009") applyMigration(db, file);
    db.exec(`
      UPDATE principals SET organization_id = '42', disabled_at = '${AT}' WHERE id = 'usr_buyer';
      INSERT INTO projects (id, organization_id, name, created_by, created_at, updated_by, updated_at) VALUES ('prj_ana', '18', 'Ana''s', 'usr_ana', '${AT}', 'usr_ana', '${AT}');
      INSERT INTO organization_settings (organization_id, quota_bytes, updated_by, updated_at) VALUES ('18', 1000, 'usr_ana', '${AT}');
      INSERT INTO abuse_reports (id, artifact_id, reason, ip_hash, created_at, handled_at, handled_by, outcome)
        VALUES ('rep_1', 'art_public', 'spam', 'hash', '${AT}', '${AT}', 'usr_ana', 'dismissed');
    `);
    return db;
  }

  // WHY: bun:sqlite caches what a cached statement's SELECT * returns, so reads after the rebuild go through prepare().
  const rows = (db: Database, sql: string) => db.prepare(sql).all();
  const everything = (db: Database) => ({
    principals: rows(db, "SELECT id, kind, email, name, created_at, disabled_at, organization_id FROM principals ORDER BY id"),
    apiKeys: rows(db, "SELECT * FROM api_keys ORDER BY id"),
    sessions: rows(db, "SELECT * FROM sessions ORDER BY token_hash"),
    artifacts: rows(db, "SELECT * FROM artifacts ORDER BY id"),
    versions: rows(db, "SELECT * FROM versions ORDER BY artifact_id, version"),
    events: rows(db, "SELECT * FROM events ORDER BY id"),
    projects: rows(db, "SELECT * FROM projects ORDER BY id"),
    organizationSettings: rows(db, "SELECT * FROM organization_settings ORDER BY organization_id"),
    abuseReports: rows(db, "SELECT * FROM abuse_reports ORDER BY id")
  });

  test("rebuilds principals for agents with every row, index and foreign key kept, and still takes 0008-shaped writes", () => {
    const db = seededBefore0009();
    const before = everything(db);
    const indexes = rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'principals' ORDER BY name");
    applyMigration(db, "0009_principals_grants.sql");

    expect(everything(db)).toEqual(before);
    expect(rows(db, "SELECT DISTINCT sponsor_id, agent_type FROM principals")).toEqual([{ sponsor_id: null, agent_type: null }]);
    const indexNames = (list: unknown[]) => (list as { name: string }[]).map((index) => index.name).sort();
    expect(indexNames(rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'principals'"))).toEqual(indexNames([...indexes, { name: "principals_by_sponsor" }]));
    expect(rows(db, "SELECT name FROM sqlite_master WHERE name = 'principals_before_0009'")).toEqual([]);
    expect(rows(db, "PRAGMA foreign_key_check")).toEqual([]);

    // Every foreign key that names principals still holds.
    expect(() => db.prepare("DELETE FROM principals WHERE id = 'usr_ana'").run()).toThrow("FOREIGN KEY constraint failed");
    expect(() => db.prepare(`INSERT INTO sessions (token_hash, principal_id, created_at, expires_at) VALUES ('x', 'usr_nobody', '${AT}', '${AT}')`).run()).toThrow(
      "FOREIGN KEY constraint failed"
    );
    expect(() => db.prepare(`INSERT INTO principals (id, kind, email, name, created_at) VALUES ('usr_twin', 'user', 'ana@string.example', '', '${AT}')`).run()).toThrow(
      "UNIQUE constraint failed: principals.email"
    );
    expect(() => db.prepare(`INSERT INTO principals (id, kind, name, created_at) VALUES ('bot', 'robot', 'Bot', '${AT}')`).run()).toThrow("CHECK constraint failed");

    // The statements the 0008 Worker runs, so it keeps working between the migration and the code that needs it.
    db.prepare(
      `INSERT INTO principals (id, kind, email, name, organization_id, created_at) VALUES ('usr_ben', 'user', 'ben@string.example', 'Ben', '18', ?)
       ON CONFLICT (email) DO UPDATE SET name = CASE WHEN excluded.name = '' THEN principals.name ELSE excluded.name END, organization_id = excluded.organization_id`
    ).run(AT);
    db.prepare(`INSERT INTO principals (id, kind, email, name, created_at) VALUES ('svc_gate', 'service', NULL, 'gate-inbox', ?)`).run(AT);
    db.prepare("UPDATE principals SET disabled_at = ? WHERE id = 'usr_ben'").run(AT);
    expect(rows(db, "SELECT id, kind, organization_id FROM principals WHERE id IN ('usr_ben', 'svc_gate') ORDER BY id")).toEqual([
      { id: "svc_gate", kind: "service", organization_id: null },
      { id: "usr_ben", kind: "user", organization_id: "18" }
    ]);
  });

  test("moves to General every page filed under a project someone else made, and records each move", () => {
    const db = seededBefore0009();
    db.exec(`
      INSERT INTO principals (id, kind, email, name, organization_id, created_at) VALUES ('usr_ben', 'user', 'ben@string.example', 'Ben', '18', '${AT}');
      INSERT INTO projects (id, organization_id, parent_id, name, created_by, created_at, updated_by, updated_at) VALUES
        ('prj_ben', '18', 'prj_ana', 'Ben''s', 'usr_ben', '${AT}', 'usr_ben', '${AT}'),
        ('prj_team', '18', 'prj_default_18', 'Team', 'usr_ana', '${AT}', 'usr_ana', '${AT}');
      INSERT INTO artifacts (id, title, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at, project_id) VALUES
        ('art_ana_own', 'Ana in hers', 'private', '18', 'usr_ana', 1, 'usr_ana', '${AT}', 'usr_ana', '${AT}', 'prj_ana'),
        ('art_ben_in_ana', 'Ben in Ana''s', 'org', '18', 'usr_ben', 1, 'usr_ben', '${AT}', 'usr_ben', '${AT}', 'prj_ana'),
        ('art_ben_own', 'Ben in his, inside Ana''s', 'private', '18', 'usr_ben', 1, 'usr_ben', '${AT}', 'usr_ben', '${AT}', 'prj_ben'),
        ('art_ana_in_ben', 'Ana in Ben''s', 'private', '18', 'usr_ana', 1, 'usr_ana', '${AT}', 'usr_ana', '${AT}', 'prj_ben'),
        ('art_ben_in_team', 'Ben in Ana''s team', 'private', '18', 'usr_ben', 1, 'usr_ben', '${AT}', 'usr_ben', '${AT}', 'prj_team'),
        ('art_ana_in_team', 'Ana in her team', 'private', '18', 'usr_ana', 1, 'usr_ana', '${AT}', 'usr_ana', '${AT}', 'prj_team'),
        ('art_ben_general', 'Ben in General', 'private', '18', 'usr_ben', 1, 'usr_ben', '${AT}', 'usr_ben', '${AT}', 'prj_default_18');
    `);
    applyMigration(db, "0009_principals_grants.sql");

    expect(rows(db, "SELECT id, project_id FROM artifacts WHERE id LIKE 'art\\_ana\\_%' ESCAPE '\\' OR id LIKE 'art\\_ben\\_%' ESCAPE '\\' ORDER BY id")).toEqual([
      { id: "art_ana_in_ben", project_id: "prj_default_18" },
      { id: "art_ana_in_team", project_id: "prj_team" },
      { id: "art_ana_own", project_id: "prj_ana" },
      { id: "art_ben_general", project_id: "prj_default_18" },
      { id: "art_ben_in_ana", project_id: "prj_default_18" },
      { id: "art_ben_in_team", project_id: "prj_default_18" },
      { id: "art_ben_own", project_id: "prj_default_18" }
    ]);
    const moves = rows(db, "SELECT actor_id, artifact_id, detail FROM events WHERE action = 'artifact.move' ORDER BY artifact_id") as { actor_id: string; artifact_id: string; detail: string }[];
    expect(moves.map((move) => [move.actor_id, move.artifact_id, JSON.parse(move.detail).from])).toEqual([
      ["svc_system", "art_ana_in_ben", "prj_ben"],
      ["svc_system", "art_ben_in_ana", "prj_ana"],
      ["svc_system", "art_ben_in_team", "prj_team"],
      ["svc_system", "art_ben_own", "prj_ben"]
    ]);
    expect(JSON.parse(moves[0].detail)).toEqual({ from: "prj_ben", to: "prj_default_18", reason: "filed under a project someone else made, before roles" });
    expect(rows(db, "SELECT name FROM sqlite_master WHERE name = 'refiled_by_0009'")).toEqual([]);
    expect(rows(db, "PRAGMA foreign_key_check")).toEqual([]);
  });

  test("takes agents with a sponsor, and one live grant per principal and resource with a known role", () => {
    const db = seededBefore0009();
    applyMigration(db, "0009_principals_grants.sql");
    db.prepare(`INSERT INTO principals (id, kind, name, organization_id, created_at, sponsor_id, agent_type) VALUES ('agt_claude', 'agent', 'Claude', '18', ?, 'usr_ana', 'claude')`).run(AT);
    expect(() =>
      db.prepare(`INSERT INTO principals (id, kind, name, created_at, sponsor_id, agent_type) VALUES ('agt_orphan', 'agent', 'Orphan', ?, 'usr_nobody', 'codex')`).run(AT)
    ).toThrow("FOREIGN KEY constraint failed");

    const grant = (id: string, role: string, revoked: string | null = null, type = "project") =>
      db
        .prepare(`INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at, revoked_at) VALUES (?, 'agt_claude', ?, 'prj_ana', ?, 'usr_ana', ?, ?)`)
        .run(id, type, role, AT, revoked);
    grant("grt_1", "viewer");
    expect(() => grant("grt_2", "editor")).toThrow("UNIQUE constraint failed: grants.principal_id, grants.resource_type, grants.resource_id");
    db.prepare("UPDATE grants SET revoked_at = ? WHERE id = 'grt_1'").run(AT);
    grant("grt_2", "editor");
    grant("grt_3", "editor", AT);
    expect(() => grant("grt_4", "owner", AT)).toThrow("CHECK constraint failed");
    expect(() => grant("grt_5", "viewer", AT, "folder")).toThrow("CHECK constraint failed");
    expect(rows(db, "SELECT id, role, revoked_at IS NULL AS live FROM grants ORDER BY id")).toEqual([
      { id: "grt_1", role: "viewer", live: 0 },
      { id: "grt_2", role: "editor", live: 1 },
      { id: "grt_3", role: "editor", live: 0 }
    ]);
    expect(rows(db, "PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0010_key_restrictions", () => {
  test("leaves every key unrestricted, takes only JSON, and still takes 0009-shaped writes", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0010") applyMigration(db, file);
    const keys = () => db.prepare("SELECT * FROM api_keys ORDER BY id").all() as Record<string, unknown>[];
    const before = keys();
    applyMigration(db, "0010_key_restrictions.sql");

    expect(keys()).toEqual(before.map((key) => ({ ...key, restrictions: null })));
    // The statement the 0009 Worker runs to make a key, so it keeps working between the migration and the code that needs it.
    db.prepare(
      `INSERT INTO api_keys (id, principal_id, name, key_hash, prefix, scope, can_act_as, created_by, created_at, expires_at)
       VALUES ('key_new', 'usr_ana', 'laptop', 'digest2', 'sk_art_ghijkl', 'read', 0, 'usr_ana', ?, NULL)`
    ).run(AT);
    expect(db.prepare("SELECT scope, restrictions FROM api_keys WHERE id = 'key_new'").get()).toEqual({ scope: "read", restrictions: null });
    const restrictions = JSON.stringify({ tools: ["read_artifact"], read_only: true, max_visibility: "org", projects: null });
    db.prepare("UPDATE api_keys SET restrictions = ? WHERE id = 'key_new'").run(restrictions);
    expect(() => db.prepare("UPDATE api_keys SET restrictions = 'not json' WHERE id = 'key_new'").run()).toThrow("CHECK constraint failed");
    expect(db.prepare("SELECT restrictions FROM api_keys WHERE id = 'key_new'").get()).toEqual({ restrictions });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0011_organizations_audit", () => {
  /** A database before 0011 from 0001 rows, with people in and out of organizations, an agent, grants and the events they left. */
  function seededBefore0011(): Database {
    const db = seededAt0002();
    for (const file of migrationNames("sqlite")) if (file >= "0003" && file < "0011") applyMigration(db, file);
    db.exec(`
      UPDATE principals SET organization_id = '18' WHERE id = 'usr_ana';
      UPDATE principals SET organization_id = '42' WHERE id = 'usr_buyer';
      INSERT INTO principals (id, kind, email, name, organization_id, created_at, sponsor_id, agent_type) VALUES
        ('usr_cy', 'user', 'cy@string.example', 'Cy', NULL, '${AT}', NULL, NULL),
        ('usr_dee', 'user', 'dee@example.org', 'Dee', NULL, '${AT}', NULL, NULL),
        ('agt_claude', 'agent', NULL, 'Claude', '18', '${AT}', 'usr_ana', 'claude');
      INSERT INTO projects (id, organization_id, name, created_by, created_at, updated_by, updated_at) VALUES ('prj_ana', '18', 'Ana''s', 'usr_ana', '${AT}', 'usr_ana', '${AT}');
      INSERT INTO organization_settings (organization_id, quota_bytes, updated_by, updated_at) VALUES ('77', 1000, 'usr_ana', '${AT}');
      INSERT INTO grants (id, principal_id, resource_type, resource_id, role, granted_by, created_at) VALUES ('grt_org', 'usr_dee', 'org', '91', 'viewer', 'usr_ana', '${AT}');
      INSERT INTO events (at, actor_id, on_behalf_of, action, artifact_id, detail) VALUES
        ('${AT}', 'usr_ana', NULL, 'project.create', NULL, '{"project_id":"prj_ana","name":"Ana''s","parent_id":null,"organization_id":"18","surface":"browser"}'),
        ('${AT}', 'usr_ana', NULL, 'grant.create', NULL, '{"grant_id":"grt_p","resource_type":"project","resource_id":"prj_ana","principal_id":"agt_claude","role":"viewer","surface":"mcp","key_id":"key_helpdesk"}'),
        ('${AT}', 'usr_ana', NULL, 'agent.create', NULL, '{"agent_id":"agt_claude","name":"Claude","agent_type":"claude","surface":"browser"}'),
        ('${AT}', 'usr_buyer', NULL, 'artifact.delete.denied', 'art_private', '{"result":"denied","deny_reason":"Deleting this artifact needs the admin role, and you have no role on it","status":404,"needs":"admin","role":null,"surface":"rest"}');
    `);
    return db;
  }

  const rows = (db: Database, sql: string) => db.prepare(sql).all();

  test("names every organization the database knows, makes each person a member of the one they act in, and keeps every row", () => {
    const db = seededBefore0011();
    const before = snapshot(db);
    applyMigration(db, "0011_organizations_audit.sql");

    const after = snapshot(db);
    const base = (events: unknown[]) => (events as Record<string, unknown>[]).map(({ id, at, actor_id, on_behalf_of, action, artifact_id, detail }) => ({ id, at, actor_id, on_behalf_of, action, artifact_id, detail }));
    expect({ ...after, events: base(after.events) }).toEqual({ ...before, events: base(before.events) });
    expect(rows(db, "SELECT id, name, settings FROM organizations ORDER BY id")).toEqual([
      { id: "18", name: "18", settings: "{}" },
      { id: "42", name: "42", settings: "{}" },
      { id: "77", name: "77", settings: "{}" },
      { id: "91", name: "91", settings: "{}" }
    ]);
    // Everyone with an organization is its member until a sign-in makes them an admin; agents, services and
    // people with no organization are no members.
    expect(rows(db, "SELECT organization_id, principal_id, role, invited_by, removed_at FROM organization_members ORDER BY principal_id")).toEqual([
      { organization_id: "18", principal_id: "usr_ana", role: "member", invited_by: null, removed_at: null },
      { organization_id: "42", principal_id: "usr_buyer", role: "member", invited_by: null, removed_at: null }
    ]);
    expect(rows(db, "SELECT action, organization_id, project_id, result, deny_reason IS NOT NULL AS reason, key_id, actor_kind, target_principal_id FROM events ORDER BY id")).toEqual([
      { action: "artifact.create", organization_id: null, project_id: null, result: "ok", reason: 0, key_id: null, actor_kind: "service", target_principal_id: null },
      { action: "project.create", organization_id: "18", project_id: "prj_ana", result: "ok", reason: 0, key_id: null, actor_kind: "user", target_principal_id: null },
      { action: "grant.create", organization_id: "18", project_id: "prj_ana", result: "ok", reason: 0, key_id: "key_helpdesk", actor_kind: "user", target_principal_id: "agt_claude" },
      { action: "agent.create", organization_id: "18", project_id: null, result: "ok", reason: 0, key_id: null, actor_kind: "user", target_principal_id: "agt_claude" },
      { action: "artifact.delete.denied", organization_id: "18", project_id: "prj_default_18", result: "denied", reason: 1, key_id: null, actor_kind: "user", target_principal_id: null }
    ]);
    expect(rows(db, "PRAGMA foreign_key_check")).toEqual([]);
  });

  test("files a moved page's history under the organization it was in at the time", () => {
    const db = seededBefore0011();
    db.exec(`
      INSERT INTO artifacts (id, title, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at, project_id) VALUES
        ('art_moved', 'Moved', 'org', '42', 'usr_buyer', 1, 'usr_buyer', '${AT}', 'usr_buyer', '${AT}', NULL);
      INSERT INTO events (at, actor_id, action, artifact_id, detail) VALUES
        ('${AT}', 'usr_buyer', 'artifact.create', 'art_moved', '{"version":1,"organization_id":"42"}'),
        ('${AT}', 'usr_buyer', 'grant.create', 'art_moved', '{"resource_type":"artifact","resource_id":"art_moved","principal_id":"usr_dee","role":"viewer"}'),
        ('${AT}', 'usr_buyer', 'artifact.settings', 'art_moved', '{"visibility":"public","organization_id":"77"}'),
        ('${AT}', 'usr_buyer', 'artifact.read.denied', 'art_moved', '{"result":"denied","deny_reason":"No such artifact, or you cannot see it"}');
      UPDATE artifacts SET organization_id = '77' WHERE id = 'art_moved';
    `);
    applyMigration(db, "0011_organizations_audit.sql");
    expect(rows(db, "SELECT action, organization_id FROM events WHERE artifact_id = 'art_moved' ORDER BY id")).toEqual([
      { action: "artifact.create", organization_id: "42" },
      { action: "grant.create", organization_id: "42" },
      { action: "artifact.settings", organization_id: "77" },
      { action: "artifact.read.denied", organization_id: "77" }
    ]);
  });

  test("still takes the event rows code from before it writes, and refuses a role or settings it does not know", () => {
    const db = seededBefore0011();
    applyMigration(db, "0011_organizations_audit.sql");
    db.prepare("INSERT INTO events (at, actor_id, on_behalf_of, action, artifact_id, detail) VALUES (?, 'usr_ana', NULL, 'artifact.settings', 'art_org', '{}')").run(AT);
    expect(rows(db, "SELECT result, organization_id, request_id FROM events ORDER BY id DESC LIMIT 1")).toEqual([{ result: "ok", organization_id: null, request_id: null }]);
    expect(() => db.prepare("INSERT INTO organizations (id, name, settings, created_at) VALUES ('99', 'Bad', 'not json', ?)").run(AT)).toThrow("CHECK constraint failed");
    expect(() => db.prepare("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('42', 'usr_dee', 'owner', ?)").run(AT)).toThrow(
      "CHECK constraint failed"
    );
    expect(() => db.prepare("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('nowhere', 'usr_dee', 'member', ?)").run(AT)).toThrow(
      "FOREIGN KEY constraint failed"
    );
    expect(() => db.prepare("INSERT INTO organization_members (organization_id, principal_id, role, created_at) VALUES ('42', 'usr_buyer', 'admin', ?)").run(AT)).toThrow(
      "UNIQUE constraint failed"
    );
  });
});

describe("0012_favorites", () => {
  test("adds an empty favorites table, keeps every row, and takes one star per principal and resource", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0012") applyMigration(db, file);
    const before = snapshot(db);
    applyMigration(db, "0012_favorites.sql");

    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM favorites").get()).toEqual({ n: 0 });
    const star = (principal: string, type: string, id: string) =>
      db.prepare("INSERT INTO favorites (principal_id, resource_type, resource_id, created_at) VALUES (?, ?, ?, ?)").run(principal, type, id, AT);
    star("usr_ana", "artifact", "art_org");
    star("usr_ana", "project", "prj_ana");
    star("usr_buyer", "artifact", "art_org");
    expect(() => star("usr_ana", "artifact", "art_org")).toThrow("UNIQUE constraint failed: favorites.principal_id, favorites.resource_type, favorites.resource_id");
    expect(() => star("usr_ana", "org", "18")).toThrow("CHECK constraint failed");
    expect(() => star("usr_nobody", "artifact", "art_org")).toThrow("FOREIGN KEY constraint failed");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0013_share_links", () => {
  test("keeps every row, opens every artifact by its id as before, and still takes the writes of the code before it", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0013") applyMigration(db, file);
    // WHY: prepare, not query, whose cached SELECT * keeps the columns from before the migration.
    const rows = (sql: string) => db.prepare(sql).all();
    const before = rows("SELECT * FROM artifacts ORDER BY id") as Record<string, unknown>[];
    applyMigration(db, "0013_share_links.sql");

    expect(rows("SELECT * FROM artifacts ORDER BY id")).toEqual(before.map((row) => ({ ...row, public_mode: "id" })));
    expect(rows("SELECT COUNT(*) AS n FROM share_links")).toEqual([{ n: 0 }]);
    db.prepare(
      `INSERT INTO artifacts (id, title, description, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at)
       VALUES ('art_new', 'New', '', 'public', '18', 'usr_ana', 1, 'usr_ana', ?, 'usr_ana', ?)`
    ).run(AT, AT);
    expect(db.prepare("SELECT public_mode FROM artifacts WHERE id = 'art_new'").get()).toEqual({ public_mode: "id" });
    expect(() => db.prepare("UPDATE artifacts SET public_mode = 'token' WHERE id = 'art_new'").run()).toThrow("CHECK constraint failed");

    const link = (id: string, artifact: string, revokedAt: string | null = null) =>
      db
        .prepare("INSERT INTO share_links (id, artifact_id, token_hash, created_by, created_at, revoked_at) VALUES (?, ?, ?, 'usr_ana', ?, ?)")
        .run(id, artifact, `digest_${id}`, AT, revokedAt);
    link("lnk_live", "art_new");
    expect(() => link("lnk_second", "art_new")).toThrow("UNIQUE constraint failed: share_links.artifact_id");
    link("lnk_revoked", "art_new", AT);
    expect(() => link("lnk_orphan", "art_none")).toThrow("FOREIGN KEY constraint failed");
    expect(rows("SELECT id, uses, failures, failures_since FROM share_links ORDER BY id")).toEqual([
      { id: "lnk_live", uses: 0, failures: 0, failures_since: null },
      { id: "lnk_revoked", uses: 0, failures: 0, failures_since: null }
    ]);
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0014_comments", () => {
  test("keeps every row, adds only empty tables and columns, checks modes and anchors, and still takes 0013-shaped writes", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0014") applyMigration(db, file);
    const rows = (sql: string) => db.prepare(sql).all();
    const before = { artifacts: rows("SELECT * FROM artifacts ORDER BY id"), projects: rows("SELECT * FROM projects ORDER BY id"), events: rows("SELECT * FROM events ORDER BY id") };
    applyMigration(db, "0014_comments.sql");

    expect(rows("SELECT * FROM artifacts ORDER BY id")).toEqual(before.artifacts.map((row) => ({ ...(row as object), comments_mode: null })));
    expect(rows("SELECT * FROM projects ORDER BY id")).toEqual(before.projects.map((row) => ({ ...(row as object), comments_mode: null })));
    expect(rows("SELECT * FROM events ORDER BY id")).toEqual(before.events);
    expect(rows("SELECT COUNT(*) AS n FROM comments")).toEqual([{ n: 0 }]);

    const insert = (id: string, anchor: string | null, parent: string | null = null) =>
      db
        .prepare("INSERT INTO comments (id, artifact_id, version, parent_id, author_id, body, anchor, created_at, updated_at) VALUES (?, 'art_org', 1, ?, 'usr_ana', 'hi', ?, ?, ?)")
        .run(id, parent, anchor, AT, AT);
    insert("cmt_1", '{"selectors":[]}');
    insert("cmt_2", null, "cmt_1");
    expect(() => insert("cmt_3", "{not json")).toThrow("CHECK constraint failed");
    expect(() => insert("cmt_4", null, "cmt_none")).toThrow("FOREIGN KEY constraint failed");
    expect(rows("SELECT id, internal, external, resolved_at FROM comments ORDER BY id")).toEqual([
      { id: "cmt_1", internal: 0, external: 0, resolved_at: null },
      { id: "cmt_2", internal: 0, external: 0, resolved_at: null }
    ]);
    expect(() => db.prepare("UPDATE artifacts SET comments_mode = 'everyone' WHERE id = 'art_org'").run()).toThrow("CHECK constraint failed");
    db.prepare("UPDATE artifacts SET comments_mode = 'link' WHERE id = 'art_org'").run();

    // The statements the 0013 Worker runs, so it keeps working between the migration and the code that needs it.
    db.prepare(
      `INSERT INTO artifacts (id, title, description, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at)
       VALUES ('art_new', 'New', '', 'org', '18', 'usr_ana', 1, 'usr_ana', ?, 'usr_ana', ?)`
    ).run(AT, AT);
    db.prepare("UPDATE artifacts SET title = 'Renamed', visibility = 'public', updated_by = 'usr_ana', updated_at = ? WHERE id = 'art_new'").run(AT);
    expect(rows("SELECT comments_mode FROM artifacts WHERE id = 'art_new'")).toEqual([{ comments_mode: null }]);
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0015_subscriptions", () => {
  test("adds an empty subscriptions table, keeps every row, and takes one subscription per principal and resource", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0015") applyMigration(db, file);
    const before = snapshot(db);
    applyMigration(db, "0015_subscriptions.sql");

    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM subscriptions").get()).toEqual({ n: 0 });
    const subscribe = (principal: string, type: string, id: string) =>
      db.prepare("INSERT INTO subscriptions (principal_id, resource_type, resource_id, created_at) VALUES (?, ?, ?, ?)").run(principal, type, id, AT);
    subscribe("usr_ana", "artifact", "art_org");
    subscribe("usr_ana", "project", "prj_ana");
    subscribe("usr_buyer", "artifact", "art_org");
    expect(() => subscribe("usr_ana", "artifact", "art_org")).toThrow("UNIQUE constraint failed: subscriptions.principal_id, subscriptions.resource_type, subscriptions.resource_id");
    expect(() => subscribe("usr_ana", "org", "18")).toThrow("CHECK constraint failed");
    expect(() => subscribe("usr_nobody", "artifact", "art_org")).toThrow("FOREIGN KEY constraint failed");
    // The statements the code before it runs still write the event log as they did.
    db.prepare("INSERT INTO events (at, actor_id, action, artifact_id, detail) VALUES (?, 'usr_ana', 'artifact.publish', 'art_org', '{}')").run(AT);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0016_webhooks", () => {
  test("adds empty webhook tables, keeps every row, queues an event once per webhook beside its replays, and still takes the writes before it", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0016") applyMigration(db, file);
    const before = snapshot(db);
    applyMigration(db, "0016_webhooks.sql");

    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM webhooks").get()).toEqual({ n: 0 });
    const webhook = (id: string, eventTypes: string | null, project: string | null = null) =>
      db
        .prepare(
          `INSERT INTO webhooks (id, organization_id, project_id, url, secret_salt, secret_hint, event_types, cursor, created_by, created_at, updated_at)
           VALUES (?, '18', ?, 'https://hooks.example.com/in', 'salt', 'abcd', ?, 0, 'usr_ana', ?, ?)`
        )
        .run(id, project, eventTypes, AT, AT);
    webhook("whk_all", null);
    webhook("whk_some", '["comment.created"]');
    expect(() => webhook("whk_bad", "[not json")).toThrow("CHECK constraint failed");
    expect(() => webhook("whk_orphan", null, "prj_none")).toThrow("FOREIGN KEY constraint failed");
    expect(db.prepare("SELECT active, deleted_at FROM webhooks WHERE id = 'whk_all'").get()).toEqual({ active: 1, deleted_at: null });

    const queue = (id: string, webhookID: string, eventID: number, status = "pending", replayOf: string | null = null) =>
      db
        .prepare("INSERT INTO webhook_deliveries (id, webhook_id, event_id, replay_of, status, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, webhookID, eventID, replayOf, status, AT, AT);
    queue("whd_1", "whk_all", 1);
    queue("whd_2", "whk_some", 1);
    expect(() => queue("whd_3", "whk_all", 1)).toThrow("UNIQUE constraint failed");
    queue("whd_4", "whk_all", 1, "pending", "whd_1");
    queue("whd_5", "whk_all", 1, "pending", "whd_4");
    expect(() => queue("whd_6", "whk_all", 2, "sent")).toThrow("CHECK constraint failed");
    expect(() => queue("whd_7", "whk_none", 2)).toThrow("FOREIGN KEY constraint failed");
    expect(db.prepare("SELECT attempt, response_status, error, delivered_at FROM webhook_deliveries WHERE id = 'whd_1'").get()).toEqual({
      attempt: 0,
      response_status: null,
      error: null,
      delivered_at: null
    });
    // The statements the code before it runs still write the event log as they did.
    db.prepare("INSERT INTO events (at, actor_id, action, artifact_id, detail) VALUES (?, 'usr_ana', 'artifact.publish', 'art_org', '{}')").run(AT);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0017_artifact_text", () => {
  test("adds an empty search index, keeps every row, and still takes the writes of the code before it", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0017") applyMigration(db, file);
    const before = snapshot(db);
    applyMigration(db, "0017_artifact_text.sql");

    expect(snapshot(db)).toEqual(before);
    const indexed = () => db.prepare("SELECT artifact_id, version, title FROM artifact_text").all();
    expect(indexed()).toEqual([]);

    // The statements the Worker before 0017 runs: they publish, retitle and delete without touching the index.
    db.prepare(
      `INSERT INTO artifacts (id, title, description, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at)
       VALUES ('art_new', 'New', '', 'org', '18', 'usr_ana', 1, 'usr_ana', ?, 'usr_ana', ?)`
    ).run(AT, AT);
    db.prepare(
      `INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, message, created_by, on_behalf_of, created_at, surface, provenance)
       VALUES ('art_new', 1, 'New', 'artifacts/art_new/up_1', '[]', 0, '', 'usr_ana', NULL, ?, 'mcp', NULL)`
    ).run(AT);
    db.prepare("UPDATE artifacts SET title = 'Renamed', deleted_at = ? WHERE id = 'art_new'").run(AT);
    expect(indexed()).toEqual([]);

    // What the code after it writes: one row per artifact, which any of its words finds, whatever their case and accents.
    db.prepare("INSERT INTO artifact_text (artifact_id, version, title, body) VALUES ('art_new', 1, 'Renamed', 'Crème brûlée for the quarterly review')").run();
    expect(db.prepare("SELECT artifact_id, version FROM artifact_text WHERE artifact_text MATCH ?").all('"creme" "QUARTERLY"')).toEqual([{ artifact_id: "art_new", version: 1 }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0018_views", () => {
  test("adds an empty views table, keeps every row, and refuses a view of nothing or link clicks that are not JSON", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0018") applyMigration(db, file);
    const before = snapshot(db);
    applyMigration(db, "0018_views.sql");

    expect(snapshot(db)).toEqual(before);
    const view = (id: string, artifact: string, viewer: string | null, links: string | null = null) =>
      db
        .prepare("INSERT INTO views (id, artifact_id, version, viewer_id, anon_hash, at, link_clicks) VALUES (?, ?, 1, ?, ?, ?, ?)")
        .run(id, artifact, viewer, viewer ? null : "hash", AT, links);
    view("vw_signed_in", "art_org", "usr_ana", '[{"href":"https://example.com/","text":"Example","count":1}]');
    view("vw_anonymous", "art_public", null);
    expect(db.prepare("SELECT id, clicks, duration_ms FROM views ORDER BY id").all()).toEqual([
      { id: "vw_anonymous", clicks: 0, duration_ms: null },
      { id: "vw_signed_in", clicks: 0, duration_ms: null }
    ]);
    expect(() => view("vw_bad_links", "art_org", null, "not json")).toThrow("CHECK constraint failed");
    expect(() => view("vw_orphan", "art_none", null)).toThrow("FOREIGN KEY constraint failed");
    expect(() => view("vw_nobody", "art_org", "usr_nobody")).toThrow("FOREIGN KEY constraint failed");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0019_fork_templates", () => {
  test("gives every version no source and every artifact is_template 0, and still takes the writes publishing made before it", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0019") applyMigration(db, file);
    const rows = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
    const before = { versions: rows("SELECT * FROM versions ORDER BY artifact_id, version"), artifacts: rows("SELECT * FROM artifacts ORDER BY id") };
    applyMigration(db, "0019_fork_templates.sql");

    expect(rows("SELECT * FROM versions ORDER BY artifact_id, version")).toEqual(before.versions.map((row) => ({ ...row, forked_from: null })));
    expect(rows("SELECT * FROM artifacts ORDER BY id")).toEqual(before.artifacts.map((row) => ({ ...row, is_template: 0 })));
    expect(rows("SELECT sql FROM sqlite_master WHERE name = 'artifacts_templates'")).toEqual([
      { sql: "CREATE INDEX artifacts_templates ON artifacts (updated_at DESC, id DESC) WHERE is_template = 1 AND deleted_at IS NULL" }
    ]);

    // The statements the 0009 Worker runs, so it keeps working between the migration and the code that needs it.
    db.prepare(
      `INSERT INTO artifacts (id, title, description, visibility, organization_id, owner_id, current_version, created_by, created_at, updated_by, updated_at, project_id)
       VALUES ('art_new', 'New', '', 'org', '18', 'usr_ana', 1, 'usr_ana', ?, 'usr_ana', ?, NULL)`
    ).run(AT, AT);
    db.prepare(
      `INSERT INTO versions (artifact_id, version, title, blob_prefix, files, bytes, message, created_by, on_behalf_of, created_at, surface, provenance, restored_from)
       VALUES ('art_new', 1, 'New', 'artifacts/art_new/up_1', '[]', 0, '', 'usr_ana', NULL, ?, 'mcp', NULL, NULL)`
    ).run(AT);
    expect(rows("SELECT a.is_template, v.forked_from FROM artifacts a JOIN versions v ON v.artifact_id = a.id WHERE a.id = 'art_new'")).toEqual([{ is_template: 0, forked_from: null }]);
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0020_oauth", () => {
  test("makes every key a key and every quota uncapped, and still takes the writes of the code before it", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0020") applyMigration(db, file);
    db.prepare("INSERT INTO organization_settings (organization_id, quota_bytes, updated_by, updated_at) VALUES ('18', 1024, 'usr_ana', ?)").run(AT);
    const rows = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
    const keys = rows("SELECT * FROM api_keys ORDER BY id");
    const settings = rows("SELECT * FROM organization_settings");
    applyMigration(db, "0020_oauth.sql");

    expect(rows("SELECT * FROM api_keys ORDER BY id")).toEqual(keys.map((row) => ({ ...row, kind: "key", client_id: null })));
    expect(rows("SELECT * FROM organization_settings")).toEqual(settings.map((row) => ({ ...row, max_connection_days: null })));
    // The key the code before 0020 mints names neither column.
    db.prepare(
      "INSERT INTO api_keys (id, principal_id, name, key_hash, prefix, scope, can_act_as, created_by, created_at) VALUES ('key_old', 'usr_ana', 'old', 'digest_old', 'sk_art_old', 'read', 0, 'usr_ana', ?)"
    ).run(AT);
    expect(db.prepare("SELECT kind, client_id FROM api_keys WHERE id = 'key_old'").get()).toEqual({ kind: "key", client_id: null });

    const at = [AT, AT];
    db.prepare("INSERT INTO oauth_clients (client_id, source, client_name, redirect_uris, created_at, fetched_at) VALUES ('https://client.test/c.json', 'cimd', 'Client', '[]', ?, ?)").run(...at);
    expect(() => db.prepare("INSERT INTO oauth_clients (client_id, source, client_name, redirect_uris, created_at, fetched_at) VALUES ('cli_x', 'manual', 'X', '[]', ?, ?)").run(...at)).toThrow(
      "CHECK constraint failed"
    );
    const connection = (id: string, client: string) =>
      db
        .prepare("INSERT INTO api_keys (id, principal_id, name, key_hash, prefix, scope, created_by, created_at, kind, client_id) VALUES (?, 'usr_ana', 'Client', ?, 'oat_', 'write', 'usr_ana', ?, 'oauth', ?)")
        .run(id, `digest_${id}`, AT, client);
    connection("key_oauth", "https://client.test/c.json");
    expect(() => connection("key_orphan", "https://nobody.test/c.json")).toThrow("FOREIGN KEY constraint failed");
    expect(() => db.prepare("UPDATE api_keys SET kind = 'token' WHERE id = 'key_oauth'").run()).toThrow("CHECK constraint failed");
    db.prepare("INSERT INTO oauth_codes (code_hash, key_id, redirect_uri, code_challenge, created_at, expires_at) VALUES ('c', 'key_oauth', 'https://client.test/cb', 'x', ?, ?)").run(...at);
    const token = (hash: string, kind: string, scope: string) =>
      db.prepare("INSERT INTO oauth_tokens (token_hash, kind, key_id, scope, created_at, expires_at) VALUES (?, ?, 'key_oauth', ?, ?, ?)").run(hash, kind, scope, ...at);
    token("t", "refresh", "write");
    expect(() => token("u", "id", "write")).toThrow("CHECK constraint failed");
    expect(() => token("v", "access", "admin")).toThrow("CHECK constraint failed");
    for (const days of [0, 3651]) expect(() => db.prepare("UPDATE organization_settings SET max_connection_days = ?").run(days)).toThrow("CHECK constraint failed");
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0023_review_requests", () => {
  test("adds an empty review_requests table and a null review on every project, keeps every row, and still takes 0022-shaped writes", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0023") applyMigration(db, file);
    db.prepare("INSERT INTO projects (id, organization_id, name, created_at, updated_at) VALUES ('prj_ana', '18', 'Reports', ?, ?)").run(AT, AT);
    const before = snapshot(db);
    const projects = db.prepare("SELECT * FROM projects ORDER BY id").all() as Record<string, unknown>[];
    applyMigration(db, "0023_review_requests.sql");

    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("SELECT * FROM projects ORDER BY id").all()).toEqual(projects.map((row) => ({ ...row, review: null })));
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_requests").get()).toEqual({ n: 0 });
    // The project the code before it writes names no review.
    db.prepare("INSERT INTO projects (id, organization_id, name, created_at, updated_at) VALUES ('prj_old', '18', 'Old', ?, ?)").run(AT, AT);
    expect(() => db.prepare("UPDATE projects SET review = 'not json' WHERE id = 'prj_old'").run()).toThrow("CHECK constraint failed");
    const request = (id: string, change: string, status: string, payload = "{}") =>
      db
        .prepare(
          `INSERT INTO review_requests (id, change, resource_type, resource_id, title, payload, reasons, requested_by, actor_id, status, created_at)
           VALUES (?, ?, 'artifact', 'art_org', 'Plan', ?, '[]', 'usr_ana', 'usr_ana', ?, ?)`
        )
        .run(id, change, payload, status, AT);
    request("rvw_one", "visibility", "pending");
    expect(() => request("rvw_two", "move", "pending")).toThrow("CHECK constraint failed");
    expect(() => request("rvw_three", "publish", "decided again")).toThrow("CHECK constraint failed");
    expect(() => request("rvw_four", "publish", "pending", "{")).toThrow("CHECK constraint failed");
    expect(() => db.prepare("UPDATE review_requests SET decided_by = 'usr_nobody' WHERE id = 'rvw_one'").run()).toThrow("FOREIGN KEY constraint failed");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0024_notifications", () => {
  test("keeps every row, starts the notify job after the newest event, and refuses what no notification or thumbnail can be", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0024") applyMigration(db, file);
    db.prepare("INSERT INTO events (at, actor_id, action, artifact_id, detail) VALUES (?, 'usr_ana', 'artifact.publish', 'art_org', '{}')").run(AT);
    const before = snapshot(db);
    const newest = (db.prepare("SELECT MAX(id) AS id FROM events").get() as { id: number }).id;
    applyMigration(db, "0024_notifications.sql");

    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("SELECT * FROM notification_cursor").all()).toEqual([{ id: 1, event_id: newest }]);
    expect(() => db.prepare("INSERT INTO notification_cursor (id, event_id) VALUES (2, 0)").run()).toThrow("CHECK constraint failed");

    const thumbnail = (artifact: string, status: string) =>
      db.prepare("INSERT INTO thumbnails (artifact_id, version, status, updated_at) VALUES (?, 1, ?, ?)").run(artifact, status, AT);
    thumbnail("art_org", "rendering");
    expect(() => thumbnail("art_public", "queued")).toThrow("CHECK constraint failed");
    expect(() => thumbnail("art_none", "ready")).toThrow("FOREIGN KEY constraint failed");
    expect(() => thumbnail("art_org", "ready")).toThrow("UNIQUE constraint failed");

    const setting = (principal: string, kind: string, channel: string) =>
      db.prepare("INSERT INTO notification_settings (principal_id, kind, channel, updated_at) VALUES (?, ?, ?, ?)").run(principal, kind, channel, AT);
    setting("usr_ana", "comment", "off");
    expect(() => setting("usr_ana", "digest", "email")).toThrow("CHECK constraint failed");
    expect(() => setting("usr_ana", "shared", "sms")).toThrow("CHECK constraint failed");
    expect(() => setting("usr_nobody", "shared", "email")).toThrow("FOREIGN KEY constraint failed");

    // A review request's event can name a page that does not exist yet, so a notification's artifact is no foreign key.
    const notification = (id: string, subject: string, detail = "{}", channel: string | null = null) =>
      db
        .prepare(
          "INSERT INTO notifications (id, principal_id, kind, subject, event_id, artifact_id, detail, channel, next_attempt_at, created_at) VALUES (?, 'usr_ana', 'review', ?, 1, 'art_new', ?, ?, ?, ?)"
        )
        .run(id, subject, detail, channel, AT, AT);
    notification("ntf_1", "event:1");
    expect(db.prepare("SELECT status, attempts, channel FROM notifications").all()).toEqual([{ status: "pending", attempts: 0, channel: null }]);
    expect(() => notification("ntf_2", "event:1")).toThrow("UNIQUE constraint failed");
    expect(() => notification("ntf_3", "event:2", "not json")).toThrow("CHECK constraint failed");
    expect(() => notification("ntf_4", "event:3", "{}", "sms")).toThrow("CHECK constraint failed");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("0027_link_limits", () => {
  test("gives every link no label and no limit, lets a page hold several labelled links beside one public link, and still takes the code before it", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0027") applyMigration(db, file);
    const rows = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
    // The link the code before it writes, which names neither column.
    const unlabelled = (id: string) =>
      db.prepare("INSERT INTO share_links (id, artifact_id, token_hash, created_by, created_at) VALUES (?, 'art_public', ?, 'usr_ana', ?)").run(id, `digest_${id}`, AT);
    unlabelled("lnk_before");
    const before = rows("SELECT * FROM share_links ORDER BY id");
    applyMigration(db, "0027_link_limits.sql");

    expect(rows("SELECT * FROM share_links ORDER BY id")).toEqual(before.map((row) => ({ ...row, label: null, max_uses: null })));
    expect(() => unlabelled("lnk_second")).toThrow("UNIQUE constraint failed: share_links.artifact_id");
    const labelled = (id: string, label: string) =>
      db.prepare("INSERT INTO share_links (id, artifact_id, token_hash, created_by, created_at, label, max_uses) VALUES (?, 'art_public', ?, 'usr_ana', ?, ?, 1)").run(id, `digest_${id}`, AT, label);
    labelled("lnk_a", "Recipient A");
    labelled("lnk_b", "Recipient B");
    db.prepare("UPDATE share_links SET revoked_at = ? WHERE id = 'lnk_before'").run(AT);
    unlabelled("lnk_after");
    expect(rows("SELECT COUNT(*) AS n FROM share_links WHERE revoked_at IS NULL")).toEqual([{ n: 3 }]);
    expect(() => db.prepare("UPDATE share_links SET max_uses = 0 WHERE id = 'lnk_a'").run()).toThrow("CHECK constraint failed");
    expect(rows("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'share_links' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name")).toEqual([
      { name: "share_links_by_artifact" },
      { name: "share_links_expiring" },
      { name: "share_links_public" }
    ]);
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0031_device_login", () => {
  test("adds an empty device_codes table, keeps every row, and checks a request's status and scopes", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0031") applyMigration(db, file);
    const before = snapshot(db);
    applyMigration(db, "0031_device_login.sql");

    expect(snapshot(db)).toEqual(before);
    const rows = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
    expect(rows("SELECT COUNT(*) AS n FROM device_codes")).toEqual([{ n: 0 }]);
    const request = (id: string, scope: string) =>
      db
        .prepare("INSERT INTO device_codes (id, device_code_hash, user_code_hash, client_id, client_name, scope, created_at, expires_at, interval_seconds) VALUES (?, ?, ?, 'cli', 'CLI', ?, ?, ?, 5)")
        .run(id, `device_${id}`, `user_${id}`, scope, AT, AT);
    request("dvc_one", "write");
    expect(rows("SELECT status, polled_at, agent_id, key_id FROM device_codes")).toEqual([{ status: "pending", polled_at: null, agent_id: null, key_id: null }]);
    expect(() => request("dvc_two", "admin")).toThrow("CHECK constraint failed");
    expect(() => db.prepare("INSERT INTO device_codes (id, device_code_hash, user_code_hash, client_id, client_name, scope, created_at, expires_at, interval_seconds) VALUES ('dvc_three', 'device_dvc_one', 'u3', 'cli', 'CLI', 'read', ?, ?, 5)").run(AT, AT)).toThrow(
      "UNIQUE constraint failed: device_codes.device_code_hash"
    );
    expect(() => db.prepare("UPDATE device_codes SET status = 'expired'").run()).toThrow("CHECK constraint failed");
    expect(() => db.prepare("UPDATE device_codes SET key_scope = 'admin'").run()).toThrow("CHECK constraint failed");
    expect(() => db.prepare("UPDATE device_codes SET agent_id = 'agt_nobody'").run()).toThrow("FOREIGN KEY constraint failed");
    // The key is named just before it is written, so key_id holds an id no key has yet.
    db.prepare("UPDATE device_codes SET status = 'issued', decided_by = 'usr_ana', key_id = 'key_next'").run();
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

describe("0032_unclaimed", () => {
  test("adds empty unclaimed tables, keeps every row, refuses a state, files or a report outcome it does not know, and still takes the writes before it", () => {
    const db = seededAt0001();
    for (const file of migrationNames("sqlite")) if (file >= "0002" && file < "0032") applyMigration(db, file);
    const before = snapshot(db);
    applyMigration(db, "0032_unclaimed.sql");

    expect(snapshot(db)).toEqual(before);
    expect(db.prepare("SELECT (SELECT COUNT(*) FROM unclaimed_pages) AS pages, (SELECT COUNT(*) FROM unclaimed_reports) AS reports").get()).toEqual({ pages: 0, reports: 0 });
    // What 0031 code writes still goes in.
    db.prepare("INSERT INTO abuse_reports (id, artifact_id, reason, ip_hash, created_at) VALUES ('rep_old', 'art_public', 'Spam', 'hash', ?)").run(AT);
    const page = (id: string, files = "[]", provenance: string | null = null) =>
      db
        .prepare(
          `INSERT INTO unclaimed_pages (id, title, blob_prefix, files, bytes, provenance, preview_hash, claim_hash, ip_hash, created_at, expires_at)
           VALUES (?, 'Q4', ?, ?, 0, ?, ?, ?, 'hash', ?, ?)`
        )
        .run(id, `artifacts/${id}/up_1`, files, provenance, `preview_${id}`, `claim_${id}`, AT, AT);
    page("art_waiting");
    expect(db.prepare("SELECT state, description FROM unclaimed_pages").get()).toEqual({ state: "unclaimed", description: "" });
    expect(() => page("art_bad_files", "[")).toThrow("CHECK constraint failed");
    expect(() => page("art_bad_provenance", "[]", "{")).toThrow("CHECK constraint failed");
    expect(() => db.prepare("UPDATE unclaimed_pages SET state = 'claimed again'").run()).toThrow("CHECK constraint failed");
    expect(() => db.prepare("UPDATE unclaimed_pages SET claimed_by = 'usr_nobody'").run()).toThrow("FOREIGN KEY constraint failed");
    db.prepare("INSERT INTO unclaimed_reports (id, page_id, reason, ip_hash, created_at) VALUES ('rep_new', 'art_waiting', 'Phishing', 'hash', ?)").run(AT);
    expect(() => db.prepare("UPDATE unclaimed_reports SET outcome = 'taken_down'").run()).toThrow("CHECK constraint failed");
    expect(() => db.prepare("INSERT INTO unclaimed_reports (id, page_id, reason, ip_hash, created_at) VALUES ('rep_x', 'art_none', 'Spam', 'hash', ?)").run(AT)).toThrow(
      "FOREIGN KEY constraint failed"
    );
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("the Postgres migrations", () => {
  test("mirror the D1 migrations file for file", () => {
    expect(migrationNames("postgres")).toEqual(migrationNames("sqlite"));
  });
});

describe("migrate", () => {
  test("applies each pending migration once, in order, and records it", async () => {
    const store = SQLiteStore.open(":memory:");
    const all = migrationNames("sqlite");
    expect(await migrate(store, all[2])).toEqual(all.slice(0, 2));
    expect(await migrate(store)).toEqual(all.slice(2));
    expect(await migrate(store)).toEqual([]);
    expect((await store.query<{ name: string }>("SELECT name FROM _migrations ORDER BY name")).map((row) => row.name)).toEqual(all);
  });

  test("two runners on one SQLite file apply each migration once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "artifacts-migrate-"));
    const stores = [SQLiteStore.open(join(directory, "artifacts.db")), SQLiteStore.open(join(directory, "artifacts.db"))];
    try {
      const runs = await Promise.all(stores.map((store) => migrate(store)));
      expect(runs.flat().sort()).toEqual(migrationNames("sqlite"));
    } finally {
      for (const store of stores) await store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.if(process.env.STORE === "postgres")("two runners on one Postgres database apply each migration once", async () => {
    const schema = postgresSchema();
    const first = await schema.store;
    const second = PostgresStore.open(schema.url, { schema: schema.name, max: 1, fetchTypes: false });
    try {
      const runs = await Promise.all([migrate(first), migrate(second)]);
      expect(runs.flat().sort()).toEqual(migrationNames("postgres"));
    } finally {
      await second.close();
    }
  });
});

/**
 * Each table's columns as `name type`, with `!` for a required one (NOT NULL or part of the key) and `= default`
 * for a default, plus foreign keys and the indexes migrations create. Types compare as SQLite's affinities, so
 * a Postgres bigint is an integer and a double precision is a real.
 */
type Shape = { tables: Record<string, string[]>; foreignKeys: string[]; indexes: string[] };

const column = (name: string, type: string, required: boolean, fallback: string | null) =>
  `${name} ${/int/i.test(type) ? "integer" : /real|double/i.test(type) ? "real" : type.toLowerCase()}${required ? "!" : ""}${fallback === null ? "" : ` = ${fallback}`}`;

async function sqliteShape(store: SQLiteStore): Promise<Shape> {
  const shape: Shape = { tables: {}, foreignKeys: [], indexes: [] };
  const tables = await store.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations'");
  for (const { name } of tables) {
    const columns = await store.query<{ name: string; type: string; notnull: number; pk: number; dflt_value: string | null }>(`PRAGMA table_info(${name})`);
    shape.tables[name] = columns.map((entry) => column(entry.name, entry.type, Boolean(entry.notnull || entry.pk), entry.dflt_value)).sort();
    const keys = await store.query<{ from: string; table: string; to: string }>(`PRAGMA foreign_key_list(${name})`);
    shape.foreignKeys.push(...keys.map((key) => `${name}.${key.from} -> ${key.table}.${key.to}`));
  }
  shape.foreignKeys.sort();
  const indexes = await store.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name");
  shape.indexes = indexes.map((index) => index.name);
  return shape;
}

async function postgresShape(store: PostgresStore): Promise<Shape> {
  const shape: Shape = { tables: {}, foreignKeys: [], indexes: [] };
  const columns = await store.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    "SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name <> '_migrations'"
  );
  for (const entry of columns) {
    const fallback = entry.column_default?.replace(/::text$/, "") ?? null;
    (shape.tables[entry.table_name] ??= []).push(column(entry.column_name, entry.data_type, entry.is_nullable === "NO", fallback));
  }
  for (const names of Object.values(shape.tables)) names.sort();
  const keys = await store.query<{ table_name: string; column_name: string; foreign_table: string; foreign_column: string }>(
    `SELECT source.table_name, source.column_name, target.table_name AS foreign_table, target.column_name AS foreign_column
     FROM information_schema.table_constraints constraints
     JOIN information_schema.key_column_usage source ON source.constraint_name = constraints.constraint_name AND source.table_schema = constraints.table_schema
     JOIN information_schema.constraint_column_usage target ON target.constraint_name = constraints.constraint_name AND target.table_schema = constraints.table_schema
     WHERE constraints.constraint_type = 'FOREIGN KEY' AND constraints.table_schema = current_schema()`
  );
  shape.foreignKeys = keys.map((key) => `${key.table_name}.${key.column_name} -> ${key.foreign_table}.${key.foreign_column}`).sort();
  // Keys and unique constraints make their own indexes, as SQLite's sqlite_autoindex_ ones are.
  const indexes = await store.query<{ indexname: string }>(
    "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename <> '_migrations' AND indexname NOT LIKE '%\\_pkey' AND indexname NOT LIKE '%\\_key' ORDER BY indexname"
  );
  shape.indexes = indexes.map((index) => index.indexname);
  return shape;
}

/**
 * The shape without the search index, the one table each dialect builds its own way: FTS5's virtual
 * table and its shadow tables in SQLite, a tsvector and a GIN index in Postgres. search.test.ts runs
 * the same searches over both.
 */
function withoutSearchIndex(shape: Shape): Shape {
  const shared = (name: string) => !/^artifact_text(?:[_.]|$)/.test(name);
  return {
    tables: Object.fromEntries(Object.entries(shape.tables).filter(([name]) => shared(name))),
    foreignKeys: shape.foreignKeys.filter(shared),
    indexes: shape.indexes.filter(shared)
  };
}

describe.if(process.env.STORE === "postgres")("the Postgres schema", () => {
  test("has the tables, column types, defaults, required columns, foreign keys and indexes the D1 schema has", async () => {
    const sqlite = SQLiteStore.open(":memory:");
    await migrate(sqlite);
    const postgres = await postgresSchema().store;
    await migrate(postgres);
    expect(withoutSearchIndex(await postgresShape(postgres))).toEqual(withoutSearchIndex(await sqliteShape(sqlite)));
  });
});
