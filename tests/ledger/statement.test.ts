import { describe, expect, it } from "vitest";

import { outstandingDebts, pairPositions, pairStatement } from "@/lib/ledger/pairwise";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

describe("pairStatement", () => {
  const expenses = [
    {
      label: "Dinner",
      date: day(1),
      funders: [{ userId: "ann", cents: 9000 }],
      splits: ["ann", "bob", "cal"].map((userId) => ({ userId, cents: 3000 })),
    },
    {
      label: "Taxi",
      date: day(3),
      funders: [{ userId: "bob", cents: 1000 }],
      splits: ["ann", "bob"].map((userId) => ({ userId, cents: 500 })),
    },
  ];
  const payments = [
    { label: "Payment", date: day(2), fromUserId: "bob", toUserId: "ann", cents: 1000 },
  ];

  it("keeps a running tab that ends at the ledger's net", () => {
    const items = pairStatement("ann", "bob", expenses, payments);
    expect(items.map((i) => [i.label, i.deltaCents, i.balanceCents])).toEqual([
      ["Dinner", 3000, 3000],
      ["Payment", -1000, 2000],
      ["Taxi", -500, 1500],
    ]);
    const [position] = pairPositions(outstandingDebts(expenses, payments), "ann").filter(
      (p) => p.otherUserId === "bob",
    );
    expect(position!.netCents).toBe(1500);
  });

  it("is empty between two people who share nothing", () => {
    expect(pairStatement("bob", "cal", expenses, payments)).toEqual([]);
  });
});
