import { setPasswordPath } from "@/lib/auth/paths";
import { issueStaffToken } from "@/lib/auth/service";
import { tokenTtlMs } from "@/lib/auth/limits";
import { generateSecretToken, hashSecretToken } from "@/lib/auth/tokens";
import { isStaffRole, type StaffRole } from "@/lib/auth/types";
import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, rpcRows, rpcVoid } from "@/lib/sql";
import type { StaffLinkDto, TeamDto, TeamInviteResultDto, TeamMemberDto } from "@/types";
import { canManageTeam, sortTeam } from "./rules";

// The restaurant team in the database (restaurant-team, S-12). Called only after the central guard opened the
// restaurant for the person (panelRestaurantApi / findPanelRestaurant with TEAM_ROLES); every write goes through a DB
// function that re-checks the person's role and the target's role under a lock on the restaurant row, so the role
// matrix and the last-owner rule hold even when two people act at once. Results are status unions; DB errors
// throw. Server only: links use node:crypto.

export class TeamError extends Error {
  constructor(action: string, message: string) {
    super(`Zespół lokalu (${action}): ${message}`);
    this.name = "TeamError";
  }
}

function fail(action: string, error: unknown): never {
  throw new TeamError(action, errorMessage(error));
}

// The DB functions' "not yours" answers: one status, so the routes give the identical 404.
function isDenial(message: string): boolean {
  return ["RESTAURANT_NOT_FOUND", "NOT_ALLOWED", "MEMBER_NOT_FOUND", "INVALID_ROLE"].some((code) =>
    message.includes(code),
  );
}

export interface TeamViewer {
  accountId: number;
  role: StaffRole;
}

// The whole team of the restaurant for an owner or a manager (`you` = the person looking).
export async function getTeam(db: PgClient, restaurantId: number, you: TeamViewer): Promise<TeamDto> {
  // Only whether a password is set leaves the database, never the hash.
  const data = await db<
    { account_id: number; role: string; email: string; display_name: string | null; has_password: boolean }[]
  >`
    select m.account_id, m.role, a.email, a.display_name, a.password_hash is not null as has_password
      from public.restaurant_member m
      join public.staff_account a on a.id = m.account_id
      where m.restaurant_id = ${restaurantId}
  `.catch((error: unknown) => fail("odczyt zespołu", error));
  const members: TeamMemberDto[] = data
    .filter((row) => isStaffRole(row.role))
    .map((row) => ({
      accountId: row.account_id,
      email: row.email,
      displayName: row.display_name,
      role: row.role as StaffRole,
      hasPassword: row.has_password,
    }));
  return { restaurantId, you: { accountId: you.accountId, role: you.role }, members: sortTeam(members) };
}

