import "server-only";

import { requireHouseholdMember } from "@/lib/auth/guards";
import { prisma } from "@/lib/db/client";
import { fromDbCents } from "@/lib/money";

import { loadLedgerInputs } from "./load";
import {
  outstandingDebts,
  pairPositions,
  pairStatement,
  type PairPosition,
  type StatementItem,
} from "./pairwise";

export interface NamedPairPosition extends PairPosition {
  name: string;
  /** An offset between you and them is already waiting on a confirmation. */
  pendingOffsetReference: string | null;
  /** You proposed it, so only they can confirm. */
  pendingOffsetIsYours: boolean;
  /** What makes up the figure, oldest first. */
  statement: StatementItem[];
}

export interface OffsetProposal {
  reference: string;
  fromName: string;
  amountCents: number;
}

export interface PairLedger {
  positions: NamedPairPosition[];
  /** Offsets other people proposed that the viewer (or a placeholder they manage) can confirm. */
  proposalsForYou: OffsetProposal[];
}

/** A cancel-out nobody accepts within this long stops counting and can be re-proposed. */
export const OFFSET_PROPOSAL_TTL_DAYS = 7;

export function offsetProposalCutoff(now = new Date()): Date {
  return new Date(now.getTime() - OFFSET_PROPOSAL_TTL_DAYS * 86_400_000);
}

/** Offset references look like `offset:<groupId>:<proposerUserId>`. */
export function parseOffsetReference(
  reference: string | null,
): { groupId: string; proposerId: string } | null {
  const match = /^offset:([0-9a-f-]{36}):([0-9a-f-]{36})$/i.exec(reference ?? "");
  return match ? { groupId: match[1]!, proposerId: match[2]! } : null;
}

export async function getPairLedger(householdId: string): Promise<PairLedger> {
  const membership = await requireHouseholdMember(householdId);
  const viewerId = membership.userId;

  const [inputs, pending] = await Promise.all([
    loadLedgerInputs(householdId),
    prisma.payment.findMany({
      where: {
        householdId,
        method: "OFFSET",
        confirmation: { is: null },
        reversedBy: { is: null },
        // A withdrawal writes unconfirmed reversal legs; they are not proposals.
        reversesPaymentId: null,
        // An expired proposal can no longer be accepted, and must not block a new one.
        paidAt: { gt: offsetProposalCutoff() },
      },
      select: {
        reference: true,
        fromUserId: true,
        toUserId: true,
        amountCents: true,
        fromUser: { select: { name: true, email: true } },
      },
    }),
  ]);

  const matrix = outstandingDebts(inputs.expenses, inputs.payments);
  const positions = pairPositions(matrix, viewerId);
  const ids = positions.map((p) => p.otherUserId);
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, email: true },
  });
  const nameOf = new Map(users.map((u) => [u.id, u.name ?? u.email]));

  const proposals = new Map<string, OffsetProposal>();
  const pendingByOther = new Map<string, { reference: string; mine: boolean }>();
  for (const p of pending) {
    const parsed = parseOffsetReference(p.reference);
    if (!parsed || !p.reference) continue;
    const involvesViewer = p.fromUserId === viewerId || p.toUserId === viewerId;
    if (!involvesViewer) continue;
    const other = p.fromUserId === viewerId ? p.toUserId : p.fromUserId;
    pendingByOther.set(other, {
      reference: p.reference,
      mine: parsed.proposerId === viewerId,
    });
    // The proposer's own leg is the one that names them.
    if (parsed.proposerId !== viewerId && p.fromUserId === parsed.proposerId) {
      proposals.set(p.reference, {
        reference: p.reference,
        fromName: p.fromUser.name ?? p.fromUser.email,
        amountCents: fromDbCents(p.amountCents, "offset amount"),
      });
    }
  }

  return {
    positions: positions.map((position) => {
      const waiting = pendingByOther.get(position.otherUserId);
      return {
        ...position,
        name: nameOf.get(position.otherUserId) ?? "Member",
        pendingOffsetReference: waiting?.reference ?? null,
        pendingOffsetIsYours: waiting?.mine ?? false,
        statement: pairStatement(
          viewerId,
          position.otherUserId,
          inputs.expenses,
          inputs.payments,
        ),
      };
    }),
    proposalsForYou: [...proposals.values()],
  };
}
