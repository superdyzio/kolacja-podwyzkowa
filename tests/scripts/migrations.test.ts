import { describe, expect, it } from "vitest";
import {
  compareWithLedger,
  describeTarget,
  isInSync,
  isLocalDatabaseName,
  MigrationError,
  migrationProblems,
  orderMigrationFiles,
  remoteRefusal,
  sha256,
} from "../../scripts/lib/migrations.mjs";

// own-postgres: the pure parts of `npm run db:migrate` / `npm run db:status` (scripts/migrate.mjs). The runner
// refuses — applying nothing — a ledger row whose file is gone, a file changed after it was applied and a pending
// file older than the newest applied one; and it changes a database not named *_local only with --remote.

function migration(version: string, name: string, content: string) {
  return { version, name, file: `${version}_${name}.sql`, sha256: sha256(content) };
}

function row(version: string, name: string, content: string) {
  return { version, name, sha256: sha256(content) };
}

const A = migration("20261026232057", "create_event", "create table a ();");
const B = migration("20261027011055", "venue", "create table b ();");
const C = migration("20261111110000", "review2_fixes", "create table c ();");
const APPLIED_AB = [row(A.version, A.name, "create table a ();"), row(B.version, B.name, "create table b ();")];

describe("orderMigrationFiles", () => {
  it("orders the migrations by version, whatever the listing order, and ignores other files", () => {
    const ordered = orderMigrationFiles([
      "20261111110000_review2_fixes.sql",
      "README.md",
      "20261026232057_create_event.sql",
      ".DS_Store",
      "20261027011055_venue.sql",
    ]);
    expect(ordered).toEqual([
      { version: "20261026232057", name: "create_event", file: "20261026232057_create_event.sql" },
      { version: "20261027011055", name: "venue", file: "20261027011055_venue.sql" },
      { version: "20261111110000", name: "review2_fixes", file: "20261111110000_review2_fixes.sql" },
    ]);
  });

  it("refuses a .sql file that does not follow <14-digit version>_<name>.sql", () => {
    for (const bad of ["2026_create_event.sql", "20261026232057-create-event.sql", "20261026232057_Create.sql"]) {
      expect(() => orderMigrationFiles([bad])).toThrow(MigrationError);
    }
  });

  it("refuses two files with one version", () => {
    expect(() => orderMigrationFiles(["20261026232057_a.sql", "20261026232057_b.sql"])).toThrow(/tą samą wersją/);
  });
});

describe("sha256", () => {
  it("is the hex sha256 of the file's bytes", () => {
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256(new TextEncoder().encode("select 1;\n"))).toBe(sha256("select 1;\n"));
    expect(sha256("select 1;\n")).not.toBe(sha256("select 1; \n"));
  });
});