// The team as the person sees it after a change, re-reading their own membership: null when they are no longer in
// the restaurant or no longer an owner or a manager (removed themself, gave up the role).
export async function teamFor(db: PgClient, restaurantId: number, accountId: number): Promise<TeamDto | null> {
  const data = await db<{ role: string }[]>`
    select role from public.restaurant_member where restaurant_id = ${restaurantId} and account_id = ${accountId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczyt roli", error));
  if (!data || !isStaffRole(data.role) || !canManageTeam(data.role)) {
    return null;
  }
  return getTeam(db, restaurantId, { accountId, role: data.role });
}

export interface MemberInput {
  // Already normalized by parseOwnerInput (trimmed, lowercase).
  email: string;
  displayName: string | null;
  role: StaffRole;
}

export type InviteResult =
  | { status: "invited"; member: TeamInviteResultDto }
  | { status: "not-found" }
  | { status: "already-member" }
  | { status: "pending-elsewhere" };

interface MemberRow {
  member_account_id: number;
  member_created: boolean;
  member_has_password: boolean;
  member_exclusive: boolean;
}

// The e-mail joins the team (add_restaurant_member); a new account — or one without a password that belongs to this
// restaurant alone — gets a 7-day invitation. An account of another restaurant or a platform administrator never gets
// a link from here (it would let the inviter set the password of rights elsewhere); one of them that has no password
// yet is refused (`pending-elsewhere`: it joins once it has set its password, else nobody could give it a link).
export async function inviteMember(
  db: PgClient,
  restaurantId: number,
  actorId: number,
  input: MemberInput,
): Promise<InviteResult> {
  let data: MemberRow[];
  try {
    data = await rpcRows<MemberRow>(db, "add_restaurant_member", {
      p_restaurant_id: restaurantId,
      p_actor_id: actorId,
      p_email: input.email,
      p_display_name: input.displayName,
      p_role: input.role,
    });
  } catch (error) {
    const message = errorMessage(error);
    if (message.includes("ALREADY_MEMBER")) {
      return { status: "already-member" };
    }
    if (message.includes("PENDING_ELSEWHERE")) {
      return { status: "pending-elsewhere" };
    }
    if (isDenial(message)) {
      return { status: "not-found" };
    }
    fail("zaproszenie", error);
  }
  const row = data.at(0);
  if (!row) {
    throw new TeamError("zaproszenie", "brak odpowiedzi bazy");
  }
  let link: StaffLinkDto | null = null;
  if (!row.member_has_password && row.member_exclusive) {
    const issued = await issueStaffToken(db, row.member_account_id, "invite", actorId);
    if (issued.status !== "issued") {
      throw new TeamError("zaproszenie", "konto zniknęło");
    }
    link = { kind: "invite", path: setPasswordPath(issued.token), expiresAt: issued.expiresAt };
  }
  return {
    status: "invited",
    member: {
      accountId: row.member_account_id,
      email: input.email,
      role: input.role,
      created: row.member_created,
      hasPassword: row.member_has_password,
      link,
    },
  };
}

export type MemberChangeResult = "done" | "not-found" | "last-owner";

// Runs one of the team's void DB functions; its "not yours" and last-owner answers become statuses.
async function changeResult(action: string, call: Promise<null>): Promise<MemberChangeResult> {
  try {
    await call;
    return "done";
  } catch (error) {
    const message = errorMessage(error);
    if (message.includes("LAST_OWNER")) {
      return "last-owner";
    }
    if (isDenial(message)) {
      return "not-found";
    }
    fail(action, error);
  }
}

// A member's new role within the person's scope; the last owner keeps theirs.
export async function setMemberRole(
  db: PgClient,
  restaurantId: number,
  actorId: number,
  accountId: number,
  role: StaffRole,
): Promise<MemberChangeResult> {
  return changeResult(
    "zmiana roli",
    rpcVoid(db, "set_restaurant_member_role", {
      p_restaurant_id: restaurantId,
      p_actor_id: actorId,
      p_account_id: accountId,
      p_role: role,
    }),
  );
}

// Removes a member within the person's scope (never the last owner). Only the membership goes: the person's sessions
// and other restaurants stay, this restaurant closes to them on their next request.
export async function removeMember(
  db: PgClient,
  restaurantId: number,
  actorId: number,
  accountId: number,
): Promise<MemberChangeResult> {
  return changeResult(
    "usuwanie z zespołu",
    rpcVoid(db, "remove_restaurant_member", {
      p_restaurant_id: restaurantId,
      p_actor_id: actorId,
      p_account_id: accountId,
    }),
  );
}

export type MemberLinkResult =
  { status: "issued"; link: StaffLinkDto } | { status: "not-found" } | { status: "elsewhere" };

// A fresh one-time link for a member within the person's scope: an invitation while the account has no password, else
// a password reset; the member's earlier unused link dies. `elsewhere` for an account that also belongs to another
// restaurant or is a platform administrator.
export async function issueMemberLink(
  db: PgClient,
  restaurantId: number,
  actorId: number,
  accountId: number,
): Promise<MemberLinkResult> {
  const token = generateSecretToken();
  const now = Date.now();
  let data: { link_kind: string; link_expires_at: string }[];
  try {
    data = await rpcRows<{ link_kind: string; link_expires_at: string }>(db, "issue_member_link", {
      p_restaurant_id: restaurantId,
      p_actor_id: actorId,
      p_account_id: accountId,
      p_token_hash: hashSecretToken(token),
      p_invite_expires_at: new Date(now + tokenTtlMs("invite")).toISOString(),
      p_reset_expires_at: new Date(now + tokenTtlMs("reset")).toISOString(),
    });
  } catch (error) {
    const message = errorMessage(error);
    if (message.includes("ELSEWHERE")) {
      return { status: "elsewhere" };
    }
    if (isDenial(message)) {
      return { status: "not-found" };
    }
    fail("link dla członka zespołu", error);
  }
  const row = data.at(0);
  if (!row || (row.link_kind !== "invite" && row.link_kind !== "reset")) {
    throw new TeamError("link dla członka zespołu", "brak odpowiedzi bazy");
  }
  return {
    status: "issued",
    link: {
      kind: row.link_kind,
      path: setPasswordPath(token),
      expiresAt: new Date(row.link_expires_at).toISOString(),
    },
  };
}
