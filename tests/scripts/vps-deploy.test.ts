import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RETENTION_JOB_NAME, RETENTION_JOB_PATH, RetentionJobBody } from "@/lib/privacy/job";
import {
  APP_PORT,
  CURRENT_LINK,
  DeployError,
  deploySteps,
  formatStep,
  gitRefusals,
  isReleaseName,
  KEEP_RELEASES,
  ledgerVerdict,
  parseDeployArgs,
  parseReleaseListing,
  previousRelease,
  pruneCommand,
  pruneList,
  RELEASES_DIR,
  rollbackSteps,
  SUDO_COMMANDS,
  switchCommand,
  validateVpsEnv,
} from "../../scripts/lib/vps-deploy.mjs";
import { compareWithLedger } from "../../scripts/lib/migrations.mjs";

const OPS = path.resolve(__dirname, "../../ops/vps");
const readOps = (file: string) => readFileSync(path.join(OPS, file), "utf8");

const sha = (digit: string) => digit.repeat(40);
const GOOD_ENV = {
  VPS_SSH: "kolacja-vps",
  MIGRATION_DATABASE_URL: "postgres://kp_owner@127.0.0.1:55433/kp_prod",
};

describe("parseDeployArgs", () => {
  it("reads the three flags", () => {
    expect(parseDeployArgs([])).toEqual({ dryRun: false, rollback: false, allowBranch: false });
    expect(parseDeployArgs(["--dry-run", "--rollback", "--allow-branch"])).toEqual({
      dryRun: true,
      rollback: true,
      allowBranch: true,
    });
  });

  it("refuses unknown flags and positionals", () => {
    expect(() => parseDeployArgs(["--force"])).toThrow(DeployError);
    expect(() => parseDeployArgs(["main"])).toThrow(DeployError);
  });
});

describe("validateVpsEnv", () => {
  it("accepts the tunnel URL without a password and resolves the config", () => {
    const result = validateVpsEnv({ ...GOOD_ENV, VPS_PUBLIC_URL: "https://twoja-domena.example" });
    expect(result).toEqual({
      ok: true,
      config: {
        ssh: "kolacja-vps",
        migrationUrl: GOOD_ENV.MIGRATION_DATABASE_URL,
        migrationTarget: "kp_owner@127.0.0.1:55433/kp_prod",
        publicUrl: "https://twoja-domena.example/",
      },
    });
  });

  it("refuses a missing or option-like ssh alias", () => {
    for (const VPS_SSH of [undefined, "", "-oProxyCommand=x", "host;rm -rf /", "a b"]) {
      const result = validateVpsEnv({ ...GOOD_ENV, VPS_SSH });
      expect(result.ok).toBe(false);
    }
    expect(validateVpsEnv({ ...GOOD_ENV, VPS_SSH: "deploy@vps.example" }).ok).toBe(true);
  });

  it("refuses a URL with a password or off the tunnel, and never echoes the password", () => {
    const withPassword = validateVpsEnv({
      ...GOOD_ENV,
      MIGRATION_DATABASE_URL: "postgres://kp_owner:sekret-haslo@127.0.0.1:55433/kp_prod",
    });
    expect(withPassword.ok).toBe(false);
    expect(JSON.stringify(withPassword)).not.toContain("sekret-haslo");
    expect(
      validateVpsEnv({ ...GOOD_ENV, MIGRATION_DATABASE_URL: "postgres://kp_owner@db.example:5432/kp_prod" }).ok,
    ).toBe(false);
    expect(validateVpsEnv({ ...GOOD_ENV, MIGRATION_DATABASE_URL: "mysql://x@127.0.0.1/kp_prod" }).ok).toBe(false);
  });

  it("needs MIGRATION_DATABASE_URL for a deploy but not for --rollback", () => {
    expect(validateVpsEnv({ VPS_SSH: "kolacja-vps" }).ok).toBe(false);
    expect(validateVpsEnv({ VPS_SSH: "kolacja-vps" }, { rollback: true }).ok).toBe(true);
  });

  it("accepts only an https public URL without credentials", () => {
    expect(validateVpsEnv({ ...GOOD_ENV, VPS_PUBLIC_URL: "http://twoja-domena.example" }).ok).toBe(false);
    expect(validateVpsEnv({ ...GOOD_ENV, VPS_PUBLIC_URL: "https://u:p@twoja-domena.example" }).ok).toBe(false);
    expect(validateVpsEnv({ ...GOOD_ENV, VPS_PUBLIC_URL: "" }).ok).toBe(true);
  });
});

describe("gitRefusals", () => {
  it("refuses a dirty tree and a branch other than main unless allowed", () => {
    expect(gitRefusals({ branch: "main", dirty: false, allowBranch: false })).toEqual([]);
    expect(gitRefusals({ branch: "main", dirty: true, allowBranch: false })).toHaveLength(1);
    expect(gitRefusals({ branch: "feature/x", dirty: false, allowBranch: false })).toHaveLength(1);
    expect(gitRefusals({ branch: "feature/x", dirty: false, allowBranch: true })).toEqual([]);
    expect(gitRefusals({ branch: "feature/x", dirty: true, allowBranch: true })).toHaveLength(1);
  });
});

