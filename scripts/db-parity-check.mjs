// Parity of a LOCAL database with the phase-1 baseline (own-postgres, phase 4): proves that the edited migrations on
// our own Postgres build the same schema, and that kp_app may do what the old hosting's app role could. Read-only;
// runs pg_dump and psql inside the Docker Compose service `db` (so pg_dump matches the server). Exit 1 on any
// difference.
//
// 1. Schema: `pg_dump --schema-only --no-owner --no-privileges --schema=public` of the database equals
//    <baseline>/schema.sql. The only normalisation: pg_dump's `\restrict` / `\unrestrict` lines (a random key per run)
//    are dropped, the build label after the version in the two `-- Dumped from/by … version` lines ("17.11 (Debian
//    17.11-1.pgdg13+2)" → "17.11"; the version itself is still compared) is cut, trailing whitespace is cut and runs
//    of blank lines become one.
// 2. Privileges: db/privileges.sql for kp_app equals <baseline>/privileges.tsv on what kp_app is meant to have —
//    tables SELECT/INSERT/UPDATE/DELETE, sequences USAGE/SELECT, functions EXECUTE, PUBLIC's EXECUTE on functions. Left
//    out on purpose and checked to be false instead: tables TRUNCATE/REFERENCES/TRIGGER and sequences UPDATE (the old
//    role had them through the hosting's defaults; the app never uses them).
//    One accepted difference, printed line by line and never counted as a difference: EXECUTE on a TRIGGER function
//    (it returns `trigger` in this database), baseline true and kp_app false. The old role got EXECUTE on every new
//    function from the hosting's defaults; the migrations grant it only on the functions the app calls, and Postgres
//    checks EXECUTE on a trigger function at CREATE TRIGGER (as kp_owner), not when the trigger fires. Any other value
//    on a trigger function (kp_app true, or a missing line) is still a difference.
//
// Usage: node scripts/db-parity-check.mjs [--db kp_local] [--baseline context/changes/own-postgres/baseline]

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROLE = "kp_app";
const COMPARED = {
  table: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  sequence: ["SELECT", "USAGE"],
  function: ["EXECUTE"],
  "function-public": ["EXECUTE"],
};
const NOT_GRANTED = { table: ["TRUNCATE", "REFERENCES", "TRIGGER"], sequence: ["UPDATE"] };

const { values: options } = parseArgs({
  options: {
    db: { type: "string", default: "kp_local" },
    baseline: { type: "string", default: "context/changes/own-postgres/baseline" },
  },
  strict: true,
});
const baselineDir = resolve(ROOT, options.baseline);

