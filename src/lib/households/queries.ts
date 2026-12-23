import "server-only";

import { cache } from "react";

import type { HouseholdRole, SplitMethod } from "@/generated/prisma/enums";
import {
  loadPermissionOverrides,
  requireAuth,
  requireHouseholdMember,
} from "@/lib/auth/guards";
import {
  ALL_CAPABILITIES,
  effectiveCapabilities,
  READ_ONLY_CAPABILITIES,
  superUserCan,
  type Capability,
} from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/client";
import { fromDbCents } from "@/lib/money";

/**
 * Read models for households.
 *
 * Every query here goes through the §2.4 guard chain first, so there is no path
 * that reads a household the caller is not a member of. Balances come from the
 * §12 views — they are never recomputed in TypeScript, because two
 * implementations of the same arithmetic will eventually disagree.
 */

export interface HouseholdSummary {
  id: string;
  name: string;
  currency: string;
  role: HouseholdRole;
  memberCount: number;
  /** The caller's own settled position: positive => owed to them. */
  yourNetCents: number;
}

export interface MemberBalance {
  userId: string;
  name: string | null;
  email: string;
  image: string | null;
  role: HouseholdRole;
  totalPaidCents: number;
  totalOwedCents: number;
  /** Expense-derived, exactly per §12. */
  expenseNetCents: number;
  /** §12 net adjusted by confirmed payments — what the dashboard shows. */
  settledNetCents: number;
  /** Removed or left, but money is still outstanding. */
  left?: boolean;
}

/** Shape of a `household_net_positions` row. */
interface NetPositionRow {
  user_id: string;
  total_paid_cents: bigint;
  total_owed_cents: bigint;
  expense_net_cents: bigint;
  settled_net_cents: bigint;
}

/** Households the signed-in user belongs to, with their own net position. */
export const listHouseholds = cache(async (): Promise<HouseholdSummary[]> => {
  const user = await requireAuth();

  const memberships = await prisma.householdMember.findMany({
    where: { userId: user.id, removedAt: null, household: { status: "ACTIVE" } },
    select: {
      role: true,
      household: {
        select: {
          id: true,
          name: true,
          currency: true,
          _count: { select: { members: { where: { removedAt: null } } } },
        },
      },
    },
    orderBy: { household: { name: "asc" } },
  });

  if (memberships.length === 0) {
    return [];
  }

  const rows = await prisma.$queryRaw<
    Array<{ household_id: string; settled_net_cents: bigint }>
  >`
    SELECT household_id, settled_net_cents
      FROM "household_net_positions"
     WHERE user_id = ${user.id}::uuid
  `;
  const netByHousehold = new Map(
    rows.map((row) => [row.household_id, fromDbCents(row.settled_net_cents)]),
  );

  return memberships.map((membership) => ({
    id: membership.household.id,
    name: membership.household.name,
    currency: membership.household.currency,
    role: membership.role,
    memberCount: membership.household._count.members,
    yourNetCents: netByHousehold.get(membership.household.id) ?? 0,
  }));
});

/** Every member's balance in a household, for the dashboard and settle-up. */
export async function getMemberBalances(
  householdId: string,
  { includeFormer = false } = {},
): Promise<MemberBalance[]> {
  await requireHouseholdMember(householdId);

  const [members, rows] = await Promise.all([
    prisma.householdMember.findMany({
      where: { householdId },
      select: {
        role: true,
        removedAt: true,
        user: { select: { id: true, name: true, email: true, image: true } },
      },
    }),
    prisma.$queryRaw<NetPositionRow[]>`
      SELECT user_id, total_paid_cents, total_owed_cents, expense_net_cents, settled_net_cents
        FROM "household_net_positions"
       WHERE household_id = ${householdId}::uuid
    `,
  ]);

  const byUser = new Map(rows.map((row) => [row.user_id, row]));

  // Someone who left with money outstanding stays in the figures, or the
  // balances would stop summing to zero (§12).
  return members
    .filter(
      (member) =>
        member.removedAt === null ||
        (includeFormer && (byUser.get(member.user.id)?.settled_net_cents ?? 0n) !== 0n),
    )
    .map((member) => {
      const row = byUser.get(member.user.id);
      return {
        userId: member.user.id,
        name: member.user.name,
        email: member.user.email,
        image: member.user.image,
        role: member.role,
        ...(member.removedAt ? { left: true } : {}),
        totalPaidCents: row ? fromDbCents(row.total_paid_cents) : 0,
        totalOwedCents: row ? fromDbCents(row.total_owed_cents) : 0,
        expenseNetCents: row ? fromDbCents(row.expense_net_cents) : 0,
        settledNetCents: row ? fromDbCents(row.settled_net_cents) : 0,
      };
    })
    .sort((a, b) => b.settledNetCents - a.settledNetCents);
}

