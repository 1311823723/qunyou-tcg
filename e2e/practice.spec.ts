import { expect, test } from "@playwright/test";

for (const width of [390, 1366]) {
  test(`首次攻防练习、断线恢复和自由局 ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/play");
    await page.getByRole("dialog").getByRole("button", { name: "和电脑练一局" }).click();
    const guide = page.locator("#practice-guide");
    const dismiss = () => guide.getByRole("button", { name: "知道了，去牌桌操作" }).click();
    const selfCard = (zone: string) => page.locator(`[data-owner="p1"][data-zone="${zone}"]`);
    const checkBodies = async () => {
      await expect(selfCard("body")).toContainText("微笑尅乐");
      await expect(page.locator('[data-owner="p2"][data-zone="body"]')).toContainText("搞莫子");
    };
    await dismiss();
    await checkBodies();
    await selfCard("slot:0").click();
    await page.locator('[data-role-action="skill"]').click();
    await selfCard("slot:1").click();
    await page.locator("[data-local-selection-confirm]").click();
    await expect(guide).toContainText("现在出刀");
    await page.reload();
    await dismiss();
    await selfCard("hand").filter({ hasText: "出刀" }).first().click();
    await page.locator("[data-confirm-play]").click();
    await expect(guide).toContainText("实际造成 2 点伤害");
    await guide.getByRole("button", { name: "轮到我防守" }).click();
    await expect(page.locator("#practice-playback[data-event=card_used]")).toBeVisible();
    await checkBodies();
    await page.locator('[data-prompt-value="pass"]').click();
    await expect(guide).toContainText("实际受到 1 点伤害");
    await guide.getByRole("button", { name: "再练一次防守" }).click();
    await expect(page.locator("#practice-playback[data-event=card_used]")).toBeVisible();
    await selfCard("hand").filter({ hasText: "闪避" }).click();
    await page.locator("[data-confirm-play]").click();
    await expect(guide).toContainText("实际受到 0 点伤害");
    await guide.getByRole("button", { name: "开始自由局" }).click();
    await expect(guide).not.toBeVisible();
    await expect(page.locator(".auto-game")).toBeVisible();
    await checkBodies();
  });
}

test("五关教程：完整回合、角色与形态、跨页续关、进入毕业赛仍未通关", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/play");
  // Pages treats a bare /play/:roomCode as a classic room, unlike the Astro dev server.
  await expect(page.locator('a[href="/play/tutorial/"]')).toHaveCount(2);
  await page.getByRole("dialog").getByRole("link", {name:"新手教程"}).click();
  await expect(page).toHaveURL(/\/play\/tutorial\/$/);
  await expect(page.locator("[data-lesson]")).toHaveCount(5);
  await expect(page.locator('[data-lesson="duel"]')).toBeDisabled();
  await page.locator('[data-lesson="turn"]').click();
  const guide = page.locator("#practice-guide");
  const dismiss = () => guide.getByRole("button", {name:"知道了，去牌桌操作"}).click();
  const next = () => guide.getByRole("button", {name:"进入下一关"}).click();
  const use = async (name: string) => {
    await page.locator('[data-owner="p1"][data-zone="hand"]').filter({hasText:name}).first().click();
    await page.locator("[data-confirm-play]").click();
  };
  const phase = async () => { await dismiss(); await page.locator("[data-phase-advance]").click(); };
  const role = (index: number) => page.locator(`[data-owner="p1"][data-zone="slot:${index}"]`);
  const playback = page.locator("#practice-playback");
  const during = async (event: string) => {
    await page.locator(`#practice-playback[data-event="${event}"]`).waitFor({ state: "visible", timeout: 8000 });
    await expect(guide).not.toBeVisible();
  };
  await expect(playback).toContainText("出刀");
  await expect(playback).toHaveAttribute("data-event","card_used");
  await expect(guide).not.toBeVisible();
  await use("闪避");
  await expect(playback).toHaveAttribute("data-event","card_responded");
  await expect(guide).not.toBeVisible();
  await during("strike_dodged");
  await expect(playback).toContainText("抵消了");
  await expect(page.locator(".auto-phase strong")).toHaveText("出牌阶段");
  await expect(guide).not.toBeVisible();
  await expect(guide).toBeVisible();
  await phase(); await during("cards_drawn"); await phase();
  await dismiss(); await use("出刀");
  await dismiss(); await use("急救");
  await phase();
  await dismiss(); await role(0).click(); await page.locator('[data-role-action="reveal"]').click();
  await phase();
  await dismiss();
  const discard = page.locator("[data-submit-discard]");
  const count = Number((await discard.textContent())!.split("/").pop());
  for (let i = 0; i < count; i++) await page.locator('[data-owner="p1"][data-zone="hand"]').nth(i).click();
  await discard.click(); await during("hand_discarded");
  await phase(); await phase(); await next();
  await dismiss(); await use("摸鱼"); await during("cards_drawn");
  await dismiss(); await use("临时布阵"); await during("character_deployed"); await next(); await dismiss();
  const roomUrl = page.url();
  await page.locator("[data-auto-exit]").click();
  await expect(page).toHaveURL(/\/play\/tutorial\/$/);
  await expect(page.locator("[data-progress]")).toContainText("2 / 5");
  await page.locator('[data-lesson="roles"]').click();
  await expect(page).toHaveURL(roomUrl);
  await dismiss();
  await role(0).click();
  await page.locator('[data-role-action="skill"]').click();
  await role(0).click();
  await page.locator("[data-local-selection-confirm]").click();
  await during("character_rested"); await during("skill_used");
  await dismiss(); await use("出刀");
  await dismiss(); await role(1).click(); await page.locator('[data-role-action="skill"]').click();
  await during("character_retired");
  await next();
  for (let i = 0; i < 3; i++) {
    await dismiss(); await use("出刀"); await during("card_used");
    if (i === 0) {
      await expect(page.locator(".auto-body-cinematic")).toBeVisible();
      await expect(guide).not.toBeVisible();
    }
  }
  await next();
  await expect(guide).toContainText("毕业对决");
  await dismiss();
  await page.locator("[data-auto-exit]").click();
  await expect(page).toHaveURL(/\/play\/tutorial\/$/);
  await expect(page.locator("[data-progress]")).toContainText("4 / 5");
  await expect(page.locator('[data-lesson="duel"]')).toHaveText("继续本关");
});
