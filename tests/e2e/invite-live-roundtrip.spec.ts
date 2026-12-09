import { expect, test } from "@playwright/test";

import { createGroup, signInAsPerson } from "./support/fixtures";
import { query } from "./support/helpers";

/**
 * §23 round trip with ONE real invitation email: an admin invites a `+alias` of
 * LIVE_EMAIL_TO, the emailed link is opened by the invitee, who joins; the admin
 * then removes them. Opt-in, and the server must have mail configured (it is
 * blanked by playwright.config.ts, so start `next dev -p 3100` yourself).
 */
const to = process.env.LIVE_EMAIL_TO;

test("§23 invite by email, accept through the link, then remove the member", async ({
  browser,
}, testInfo) => {
  test.skip(!to, "set LIVE_EMAIL_TO to a real mailbox you can check");
  test.skip(testInfo.project.name !== "phone", "sends real email; run once");

  const g = await createGroup({ Ann: "ADMIN" });
  const zedGroup = await createGroup({ Zed: "ADMIN" });
  const zed = zedGroup.people.Zed!;
  const inviteeEmail = to!.replace("@", `+invitee-${g.name.slice(-8)}@`);
  await query(`UPDATE users SET email=$2 WHERE id=$1`, [zed.id, inviteeEmail]);

  // Admin invites by email.
  const adminPage = await (await browser.newContext()).newPage();
  await signInAsPerson(adminPage, g.people.Ann!);
  await adminPage.goto(`/households/${g.id}/members`);
  await adminPage.getByRole("button", { name: "Invite by email" }).click();
  await adminPage.locator("input[role=combobox]").fill(inviteeEmail);
  await adminPage.getByRole("option").first().click();
  await adminPage.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(
    adminPage.getByRole("status").filter({ hasText: "Invitation created" }),
  ).toBeVisible();
  const link = await adminPage.getByLabel("Invitation link").inputValue();

  const outcome = await query<{ action: string; after_json: { error?: string } }>(
    `SELECT action, after_json FROM audit_logs
      WHERE household_id=$1 AND action IN ('INVITATION_EMAIL_SENT','INVITATION_EMAIL_FAILED')`,
    [g.id],
  );
  expect(outcome[0]).toMatchObject({ action: "INVITATION_EMAIL_SENT" });

  // Invitee opens the emailed link, signed in, and accepts.
  const zedPage = await (await browser.newContext()).newPage();
  await signInAsPerson(zedPage, zed);
  await zedPage.goto(link);
  await expect(zedPage.getByRole("heading", { name: `Join ${g.name}` })).toBeVisible();
  await zedPage.getByRole("button", { name: "Accept invitation" }).click();
  await zedPage.waitForURL(/\/households$/);
  const joined = await query(
    `SELECT 1 FROM household_members WHERE household_id=$1 AND user_id=$2 AND removed_at IS NULL`,
    [g.id, zed.id],
  );
  expect(joined).toHaveLength(1);

  // Admin removes them again.
  await adminPage.goto(`/households/${g.id}/members`);
  const row = adminPage.locator("li").filter({ hasText: "Zed" }).first();
  await row.getByRole("button", { name: "Remove", exact: true }).click();
  await row.getByRole("button", { name: "Confirm" }).click();
  await expect(adminPage.getByText("1 member", { exact: true })).toBeVisible();
  const removed = await query<{ removed_at: string | null }>(
    `SELECT removed_at FROM household_members WHERE household_id=$1 AND user_id=$2`,
    [g.id, zed.id],
  );
  expect(removed[0]!.removed_at).not.toBeNull();

  // Their access is gone.
  await zedPage.goto(`/households/${g.id}/members`);
  await expect(zedPage.getByText("This page could not be found")).toBeVisible();
});