export interface HouseholdDetail {
  id: string;
  name: string;
  currency: string;
  reminderOffsetDays: number[];
  defaultSplitMethod: SplitMethod;
  /** false = quick mode: new expenses count without each person accepting. */
  requireAcceptance: boolean;
  yourRole: HouseholdRole;
  /**
   * What the caller may actually do here: their role with the super user's
   * matrix overrides applied, or the narrower super-user set for someone who is
   * only looking in, and read-only when the household is not active. Render
   * controls from this, never from the static role matrix.
   */
  capabilities: Capability[];
  /** The caller can see this household only because they are a super user. */
  viaSuperUser: boolean;
  members: MemberBalance[];
  /** People who left while money was still outstanding. */
  formerMembers: MemberBalance[];
}

export async function getHousehold(householdId: string): Promise<HouseholdDetail> {
  const membership = await requireHouseholdMember(householdId);

  const [household, members, overrides] = await Promise.all([
    prisma.household.findUniqueOrThrow({
      where: { id: householdId },
      select: {
        id: true,
        name: true,
        currency: true,
        reminderOffsetDays: true,
        defaultSplitMethod: true,
        requireAcceptance: true,
      },
    }),
    getMemberBalances(householdId, { includeFormer: true }),
    loadPermissionOverrides(),
  ]);

  const granted = membership.viaSuperUser
    ? ALL_CAPABILITIES.filter(superUserCan)
    : effectiveCapabilities(membership.role, overrides);
  const capabilities =
    membership.status === "ACTIVE"
      ? granted
      : granted.filter((capability) => READ_ONLY_CAPABILITIES.includes(capability));

  return {
    ...household,
    yourRole: membership.role,
    capabilities,
    viaSuperUser: membership.viaSuperUser,
    members: members.filter((member) => !member.left),
    formerMembers: members.filter((member) => member.left),
  };
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: HouseholdRole;
  expiresAt: Date;
  invitedByName: string | null;
}

/** §5 — admin-only data, so the caller must already hold MANAGE_MEMBERS. */
export async function listPendingInvitations(
  householdId: string,
): Promise<PendingInvitation[]> {
  const invitations = await prisma.invitation.findMany({
    where: { householdId, status: "PENDING" },
    select: {
      id: true,
      email: true,
      role: true,
      expiresAt: true,
      invitedBy: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  return invitations.map((invitation) => ({
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    expiresAt: invitation.expiresAt,
    invitedByName: invitation.invitedBy.name,
  }));
}

export interface ArchivedHousehold {
  id: string;
  name: string;
  archivedAt: Date;
  /** When the cron will permanently delete it. */
  purgeAt: Date;
}

/** Households the caller administers that are inside their 30-day restore window. */
export async function listArchivedHouseholds(): Promise<ArchivedHousehold[]> {
  const user = await requireAuth();
  const rows = await prisma.household.findMany({
    where: {
      status: "ARCHIVED",
      members: { some: { userId: user.id, removedAt: null, role: "ADMIN" } },
    },
    select: { id: true, name: true, archivedAt: true },
    orderBy: { archivedAt: "desc" },
  });
  return rows.flatMap((row) =>
    row.archivedAt
      ? [
          {
            id: row.id,
            name: row.name,
            archivedAt: row.archivedAt,
            purgeAt: new Date(row.archivedAt.getTime() + 30 * 86_400_000),
          },
        ]
      : [],
  );
}