function inContainer(args, input) {
  return execFileSync("docker", ["compose", "exec", "-T", "db", ...args], {
    cwd: ROOT,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function normaliseDump(text) {
  return `${text
    .split("\n")
    .filter((line) => !/^\\(un)?restrict\b/.test(line))
    .map((line) => line.replace(/^(-- Dumped (?:from database|by pg_dump) version \S+) \(.*\)$/, "$1"))
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()}\n`;
}

function parsePrivileges(text) {
  const lines = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [kind, object, privilege, granted] = line.split("\t");
    lines.set(`${kind}\t${object}\t${privilege}`, granted);
  }
  return lines;
}

const keyPrivilege = (key) => key.split("\t");

let different = false;

// ---- 1. Schema ------------------------------------------------------------------------------------------------------
const dump = inContainer([
  "pg_dump",
  "-U",
  "postgres",
  "--schema-only",
  "--no-owner",
  "--no-privileges",
  "--schema=public",
  options.db,
]);
const tmp = mkdtempSync(join(tmpdir(), "kp-parity-"));
try {
  const expectedPath = join(tmp, "baseline-schema.sql");
  const actualPath = join(tmp, `${options.db}-schema.sql`);
  writeFileSync(expectedPath, normaliseDump(readFileSync(join(baselineDir, "schema.sql"), "utf8")));
  writeFileSync(actualPath, normaliseDump(dump));
  try {
    execFileSync("diff", ["-u", expectedPath, actualPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    console.log(
      `Schemat: ${options.db} = baseline/schema.sql (po odrzuceniu linii \\restrict, etykiety kompilacji w nagłówku ` +
        "pg_dump i białych znaków).",
    );
  } catch (error) {
    different = true;
    console.log(`Schemat: RÓŻNICE ${options.db} względem baseline/schema.sql:`);
    console.log(/** @type {{ stdout?: string }} */ (error).stdout ?? String(error));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---- 2. Privileges --------------------------------------------------------------------------------------------------
const baseline = parsePrivileges(readFileSync(join(baselineDir, "privileges.tsv"), "utf8"));
const actual = parsePrivileges(
  inContainer(
    ["psql", "-X", "-q", "-A", "-t", "-F", "\t", "-U", "postgres", "-d", options.db].concat([
      "-v",
      "ON_ERROR_STOP=1",
      "-v",
      `role=${ROLE}`,
      "-f",
      "-",
    ]),
    readFileSync(join(ROOT, "db/privileges.sql"), "utf8"),
  ),
);

// Trigger functions: the one accepted difference (see the header) and the note on any other difference of theirs.
const triggerFunctions = new Set(
  inContainer(
    ["psql", "-X", "-q", "-A", "-t", "-U", "postgres", "-d", options.db, "-v", "ON_ERROR_STOP=1", "-f", "-"],
    "select f.proname || '(' || pg_catalog.pg_get_function_identity_arguments(f.oid) || ')'\n" +
      "  from pg_catalog.pg_proc f where f.pronamespace = 'public'::regnamespace and f.prorettype = 'trigger'::regtype;\n",
  )
    .split("\n")
    .filter(Boolean),
);

const problems = [];
const accepted = [];
let compared = 0;
let notGranted = 0;
const isCompared = (key) => {
  const [kind, , privilege] = keyPrivilege(key);
  return (COMPARED[kind] ?? []).includes(privilege);
};
for (const [key, granted] of baseline) {
  if (!isCompared(key)) continue;
  compared++;
  const [kind, object] = keyPrivilege(key);
  const note = kind.startsWith("function") && triggerFunctions.has(object) ? " (funkcja wyzwalacza)" : "";
  if (!actual.has(key)) {
    problems.push(`brak w ${options.db}: ${key.replaceAll("\t", " ")}${note}`);
  } else if (actual.get(key) !== granted) {
    const line = `${key.replaceAll("\t", " ")}: baseline ${granted}, ${ROLE} ${actual.get(key)}${note}`;
    const triggerExecute = kind === "function" && triggerFunctions.has(object) && keyPrivilege(key)[2] === "EXECUTE";
    if (triggerExecute && granted === "true" && actual.get(key) === "false") {
      accepted.push(line);
    } else {
      problems.push(line);
    }
  }
}
for (const [key, granted] of actual) {
  const [kind, , privilege] = keyPrivilege(key);
  if (isCompared(key) && !baseline.has(key)) {
    problems.push(`nadmiarowy w ${options.db}: ${key.replaceAll("\t", " ")} ${granted}`);
  } else if ((NOT_GRANTED[kind] ?? []).includes(privilege)) {
    notGranted++;
    if (granted !== "false") {
      problems.push(`${key.replaceAll("\t", " ")}: ${ROLE} ma to prawo, a nie powinien`);
    }
  }
}

console.log(
  `Uprawnienia ${ROLE}: porównano ${compared} linii baseline (tabele SELECT/INSERT/UPDATE/DELETE, sekwencje ` +
    `USAGE/SELECT, funkcje EXECUTE, PUBLIC EXECUTE); celowo bez nadania i sprawdzone jako false: ${notGranted} ` +
    "(tabele TRUNCATE/REFERENCES/TRIGGER, sekwencje UPDATE).",
);
if (accepted.length > 0) {
  console.log(
    `Uprawnienia: przyjęte różnice (${accepted.length}; funkcje wyzwalaczy nie potrzebują EXECUTE, zob. nagłówek):`,
  );
  for (const line of accepted) console.log(`  ${line}`);
}
if (problems.length > 0) {
  different = true;
  console.log(`Uprawnienia: RÓŻNICE (${problems.length}):`);
  for (const problem of problems) console.log(`  ${problem}`);
} else {
  console.log(
    accepted.length > 0
      ? "Uprawnienia: zgodne z baseline/privileges.tsv poza przyjętymi różnicami wyżej."
      : "Uprawnienia: zgodne z baseline/privileges.tsv.",
  );
}

process.exit(different ? 1 : 0);
