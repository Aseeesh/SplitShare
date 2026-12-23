import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { AppHeader } from "@/components/layout/app-header";
import { HouseholdNav } from "@/components/layout/household-nav";
import { PairLedger } from "@/components/payments/pair-ledger";
import { ConfirmPayments } from "@/components/payments/confirm-payments";
import { RecordPayment } from "@/components/payments/record-payment";
import { PaymentStatusBadge } from "@/components/ui/badge";
import { Card, EmptyState } from "@/components/ui/card";
import { Money } from "@/components/ui/money";
import { NotAMemberError } from "@/lib/auth/errors";
import { requirePageUser } from "@/lib/auth/guards";
import { getHousehold } from "@/lib/households/queries";
import { getPairLedger } from "@/lib/ledger/queries";
import { listPayments, listPaymentsAwaitingYou } from "@/lib/payments/queries";

export const metadata: Metadata = { title: "Payments" };

export default async function PaymentsPage({
  params,
}: PageProps<"/households/[householdId]/payments">) {
  const { householdId } = await params;
  const viewer = await requirePageUser();

  let household;
  try {
    household = await getHousehold(householdId);
  } catch (error) {
    if (error instanceof NotAMemberError) {
      notFound();
    }
    throw error;
  }

  const [awaiting, recent, ledger] = await Promise.all([
    listPaymentsAwaitingYou(householdId),
    listPayments(householdId, 100),
    getPairLedger(householdId),
  ]);

  // What the record form offers to pay: the same per-person figure as the
  // ledger above it, less anything already sent and awaiting confirmation, so
  // the two never disagree and nothing is paid twice.
  const pendingTo = new Map<string, number>();
  for (const payment of recent) {
    if (
      payment.fromUserId === viewer.id &&
      payment.status === "PENDING_CONFIRMATION" &&
      payment.method !== "OFFSET"
    ) {
      pendingTo.set(
        payment.toUserId,
        (pendingTo.get(payment.toUserId) ?? 0) + payment.amountCents,
      );
    }
  }
  const positionWith = new Map(ledger.positions.map((p) => [p.otherUserId, p]));

  const canPay = household.capabilities.includes("RECORD_OWN_PAYMENT");

  return (
    <>
      <AppHeader
        householdId={household.id}
        householdName={household.name}
        role={household.yourRole}
      />
      <main className="mx-auto w-full max-w-2xl flex-1 space-y-4 p-4 pb-24">
        <h1 className="text-xl font-semibold tracking-tight">Payments</h1>

        {canPay ? (
          <ConfirmPayments householdId={householdId} payments={awaiting} />
        ) : null}

        <PairLedger
          householdId={householdId}
          currency={household.currency}
          ledger={ledger}
        />

        {canPay ? (
          <RecordPayment
            householdId={householdId}
            currency={household.currency}
            members={household.members
              .filter((member) => member.userId !== viewer.id)
              .map((member) => {
                const position = positionWith.get(member.userId);
                const pending = pendingTo.get(member.userId) ?? 0;
                const due = Math.max(-(position?.netCents ?? 0) - pending, 0);
                const latest = position?.statement.findLast(
                  (item) => item.kind === "expense" && item.deltaCents < 0,
                );
                return {
                  userId: member.userId,
                  name: member.name ?? member.email,
                  youOweCents: due,
                  pendingCents: pending,
                  latestBill: latest
                    ? {
                        label: latest.label,
                        cents: Math.min(-latest.deltaCents, due),
                      }
                    : null,
                };
              })}
          />
        ) : null}

        <Card className="overflow-hidden">
          <div className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <h2 className="text-sm font-semibold tracking-tight">History</h2>
          </div>
          {recent.length === 0 ? (
            <EmptyState
              title="No payments yet"
              body="Payments between members show here once somebody records one."
            />
          ) : (
            <ul className="divide-y divide-slate-200 dark:divide-slate-800">
              {recent.slice(0, 25).map((payment) => (
                <li key={payment.id} className="flex items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">
                      {payment.fromUserId === viewer.id ? "You" : payment.fromName}
                      <span className="mx-2 text-slate-400">→</span>
                      {payment.toUserId === viewer.id ? "you" : payment.toName}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      {payment.paidAt.toLocaleDateString("en-NZ", {
                        day: "numeric",
                        month: "short",
                      })}
                    </p>
                  </div>
                  <PaymentStatusBadge status={payment.status} />
                  <Money
                    cents={payment.amountCents}
                    currency={payment.currency}
                    className="w-24 shrink-0 text-right text-sm"
                  />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </main>
      <HouseholdNav householdId={householdId} />
    </>
  );
}