describe("compareWithLedger", () => {
  it("is in sync when every file is in the ledger with its checksum", () => {
    const state = compareWithLedger([A, B], APPLIED_AB);
    expect(state.applied).toEqual([A, B]);
    expect(state.pending).toEqual([]);
    expect(migrationProblems(state)).toEqual([]);
    expect(isInSync(state)).toBe(true);
  });

  it("lists the files of a fresh database as pending, in apply order, with no problem", () => {
    const state = compareWithLedger([A, B, C], []);
    expect(state.pending).toEqual([A, B, C]);
    expect(state.outOfOrder).toEqual([]);
    expect(state.newestApplied).toBeNull();
    expect(migrationProblems(state)).toEqual([]);
    expect(isInSync(state)).toBe(false);
  });

  it("lets a newer pending file run after the applied ones", () => {
    const state = compareWithLedger([A, B, C], APPLIED_AB);
    expect(state.pending).toEqual([C]);
    expect(migrationProblems(state)).toEqual([]);
    expect(isInSync(state)).toBe(false);
  });

  it("refuses a file whose checksum changed after it was applied", () => {
    const edited = migration(B.version, B.name, "create table b (id integer);");
    const state = compareWithLedger([A, edited], APPLIED_AB);
    expect(state.mismatched).toEqual([{ file: edited, row: APPLIED_AB[1] }]);
    expect(state.applied).toEqual([A]);
    expect(migrationProblems(state)).toEqual([`Plik zmieniony po zastosowaniu (inna suma sha256): ${edited.file}`]);
    expect(isInSync(state)).toBe(false);
  });

  it("refuses a file renamed after it was applied (same version, other name)", () => {
    const renamed = migration(B.version, "venue_plan", "create table b ();");
    const state = compareWithLedger([A, renamed], APPLIED_AB);
    expect(state.mismatched).toHaveLength(1);
    expect(migrationProblems(state)[0]).toContain("nazywa się inaczej");
  });

  it("refuses a ledger row whose file is missing", () => {
    const state = compareWithLedger([A], APPLIED_AB);
    expect(state.missing).toEqual([APPLIED_AB[1]]);
    expect(migrationProblems(state)).toEqual([`Brak pliku migracji zapisanej w bazie: ${B.file}`]);
    expect(isInSync(state)).toBe(false);
  });

  it("refuses a pending file that sorts before the newest applied one", () => {
    const late = migration("20261027000000", "late_branch", "create table late ();");
    const files = [A, late, B];
    const state = compareWithLedger(files, APPLIED_AB);
    expect(state.pending).toEqual([late]);
    expect(state.outOfOrder).toEqual([late]);
    expect(state.newestApplied).toBe(B.version);
    expect(migrationProblems(state)).toEqual([
      `Oczekująca migracja starsza niż najnowsza zastosowana (${B.version}): ${late.file}`,
    ]);
  });

  it("counts the newest version from every ledger row, also one whose file is gone", () => {
    const state = compareWithLedger([A, B], [...APPLIED_AB, row(C.version, C.name, "create table c ();")]);
    expect(state.missing).toHaveLength(1);
    expect(state.newestApplied).toBe(C.version);
  });
});

describe("isLocalDatabaseName", () => {
  it("is true only for a name that ends in _local", () => {
    expect(isLocalDatabaseName("kp_local")).toBe(true);
    expect(isLocalDatabaseName("kp_restore_local")).toBe(true);
    for (const name of ["kp_prod", "postgres", "kp_local_copy", "kplocal", "_local_kp", "", null, undefined]) {
      expect(isLocalDatabaseName(name)).toBe(false);
    }
  });
});

describe("remoteRefusal", () => {
  it("lets a database named *_local change without --remote", () => {
    expect(remoteRefusal("kp_local", false)).toBeNull();
    expect(remoteRefusal("kp_restore_local", false)).toBeNull();
  });

  it("refuses any other database without --remote, and names the flag", () => {
    for (const name of ["kp_prod", "postgres", "kp_local_copy", "kplocal"]) {
      const refusal = remoteRefusal(name, false);
      expect(refusal).toContain(name);
      expect(refusal).toContain("--remote");
    }
  });

  it("lets any database change with --remote", () => {
    expect(remoteRefusal("kp_prod", true)).toBeNull();
  });
});

describe("describeTarget", () => {
  it("prints user@host:port/database and never the password", () => {
    const target = describeTarget("postgres://kp_owner:s3cret%2Fpass@127.0.0.1:55433/kp_prod");
    expect(target).toBe("kp_owner@127.0.0.1:55433/kp_prod");
    expect(target).not.toContain("s3cret");
  });

  it("fills in the default port and works without a password", () => {
    expect(describeTarget("postgresql://kp_owner@localhost/kp_local")).toBe("kp_owner@localhost:5432/kp_local");
  });

  it("refuses anything but a postgres:// URL", () => {
    expect(() => describeTarget("kp_local")).toThrow(MigrationError);
    expect(() => describeTarget("https://example.com/kp_local")).toThrow(MigrationError);
  });
});