describe("deploySteps", () => {
  const config = { ssh: "kolacja-vps", migrationTarget: "kp_owner@127.0.0.1:55433/kp_prod", publicUrl: null };

  it("lists the plan's ten steps in order", () => {
    expect(deploySteps(config, sha("a")).map((step) => step.id)).toEqual([
      "git",
      "build",
      "ledger",
      "rsync",
      "switch",
      "restart",
      "health",
      "retention",
      "public",
      "prune",
    ]);
  });

  it("builds local commands as argv arrays and remote ones only from constants and the release name", () => {
    const steps = deploySteps(config, sha("b"));
    const rsync = steps.find((step) => step.id === "rsync");
    expect(rsync?.argv).toEqual([
      "rsync",
      "-a",
      "--delete",
      "-e",
      "ssh -o BatchMode=yes",
      "dist/",
      `kolacja-vps:${RELEASES_DIR}/${sha("b")}/`,
    ]);
    for (const step of steps) {
      if (step.remote) {
        expect(step.remote).not.toContain("kolacja-vps");
        expect(step.remote).toMatch(/^[A-Za-z0-9 _./:@=,+&|()$"'-]+$/);
      }
    }
    expect(steps.find((step) => step.id === "health")?.remote).toContain(`http://127.0.0.1:${String(APP_PORT)}/`);
  });

  it("refuses a release name that is not a 40-hex sha", () => {
    expect(() => deploySteps(config, "main; rm -rf /")).toThrow(DeployError);
    expect(() => switchCommand("../x")).toThrow(DeployError);
    expect(isReleaseName(sha("c"))).toBe(true);
    expect(isReleaseName("ABC")).toBe(false);
  });

  it("switches current atomically", () => {
    expect(switchCommand(sha("d"))).toBe(
      `ln -sfn ${RELEASES_DIR}/${sha("d")} ${CURRENT_LINK}.tmp && mv -T ${CURRENT_LINK}.tmp ${CURRENT_LINK}`,
    );
  });

  it("prints every step of a dry run with the resolved values", () => {
    const printed = deploySteps({ ...config, publicUrl: "https://twoja-domena.example/" }, sha("e"))
      .map((step, index) => formatStep(step, index, "kolacja-vps"))
      .join("\n");
    expect(printed).toContain(`${RELEASES_DIR}/${sha("e")}/`);
    expect(printed).toContain("kp_owner@127.0.0.1:55433/kp_prod");
    expect(printed).toContain("https://twoja-domena.example/");
    expect(printed).toContain("ssh -o BatchMode=yes kolacja-vps");
    expect(rollbackSteps({ ssh: "kolacja-vps" }).map((step) => step.id)).toEqual([
      "list",
      "switch",
      "restart",
      "health",
    ]);
  });
});

describe("sudo commands", () => {
  it("are exactly the commands ops/vps/sudoers-kolacja allows, run with sudo -n", () => {
    const sudoers = readOps("sudoers-kolacja");
    const used = deploySteps({ ssh: "kolacja-vps", migrationTarget: null, publicUrl: null }, sha("f"))
      .map((step) => step.remote ?? "")
      .filter((remote) => remote.includes("sudo"));
    expect(used).toEqual(Object.values(SUDO_COMMANDS).map((command) => `sudo -n ${command}`));
    for (const command of Object.values(SUDO_COMMANDS)) {
      expect(sudoers).toContain(command);
    }
    const alias = /^Cmnd_Alias KOLACJA_DEPLOY = (.+)$/m.exec(sudoers)?.[1];
    expect(alias?.split(",").map((part) => part.trim())).toEqual(Object.values(SUDO_COMMANDS));
  });
});

describe("releases: listing, rollback and prune", () => {
  const listing = [sha("5"), sha("4"), sha("3"), sha("2"), sha("1"), sha("0"), sha("9")].join("\n");

  it("parses the listing and the current target", () => {
    expect(parseReleaseListing(`${listing}\nnot-a-release\ncurrent ${RELEASES_DIR}/${sha("4")}\n`)).toEqual({
      releases: [sha("5"), sha("4"), sha("3"), sha("2"), sha("1"), sha("0"), sha("9")],
      current: sha("4"),
    });
    expect(parseReleaseListing(`${sha("5")}\ncurrent \n`).current).toBeNull();
    expect(parseReleaseListing(`current /etc/${sha("5")}`).current).toBeNull();
  });

  it("rolls back to the next older release, or nothing", () => {
    const releases = [sha("5"), sha("4"), sha("3")];
    expect(previousRelease(releases, sha("5"))).toBe(sha("4"));
    expect(previousRelease(releases, sha("4"))).toBe(sha("3"));
    expect(previousRelease(releases, sha("3"))).toBeNull();
    expect(previousRelease(releases, null)).toBeNull();
    expect(previousRelease(releases, sha("7"))).toBeNull();
  });

  it(`keeps the newest ${String(KEEP_RELEASES)} and never deletes the current release`, () => {
    const releases = parseReleaseListing(listing).releases;
    expect(pruneList(releases, sha("5"))).toEqual([sha("0"), sha("9")]);
    // After a rollback the current one can be older than the newest five.
    expect(pruneList(releases, sha("9"))).toEqual([sha("0")]);
    expect(pruneList(releases.slice(0, 5), sha("5"))).toEqual([]);
    expect(pruneCommand([])).toBeNull();
    expect(pruneCommand([sha("0")])).toBe(`rm -rf -- ${RELEASES_DIR}/${sha("0")}`);
    expect(() => pruneCommand(["../.."])).toThrow(DeployError);
  });
});

describe("ledgerVerdict", () => {
  const files = [
    { version: "20260101000000", name: "a", file: "20260101000000_a.sql", sha256: "1" },
    { version: "20260102000000", name: "b", file: "20260102000000_b.sql", sha256: "2" },
  ];

  it("passes only when every file is applied with its checksum", () => {
    expect(ledgerVerdict(compareWithLedger(files, files)).ok).toBe(true);
    const pending = ledgerVerdict(compareWithLedger(files, files.slice(0, 1)));
    expect(pending).toEqual({ ok: false, lines: ["oczekuje: 20260102000000_b.sql"] });
    const changed = ledgerVerdict(compareWithLedger(files, [files[0], { ...files[1], sha256: "x" }]));
    expect(changed.ok).toBe(false);
    expect(ledgerVerdict(compareWithLedger([], []))).toEqual({ ok: true, lines: [] });
  });
});

describe("ops/vps/retention-call.sh", () => {
  const script = readOps("retention-call.sh");
  const format = /^BODY_FORMAT='(.+)'$/m.exec(script)?.[1] ?? "";
  const render = (token: string, extra: string) => format.replace("%s", token).replace("%s", extra);

  it("calls the app's job path on 127.0.0.1 with its job name", () => {
    expect(script).toContain(`URL='http://127.0.0.1:${String(APP_PORT)}${RETENTION_JOB_PATH}'`);
    expect(format).toContain(`"job":"${RETENTION_JOB_NAME}"`);
  });

  it("sends exactly the bodies the route accepts (run and dry-run)", () => {
    const token = "a".repeat(64);
    expect(RetentionJobBody.parse(JSON.parse(render(token, "")))).toEqual({ job: RETENTION_JOB_NAME, token });
    expect(RetentionJobBody.parse(JSON.parse(render(token, ',"dryRun":true')))).toEqual({
      job: RETENTION_JOB_NAME,
      token,
      dryRun: true,
    });
    expect(script).toContain(`dry-run) EXTRA=',"dryRun":true' ;;`);
  });

  it("passes the token through stdin, never as a curl argument", () => {
    expect(script).toContain("--data-binary @-");
    expect(script).not.toMatch(/curl[^\n]*\$TOKEN/);
    expect(script).toMatch(/^set -eu$/m);
  });
});

describe("ops/vps units", () => {
  it("run the app on 127.0.0.1:4321 from the current release with the agreed settings", () => {
    const unit = readOps("kolacja.service");
    for (const line of [
      "User=kolacja",
      "EnvironmentFile=/etc/kolacja/app.env",
      `Environment=HOST=127.0.0.1 PORT=${String(APP_PORT)} NODE_ENV=production`,
      `ExecStart=/usr/bin/node ${CURRENT_LINK}/server/entry.mjs`,
      "Restart=on-failure",
      "LogNamespace=kolacja",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ProtectHome=yes",
      "PrivateTmp=yes",
      "MemoryMax=450M",
    ]) {
      expect(unit).toContain(line);
    }
  });

  it("run the clean-up as a oneshot in the kolacja log namespace, nightly at 04:15 Warsaw time", () => {
    for (const file of ["kolacja-retention.service", "kolacja-retention-dryrun.service"]) {
      const unit = readOps(file);
      expect(unit).toContain("Type=oneshot");
      expect(unit).toContain("LogNamespace=kolacja");
      expect(unit).toContain("EnvironmentFile=/etc/kolacja/app.env");
    }
    expect(readOps("kolacja-retention-dryrun.service")).toContain("retention-call.sh dry-run");
    expect(readOps("kolacja-retention.service")).toContain("retention-call.sh run");
    expect(readOps("kolacja-retention.timer")).toContain("OnCalendar=*-*-* 04:15 Europe/Warsaw");
    expect(readOps("kolacja-backup.timer")).toContain("OnCalendar=*-*-* 04:45 Europe/Warsaw");
  });
});
