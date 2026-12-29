import { test, expect, type WebSocketRoute } from "@playwright/test";

// Controlled transport exercises UI decisions and packet ordering independently of shuffled hands.
test("automatic decisions survive presence updates and out-of-order acknowledgements", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem("qunyou-battle-profile-v1", JSON.stringify({ nickname: "交互测试" })));
  await page.route("**/auto/rooms/UXTEST/join", (route) => route.fulfill({ json: { ok: true } }));
  let channel: WebSocketRoute | undefined;
  const commands: any[] = [];
  await page.routeWebSocket("**/auto/rooms/UXTEST/connect?*", (socket) => {
    channel = socket;
    socket.onMessage((message) => commands.push(JSON.parse(String(message))));
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/play/auto/room?code=UXTEST");
  await page.addStyleTag({ content: "astro-dev-toolbar { display:none !important }" });
  await expect.poll(() => Boolean(channel)).toBe(true);
  const hand = Array.from({ length: 9 }, (_, index) => ({ instanceId: `hand-${index}`, definitionId: index === 0 ? "hand_basic_002" : "hand_basic_001", suit: index === 0 ? "红桃" : "黑桃", rank: String(index + 2) }));
  const player = (id: string) => ({ id, nickname: id === "p1" ? "交互测试" : "对手", connected: true, ready: true, health: 7, maxHealth: 7, hand: id === "p1" ? hand : [], handCount: id === "p1" ? hand.length : 5, characterSlots: [null, null, null, null], retired: [], markers: [], body: { instanceId: `body-${id}`, definitionId: "body_aggro_001" }, bodyState: { progress: 0, progressMax: 5, flipped: false, extraFormUsed: false, trackedCharacterInstanceIds: [] } });
  const state: any = { mode: "auto", roomCode: "UXTEST", you: "p1", revision: 1, players: [player("p1"), player("p2")], game: { started: true, currentPlayerId: "p1", turnNumber: 1, phase: "discard", handDeckCount: 30, handDiscard: [], resolving: [], stack: [], deployedThisPhase: 0, recentEvents: [], legalHandCardIds: hand.map((card) => card.instanceId), legalSkillInstanceIds: [], canAutoAdvancePhase: false, legalActions: [], legalBodyActionPlayerIds: [], skillCostRestReductionByCharacterId: {}, logs: [], prompt: { id: "discard-1", kind: "discard", playerId: "p1", title: "弃置手牌", message: "请选择 2 张手牌弃置。", min: 2, max: 2, cardInstanceIds: hand.map((card) => card.instanceId) } } };
  const publish = () => channel!.send(JSON.stringify({ type: "snapshot", snapshot: state }));
  publish();
  await expect(page).toHaveTitle(/自动对战/);
  await expect(page.locator('#auto-battle-app')).toHaveAttribute('data-phase', 'game');
  await page.locator('[data-auto-card="hand-7"]').click();
  await expect(page.locator('[data-submit-discard]')).toHaveText('确认弃牌 1/2');
  const scroll = await page.locator('.auto-hand__cards').evaluate((element) => element.scrollLeft);
  state.revision++;
  state.players[1].connected = false;
  publish();
  await expect(page.locator('.auto-player.is-opponent')).toContainText('暂离');
  await expect(page.locator('[data-auto-card="hand-7"]')).toHaveClass(/is-selected/);
  expect(await page.locator('.auto-hand__cards').evaluate((element) => element.scrollLeft)).toBeCloseTo(scroll, 0);
  await page.locator('[data-auto-card="hand-8"]').click();
  await expect(page.locator('[data-submit-discard]')).toBeEnabled();
  await page.locator('[data-submit-discard]').click();
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.cardInstanceIds).toEqual(['hand-7', 'hand-8']);
  await expect(page.locator('.auto-action-pending')).toContainText('已收到操作');
  // An unsolicited snapshot while the command is pending must not cancel slow-network feedback.
  publish();
  await page.clock.runFor(2200);
  await expect(page.locator('.auto-action-pending')).toContainText('网络较慢');
  await page.clock.runFor(8000);
  await expect(page.locator('[data-auto-reconnect]')).toBeVisible();
  // The authoritative snapshot can arrive before its acknowledgement.
  state.revision++;
  state.game.phase = 'play';
  delete state.game.prompt;
  state.players[0].hand = hand.slice(0, 7);
  state.players[0].handCount = 7;
  state.game.legalHandCardIds = ['hand-1'];
  publish();
  channel!.send(JSON.stringify({ type: 'actionAck', actionId: commands[0].actionId, revision: state.revision }));
  await expect(page.locator('#auto-battle-app')).not.toHaveAttribute('data-action-pending', 'true');
  await expect(page.locator('.auto-action-pending')).toHaveCount(0);
  // A disabled response card opens its details; it must never offer an invalid confirmation.
  state.revision++;
  state.game.prompt = { id: 'response-1', kind: 'response', playerId: 'p1', title: '响应出刀', message: '打出闪避，或放弃响应。', cardInstanceIds: ['hand-0'], options: [{ value: 'pass', label: '放弃响应' }] };
  state.game.responsePlayerId = 'p1';
  state.game.legalHandCardIds = ['hand-0'];
  state.game.legalActions = [{ type: 'response:play', payload: { instanceId: 'hand-0' } }];
  publish();
  await page.locator('[data-auto-card="hand-1"]').click();
  await expect(page.locator('.auto-detail')).toBeVisible();
  await expect(page.locator('[data-confirm-play]')).toHaveCount(0);
  await page.locator('.auto-detail__close').click();
  await page.locator('[data-auto-card="hand-0"]').click();
  await expect(page.locator('[data-confirm-play]')).toHaveText('使用【闪避】响应');
  await expect.poll(() => page.locator('[data-auto-card="hand-0"] img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await page.screenshot({ path: '/tmp/tcg-auto-response.png' });
  await page.locator('[data-confirm-play]').click();
  await expect.poll(() => commands.length).toBe(2);
  expect(commands[1].type).toBe('response:play');
  expect(commands[1].payload.instanceId).toBe('hand-0');
  const flight = page.locator('.table-flight[data-event="card_responded"]');
  await expect(flight).toHaveCount(0);
  state.revision++;
  state.players[0].hand = hand.slice(1);
  state.game.handDiscard = [hand[0]];
  state.game.recentEvents = [{ id: 'dodge', type: 'card_responded', sourcePlayerId: 'p1', targetPlayerId: 'p2', cardDefinitionId: hand[0].definitionId }];
  delete state.game.prompt;
  delete state.game.responsePlayerId;
  publish();
  await expect(flight).toBeVisible();
  await expect(flight.locator('img')).toHaveAttribute('src', /.+/);
  await expect(page.locator('[data-auto-card="hand-0"][data-zone="hand"]')).toHaveCount(0);
  await expect(flight).toHaveCount(0);
  expect(errors).toEqual([]);
});

async function flowTable(page: import('@playwright/test').Page) {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.addInitScript(() => localStorage.setItem('qunyou-battle-profile-v1', JSON.stringify({ nickname: '流程测试' })));
  await page.route('**/auto/rooms/FLOW01/join', (route) => route.fulfill({ json: { ok: true } }));
  let channel: WebSocketRoute | undefined;
  const commands: any[] = [], errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.routeWebSocket('**/auto/rooms/FLOW01/connect?*', (socket) => { channel = socket; socket.onMessage((message) => commands.push(JSON.parse(String(message)))); });
  await page.goto('/play/auto/room?code=FLOW01');
  await page.addStyleTag({ content: 'astro-dev-toolbar { display:none !important }' });
  await expect.poll(() => Boolean(channel)).toBe(true);
  const hand = [
    { instanceId: 'strike', definitionId: 'hand_basic_001', suit: '黑桃', rank: '3' },
    { instanceId: 'target', definitionId: 'hand_trick_004', suit: '梅花', rank: '8' },
    { instanceId: 'joker', definitionId: 'hand_basic_004', joker: 'small' },
  ];
  const role = (instanceId: string, definitionId: string, ownerId: string) => ({ instanceId, definitionId, ownerId, faceDown: false });
  const player = (id: string) => ({ id, nickname: id === 'p1' ? '流程测试' : '对手', connected: true, health: 7, maxHealth: 7, hand: id === 'p1' ? hand : [], handCount: id === 'p1' ? 3 : 0, characterSlots: id === 'p1' ? [role('role-a', 'char_001_keke_assassin', id), role('role-b', 'char_002_weixiaokele_assassin', id), null, null] : [role('target-a', 'char_001_keke_assassin', id), role('target-b', 'char_002_weixiaokele_assassin', id), null, null], retired: [], markers: [], body: { instanceId: `body-${id}`, definitionId: 'body_aggro_001' }, bodyState: { progress: 0, progressMax: 5, flipped: false, extraFormUsed: false, trackedCharacterInstanceIds: [] } });
  const actions = [
    { type: 'hand:play', payload: { instanceId: 'strike' }, interaction: { quickPlay: true, label: '出刀' } },
    ...[0, 1].map((index) => ({ type: 'hand:play', payload: { instanceId: 'target', targetSlotIndex: index }, interaction: { quickPlay: true, target: { playerId: 'p2', slotIndex: index } } })),
    ...['hand_basic_001', 'hand_basic_003'].map((resolvedAs) => ({ type: 'hand:play', payload: { instanceId: 'joker', resolvedAs }, interaction: { quickPlay: false } })),
    { type: 'skill:activate', payload: { instanceId: 'role-a' }, selection: { kind: 'skill-cost', cardInstanceIds: ['role-a', 'role-b'], min: 1, max: 1 }, interaction: { label: '暗杀', cost: { kind: 'rest', amount: 1 } } },
  ];
  const state: any = { mode: 'auto', roomCode: 'FLOW01', you: 'p1', revision: 1, players: [player('p1'), player('p2')], game: { started: true, currentPlayerId: 'p1', turnNumber: 1, phase: 'play', handDeckCount: 30, handDiscard: [], resolving: [], stack: [], deployedThisPhase: 0, recentEvents: [], legalHandCardIds: hand.map((card) => card.instanceId), legalSkillInstanceIds: ['role-a'], canAutoAdvancePhase: false, legalActions: actions, legalBodyActionPlayerIds: [], skillCostRestReductionByCharacterId: {}, logs: [], unavailableReasons: { 'role-b': '本回合技能次数已用尽' } } };
  const publish = () => channel!.send(JSON.stringify({ type: 'snapshot', snapshot: state }));
  const ack = async () => {
    state.revision++;
    channel!.send(JSON.stringify({ type: 'actionAck', actionId: commands.at(-1).actionId, revision: state.revision }));
    publish();
    await expect(page.locator('#auto-battle-app')).not.toHaveAttribute('data-action-pending', 'true');
  };
  publish(); await expect(page.locator('.auto-hand')).toBeVisible();
  return { state, commands, errors, publish, ack, emit: (message: unknown) => channel!.send(JSON.stringify(message)), reconnect: () => channel!.close() };
}

test('single selections replace in place and submissions survive ack ordering and recoverable errors', async ({ page }) => {
  const { state, commands, publish, emit, ack, errors } = await flowTable(page);
  const card = page.locator('[data-auto-card="target"]');
  const identity = await card.elementHandle();
  const image = await card.locator('img').elementHandle();
  await card.click();
  await page.locator('[data-auto-card="target-a"]').click();
  await page.locator('[data-auto-card="target-b"]').click();
  await expect(page.locator('[data-auto-card="target-a"]')).not.toHaveClass(/is-selected/);
  await expect(page.locator('[data-auto-card="target-b"]')).toHaveClass(/is-selected/);
  expect(await card.evaluate((node, original) => node === original, identity)).toBe(true);
  expect(await card.locator('img').evaluate((node, original) => node === original, image)).toBe(true);
  await page.locator('[data-local-selection-confirm]').click();
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.targetSlotIndex).toBe(1);
  await expect(page.locator('.auto-submitted')).toContainText('已提交');
  await expect(card).toHaveClass(/is-selected/);
  await expect(page.locator('[data-auto-card="target-b"]')).toHaveClass(/is-selected/);
  await page.keyboard.press('Enter');
  expect(commands).toHaveLength(1);
  emit({ type: 'error', actionId: commands[0].actionId, error: '测试可重试错误' });
  await expect(page.locator('[data-local-selection-confirm]')).toBeEnabled();
  await expect(page.locator('[data-auto-card="target-b"]')).toHaveClass(/is-selected/);
  await page.locator('[data-local-selection-confirm]').click();
  await expect.poll(() => commands.length).toBe(2);
  emit({ type: 'actionAck', actionId: commands[1].actionId, revision: state.revision + 1 });
  await expect(page.locator('#auto-battle-app')).toHaveAttribute('data-action-pending', 'true');
  state.revision++; publish();
  await expect(page.locator('.auto-submitted')).toHaveCount(0);
  // Stale packets cannot restore a previous turn or replay feedback.
  emit({ type: 'snapshot', snapshot: { ...state, revision: state.revision - 1, game: { ...state.game, phase: 'end' } } });
  await expect(page.locator('.auto-phase-track [aria-current="step"]')).toContainText('出牌');
  await page.locator('[data-auto-card="role-a"]').click();
  await page.locator('[data-role-action="skill"]').click();
  await page.locator('[data-auto-card="role-a"]').click();
  await page.locator('[data-auto-card="role-b"]').click();
  await expect(page.locator('.auto-local-selection')).toContainText('刺客-微笑尅乐');
  await page.locator('[data-local-selection-confirm]').click();
  await expect.poll(() => commands.length).toBe(3);
  expect(commands[2].payload.costCharacterIds).toEqual(['role-b']);
  await ack();
  const skill = state.game.legalActions.find((action: any) => action.type === 'skill:activate');
  delete skill.selection;
  skill.interaction.cost = { kind: 'rest', amount: 1, fixedIds: ['role-a'] };
  state.revision++; publish();
  await page.locator('[data-auto-card="role-a"]').click();
  await expect(page.locator('.auto-role-confirm')).toContainText('进入角色牌堆');
  await page.locator('[data-role-action="skill"]').click();
  await expect.poll(() => commands.length).toBe(4);
  await expect(page.locator('[data-local-selection-confirm]')).toHaveCount(0);
  await ack();
  expect(errors).toEqual([]);
});

test('unified targets, costs, back navigation, desktop quick gestures and keyboard guards', async ({ page }) => {
  const { state, commands, errors, publish, ack } = await flowTable(page);
  await expect(page.locator('[data-auto-quick-play]')).toHaveAttribute('aria-pressed', 'false');
  await page.locator('[data-auto-card="target"]').click();
  await expect(page.locator('[data-local-selection-confirm]')).toBeDisabled();
  await expect(page.locator('[data-auto-card="target-a"]')).toHaveClass(/is-table-selectable/);
  await page.locator('[data-auto-card="target-b"]').click();
  await expect(page.locator('[data-local-selection-confirm]')).toBeEnabled();
  expect(commands).toHaveLength(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-confirm-play]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-confirm-play]')).toHaveCount(0);

  await page.locator('[data-auto-card="role-a"]').click();
  await page.locator('[data-role-action="skill"]').click();
  await page.locator('[data-auto-card="role-b"]').click();
  await expect(page.locator('[data-aim="cost"] line')).toHaveCount(1);
  await expect(page.locator('.auto-local-selection')).toContainText('休整 1 张角色（进入角色牌堆）：我方的刺客-微笑尅乐');
  await page.locator('[data-local-selection-cancel]').click();
  await expect(page.locator('[data-role-action="skill"]')).toBeVisible();
  await page.locator('[data-role-action="skill"]').click();
  await page.locator('[data-auto-card="role-b"]').click();
  // A changed cost pool must remove the old selection before it can be submitted.
  state.game.legalActions.find((action: any) => action.type === 'skill:activate').selection.cardInstanceIds = ['role-a'];
  state.revision++; publish();
  await expect(page.locator('[data-local-selection-confirm]')).toBeDisabled();
  await page.locator('[data-auto-card="role-a"]').click();
  await page.locator('[data-local-selection-confirm]').click();
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload.costCharacterIds).toEqual(['role-a']);
  await ack();

  await page.locator('[data-auto-card="joker"]').click();
  await page.locator('[data-local-option="0"]').click();
  await expect(page.locator('[data-local-selection-confirm]')).toBeVisible();
  expect(commands).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-local-option="1"]')).toBeVisible();
  await page.locator('[data-local-selection-exit]').click();

  await page.locator('[data-auto-card="strike"]').click();
  await page.keyboard.down('Enter');
  await expect.poll(() => commands.length).toBe(2);
  await ack();
  await page.keyboard.down('Enter');
  expect(commands).toHaveLength(2);
  await page.keyboard.up('Enter');
  await page.locator('[data-auto-quick-play]').click();
  await expect(page.locator('[data-auto-quick-play]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-auto-card="strike"]').dblclick();
  await expect.poll(() => commands.length).toBe(3);
  await ack();
  await page.waitForTimeout(400); // The same physical gesture remains suppressed after a fast ACK.
  await page.locator('[data-auto-card="target"]').dragTo(page.locator('[data-target-player="p2"][data-target-slot="1"]'));
  await expect.poll(() => commands.length).toBe(4);
  expect(commands[3].payload.targetSlotIndex).toBe(1);
  await ack();
  await page.waitForTimeout(400);
  await page.locator('[data-auto-card="target"]').dragTo(page.locator('.auto-hand header'));
  expect(commands).toHaveLength(4);
  await page.waitForTimeout(400);
  await page.locator('[data-auto-card="joker"]').dblclick();
  expect(commands).toHaveLength(4);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('[data-auto-card="strike"]').click();
  await page.locator('.auto-hand header').click({ button: 'right' });
  await expect(page.locator('[data-confirm-play]')).toHaveCount(0);
  await page.locator('[data-auto-card="target"]').click();
  await page.locator('[data-auto-card="target-a"]').click();
  await expect(page.locator('#auto-target-layer line')).toHaveCount(1);
  await page.screenshot({ path: '/tmp/tcg-flow-desktop.png' });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('.auto-game')).toHaveCSS('transform', 'none');
  const layout = await page.locator('.auto-game').boundingBox();
  expect(layout!.width).toBeLessThanOrEqual(1920);
  expect(errors).toEqual([]);
});

test('touch decisions keep table geometry, reject swipe clicks and restore detail focus', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    const { commands, errors, ack } = await flowTable(page);
    for (const [width, height] of [[390,844],[844,390],[740,360]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const geometry = () => page.locator('[data-auto-region="opponent"], [data-auto-region="lower"], .auto-hand').evaluateAll(elements => elements.map(element => {
        const box = element.getBoundingClientRect(); return [box.x, box.y, box.width, box.height];
      }));
      for (const region of ['.auto-body-card', '.auto-slot', '.auto-hand__cards']) {
        const face = page.locator(region + ' .auto-card > img').first();
        await expect(face).toBeVisible();
        await expect(face).toHaveCSS('object-fit', 'contain');
      }
      await page.locator('[data-auto-card="strike"]').tap();
      const handBox = (await page.locator('.auto-hand__cards').boundingBox())!;
      for (const selector of ['[data-confirm-play]', '[data-cancel-play]']) {
        const action = (await page.locator(selector).boundingBox())!;
        // Portrait rotates the table clockwise, so the right rail is below the hand.
        if (height > width) expect(action.y).toBeGreaterThanOrEqual(handBox.y + handBox.height);
        else expect(action.x).toBeGreaterThanOrEqual(handBox.x + handBox.width);
      }
      await page.locator('[data-cancel-play]').tap();
      const before = await geometry();
      await page.locator('[data-auto-card="target"]').tap();
      await page.locator('[data-auto-card="target-a"]').tap();
      await page.locator('[data-auto-card="target-b"]').tap();
      await expect(page.locator('[data-auto-card="target-b"]')).toHaveClass(/is-selected/);
      expect(await geometry()).toEqual(before);
      const command = await page.locator('.auto-command-center').boundingBox();
      const heading = await page.locator('.auto-local-selection h3').boundingBox();
      const summary = await page.locator('.auto-confirmation-preview > span').boundingBox();
      expect(heading!.y).toBeGreaterThanOrEqual(command!.y);
      // In portrait the phone board rotates clockwise, so logical down points left.
      if (width < height) expect(summary!.x + summary!.width).toBeLessThanOrEqual(heading!.x + 1);
      else expect(heading!.y + heading!.height).toBeLessThanOrEqual(summary!.y + 1);
      for (const selector of ['[data-local-selection-confirm]', '[data-local-selection-cancel]', '[data-local-selection-exit]']) {
        const box = await page.locator(selector).boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(box!.y).toBeGreaterThanOrEqual(command!.y);
        expect(box!.y + box!.height).toBeLessThanOrEqual(command!.y + command!.height + 1);
      }
      await page.screenshot({ path: `/tmp/tcg-feel-${width}.png` });
      await page.locator('[data-local-selection-confirm]').tap();
      await expect(page.locator('.auto-submitted')).toBeVisible();
      expect(await geometry()).toEqual(before);
      const submitted = await page.locator('.auto-submitted .btn--primary').boundingBox();
      expect(submitted!.y + submitted!.height).toBeLessThanOrEqual(command!.y + command!.height + 1);
      await ack();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const strike = page.locator('[data-auto-card="strike"]');
    // A browser-generated click after a moving touch must not become a card selection.
    await strike.dispatchEvent('pointerdown', { pointerId: 42, pointerType: 'touch', clientX: 100, clientY: 600 });
    await strike.dispatchEvent('pointermove', { pointerId: 42, pointerType: 'touch', clientX: 150, clientY: 600 });
    await strike.dispatchEvent('pointerup', { pointerId: 42, pointerType: 'touch', clientX: 150, clientY: 600 });
    await strike.dispatchEvent('click');
    await expect(page.locator('[data-confirm-play]')).toHaveCount(0);
    await page.waitForTimeout(450);
    await strike.tap();
    const scroll = await page.locator('.auto-hand__cards').evaluate(element => element.scrollLeft);
    await page.locator('[data-view-selected]').tap();
    await expect(page.getByRole('dialog', { name: '卡牌详情' })).toBeVisible();
    await page.locator('.auto-detail__close').tap();
    await expect(strike).toHaveClass(/is-selected/);
    await expect(page.locator('[data-view-selected]')).toBeFocused();
    expect(await page.locator('.auto-hand__cards').evaluate(element => element.scrollLeft)).toBe(scroll);
    expect(commands).toHaveLength(3);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('a disconnected submission is not resent and recovery uses the new snapshot', async ({ page }) => {
  const { state, commands, publish, reconnect, errors } = await flowTable(page);
  await page.clock.install();
  await page.locator('[data-auto-card="strike"]').click();
  await page.locator('[data-confirm-play]').click();
  await expect.poll(() => commands.length).toBe(1);
  reconnect();
  await expect(page.locator('.auto-submitted')).toHaveCount(0);
  await page.clock.runFor(1300);
  await expect(page.locator('#auto-connection')).toContainText('已连接');
  state.revision++;
  state.players[0].hand = state.players[0].hand.filter((card: any) => card.instanceId !== 'strike');
  state.game.legalHandCardIds = ['target', 'joker'];
  publish();
  await expect(page.locator('[data-auto-card="strike"]')).toHaveCount(0);
  await expect(page.locator('[data-confirm-play]')).toHaveCount(0);
  expect(commands).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('visual order editing preserves private choices, serializes order and guards text input', async ({ page }) => {
  const { state, commands, errors, publish } = await flowTable(page);
  state.revision++;
  state.game.phase = 'preparation';
  state.game.prompt = { id: 'order-1', kind: 'character-skill', playerId: 'p1', title: '鱼群预演', message: '整理牌序', cardInstanceIds: ['order-a', 'order-b', 'order-c'], selectableCards: [3, 4, 5].map((rank, i) => ({ instanceId: `order-${['a','b','c'][i]}`, definitionId: 'hand_basic_001', suit: '黑桃', rank: String(rank) })), context: { continuation: { step: 'prophet-order' } } };
  state.game.legalActions = [{ type: 'choice:submit', selection: { kind: 'order', cardInstanceIds: ['order-a','order-b','order-c'], min: 3, max: 3 } }];
  publish();
  await expect(page.getByRole('dialog', { name: '整理牌序' })).toBeVisible();
  await page.locator('[data-order-id="order-b"]').dragTo(page.locator('[data-order-zone="bottom"]'));
  await expect(page.locator('[data-order-zone="bottom"] [data-order-id="order-b"]')).toHaveCount(1);
  state.revision++; state.players[1].connected = false; publish();
  await expect(page.locator('[data-order-zone="bottom"] [data-order-id="order-b"]')).toHaveCount(1);
  await page.locator('[data-order-shift="order-c"][data-order-delta="-1"]').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('.auto-order')).toBeVisible();
  await page.screenshot({ path: '/tmp/tcg-flow-order.png' });
  await page.evaluate(() => { const input = document.createElement('input'); input.id = 'keyboard-test'; document.querySelector('.auto-order')!.append(input); input.focus(); });
  await page.keyboard.press('Enter');
  expect(commands).toHaveLength(0);
  await page.evaluate(() => document.querySelector('#keyboard-test')!.remove());
  await page.locator('[data-submit-order]').click();
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].payload).toEqual({ value: '3,1 | 2', promptId: 'order-1' });
  expect(errors).toEqual([]);
});

test('touch response and dying choices keep context and never use quick gestures', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    const { state, commands, errors, publish, ack } = await flowTable(page);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('[data-auto-quick-play]')).toBeHidden();
    await page.locator('[data-auto-card="strike"]').dblclick();
    expect(commands).toHaveLength(0);
    state.game.prompt = { id: 'touch-response', kind: 'response', playerId: 'p1', title: '响应出刀', message: '打出闪避或放弃响应', cardInstanceIds: ['joker'], options: [{ value: 'pass', label: '放弃响应' }] };
    state.game.stack = [{ id: 'attack', kind: 'hand', definitionId: 'hand_basic_001', sourcePlayerId: 'p2' }];
    state.game.responsePlayerId = 'p1';
    state.game.legalHandCardIds = ['joker'];
    state.game.legalActions = [{ type: 'response:play', payload: { instanceId: 'joker', resolvedAs: 'hand_basic_002' } }, { type: 'response:pass' }];
    state.revision++; publish();
    await page.locator('[data-auto-card="joker"]').click();
    await expect(page.locator('.auto-response-context')).toContainText('对手');
    await expect(page.locator('.auto-response-context')).toContainText('出刀');
    await expect(page.locator('[data-confirm-play]')).toHaveText('作为【闪避】响应');
    await page.locator('[data-cancel-play]').click();
    await expect(page.locator('[data-prompt-value="pass"]')).toBeVisible();
    expect(commands).toHaveLength(0);
    await page.locator('[data-auto-card="joker"]').click();
    await page.locator('[data-confirm-play]').click();
    await expect.poll(() => commands.length).toBe(1);
    expect(commands[0].payload.resolvedAs).toBe('hand_basic_002');
    await ack();
    state.game.prompt = { id: 'dying', kind: 'dying', playerId: 'p1', title: '濒死', message: '使用急救或放弃', cardInstanceIds: ['joker'], options: [{ value: 'pass', label: '放弃急救' }] };
    state.game.legalActions = [{ type: 'choice:submit', payload: { instanceId: 'joker', value: 'aid' } }];
    state.revision++; publish();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.locator('[data-auto-card="joker"]').click();
    await expect(page.locator('[data-confirm-play]')).toHaveText('确认急救');
    expect(commands).toHaveLength(1);
    await page.locator('[data-confirm-play]').click();
    await expect.poll(() => commands.length).toBe(2);
    expect(commands[1].payload).toEqual({ instanceId: 'joker', value: 'aid', promptId: 'dying' });
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('seat identity, public event feedback, responsive regions and spectator privacy', async ({ page }) => {
  const { state, publish, errors, reconnect } = await flowTable(page);
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    (window as any).seatAnimations = 0;
    Element.prototype.animate = function(...args: Parameters<typeof animate>) { (window as any).seatAnimations++; return animate.apply(this, args); };
  });
  state.game.recentEvents = [{id:'seat-first',type:'skill_used',sourcePlayerId:'p2'}]; state.revision++; publish();
  await expect.poll(()=>page.evaluate(()=>(window as any).seatAnimations)).toBe(1);
  state.revision++; publish();
  await expect(page.locator('.auto-table-event')).toContainText('技能');
  expect(await page.evaluate(()=>(window as any).seatAnimations)).toBe(1);
  reconnect();
  await expect(page.locator('#auto-connection')).toContainText('正在重连');
  await expect(page.locator('#auto-connection')).toContainText('已连接');
  state.revision++;publish();
  await expect(page.locator('.auto-hand')).toBeVisible();
  expect(await page.evaluate(()=>(window as any).seatAnimations)).toBe(1);
  await page.locator('[data-auto-mobile-log-toggle]').click();
  await expect(page.locator('.auto-log')).toBeVisible();
  await page.locator('[data-auto-mobile-log-toggle]').click();
  await expect(page.locator('.auto-log')).toBeHidden();
  await page.setViewportSize({width:1100,height:800});
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.locator('[data-auto-mobile-log-toggle]').click();
  await expect(page.locator('.auto-log')).toHaveClass(/is-open/);
  await page.setViewportSize({width:1366,height:768});
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('.auto-log')).not.toHaveClass(/is-open/);
  await page.locator('[data-auto-card="strike"]').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-confirm-play]')).toHaveCount(0);
  state.players.forEach((player: any) => player.nickname = '同名玩家');
  state.game.currentPlayerId = 'p2';
  state.game.prompt = { id: 'response-seat', kind: 'response', playerId: 'p1', title: '响应', message: '请选择响应方式', options: [{ value: 'pass', label: '放弃响应' }] };
  state.game.responsePlayerId = 'p1';
  state.game.stack = [{ kind: 'hand', id: 'public', sourcePlayerId: 'p2', targetPlayerId: 'p1', definitionId: 'hand_basic_001' }];
  state.revision++; publish();
  await expect(page.locator('.is-self .auto-side-label')).toHaveText('我方');
  await expect(page.locator('.is-opponent .auto-turn-badge')).toHaveText('当前回合');
  await expect(page.locator('.auto-table-event')).toContainText('对手 → 我方');
  await expect(page.locator('.auto-table-event')).toContainText('需要你响应');
  for (const [width,height] of [[1920,1080],[1366,768],[1100,800],[390,844],[844,390],[320,640],[740,360]]) {
    await page.setViewportSize({width,height});
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const boxes = await page.locator('[data-auto-region="opponent"], [data-auto-region="event"], [data-auto-region="lower"], [data-auto-region="command"], [data-auto-region="hand"]').evaluateAll(els => els.map(el => { const r=el.getBoundingClientRect(); return {y:r.y,bottom:r.bottom,right:r.right}; }));
    for(let i=1;i<boxes.length;i++) expect(boxes[i].y).toBeGreaterThanOrEqual(boxes[i-1].bottom-1);
    expect(boxes.every(b=>b.right<=width)).toBe(true);
    await page.screenshot({path:`/tmp/tcg-seat-${width}.png`});
  }
  await page.setViewportSize({width:1366,height:768});
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.addStyleTag({content: '#auto-battle-app { filter: grayscale(1); }'});
  await page.screenshot({path:'/tmp/tcg-seat-grayscale.png'});
  await page.emulateMedia({ reducedMotion: 'reduce' });
  state.game.prompt = undefined; state.game.stack = []; state.game.responsePlayerId = undefined;
  state.game.recentEvents = [{id:'new-event', type:'skill_used', sourcePlayerId:'p2', characterDefinitionId:'hidden-definition'}];
  state.revision++; publish();
  await expect(page.locator('.auto-table-event')).not.toContainText('hidden-definition');
  expect(await page.locator('[data-player-id]').evaluateAll(els=>els.reduce((n,e)=>n+e.getAnimations().length,0))).toBe(0);
  state.you='spectator'; state.game.legalActions=[]; state.game.legalHandCardIds=[]; state.game.legalSkillInstanceIds=[];
  state.players.forEach((p:any)=>{p.hand=[];p.characterSlots=[{faceDown:true,ownerId:p.id,slotIndex:0},null,null,null];});
  state.revision++;publish();
  await expect(page.locator('[data-auto-region="opponent"] .auto-side-label')).toHaveText('玩家 A');
  await expect(page.locator('[data-auto-region="lower"] .auto-side-label')).toHaveText('玩家 B');
  await expect(page.locator('.auto-hand')).toHaveCount(0);
  await expect(page.locator('.auto-slot').first()).not.toContainText('刺客');
  expect(errors).toEqual([]);
});

test('original health, Mega and Z artwork stays visible with its animations', async ({ page }) => {
  const { state, publish } = await flowTable(page);
  const zBody = await page.evaluate(() => Object.values(JSON.parse(document.querySelector('#auto-battle-catalog')!.textContent!).cards).find((card: any) => card.kind === 'body' && card.extraFormType === 'z-move') as any);
  expect(zBody).toBeTruthy();
  state.players[1].body.definitionId = zBody.id;
  state.players[1].bodyState.progressMax = 5;
  state.revision++; publish();
  for (const [width,height] of [[1366,768],[390,844],[320,640],[844,390]]) {
    await page.setViewportSize({width,height});
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    for (const icons of ['.auto-health-counter__icons','.auto-progress-counter__icons']) {
      for (const row of await page.locator(icons).all()) {
        await expect(row).toBeVisible();
        expect(await row.locator('img').evaluateAll(imgs => imgs.every(i => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
      }
    }
    if (width < height) {
      const seats = await page.locator('.auto-player').evaluateAll(els => els.map(el => ({height:el.getBoundingClientRect().height, content:el.querySelector('.auto-player__field')!.getBoundingClientRect().bottom - el.getBoundingClientRect().top})));
      for(const seat of seats) expect(seat.height-seat.content).toBeLessThan(18);
    }
    await page.screenshot({path:`/tmp/tcg-crystals-${width}.png`});
  }
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  state.players[0].health = 1;
  state.players[0].bodyState.progress = 4;
  state.revision++;publish();
  await expect(page.locator('.is-self .auto-health-counter')).toHaveClass(/is-damage/);
  await expect(page.locator('.is-self .auto-progress-counter')).toHaveClass(/is-progressing/);
  await expect(page.locator('.is-self .auto-health-counter__icon.is-pulsing')).toHaveCSS('animation-name','auto-counter-pulse');
  await page.screenshot({path:'/tmp/tcg-crystals-low-health.png'});
  state.players[0].health = 4;
  state.revision++;publish();
  await expect(page.locator('.is-self .auto-health-counter')).toHaveClass(/is-heal/);
  state.players[0].bodyState.flipped = true;
  state.revision++;publish();
  await expect(page.locator('.auto-body-cinematic')).toContainText('Mega 进化');
  await expect(page.locator('.auto-body-cinematic')).toHaveCount(0);
  state.players[1].bodyState.flipped = true;
  state.revision++;publish();
  await expect(page.locator('.auto-body-cinematic')).toContainText('Z 招式就绪');
  await expect(page.locator('.is-opponent .auto-progress-counter__icon.is-ready')).toHaveCount(5);
  await expect(page.locator('.auto-body-cinematic')).toHaveCount(0);
  state.players[1].bodyState.extraFormUsed = true;
  state.revision++;publish();
  await expect(page.locator('.auto-body-cinematic')).toContainText('Z 招式发动');
});

test('explanations preserve drafts, show ownership and yield to new decisions', async ({ page }) => {
  const { state, commands, errors, publish } = await flowTable(page);
  state.game.legalActions.find((a: any) => a.type === 'skill:activate').interaction.targetTiming = 'resolution';
  state.game.legalActions.find((a: any) => a.type === 'skill:activate').interaction.effectText = '正式效果长文本。'.repeat(120) + '效果结束。';
  state.game.skillBlockers = { 'role-b': { code: 'usage', message: '本回合发动次数已用尽' } };
  state.game.recentEvents = [{ id: 'explain-1', type: 'cards_drawn', sourcePlayerId: 'p1', targetPlayerId: 'p1', amount: 1, cause: { kind: 'rest-reward', sourcePlayerId: 'p1' } }];
  state.revision++; publish();
  await expect(page.locator('.auto-table-event')).toContainText('我方摸 1 张牌 · 休整发动者的收益');
  await expect(page.locator('[data-auto-card="role-b"]')).toContainText('次数已用尽');
  await expect(page.locator('.is-opponent .auto-card__availability')).toHaveCount(0);
  await page.locator('[data-auto-card="role-a"]').click();
  await page.locator('[data-role-action="skill"]').click();
  await page.locator('[data-auto-card="role-b"]').click();
  await expect(page.locator('.auto-confirmation-preview')).toContainText('我方的刺客-柯柯');
  await expect(page.locator('.auto-confirmation-preview')).toContainText('我方的刺客-微笑尅乐');
  await page.locator('[data-explain="preview"]').click();
  await expect(page.getByRole('dialog', { name: '提交详情', exact: true })).toBeVisible();
  await expect(page.locator('.auto-explanation')).toContainText('效果结束。');
  expect(await page.locator('.auto-explanation article').evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.keyboard.press('Enter');
  expect(commands).toHaveLength(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-explain="preview"]')).toBeFocused();
  await expect(page.locator('[data-auto-card="role-b"]')).toHaveClass(/is-selected/);
  for (const [width, height] of [[1920,1080],[1366,768],[900,700],[390,844],[844,390],[320,640],[740,360]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.locator('[data-explain="event"]').click();
    await expect(page.getByRole('dialog', { name: '近期事件详情', exact: true })).toContainText('休整发动者的收益');
    const box = await page.locator('.auto-explanation article').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height + 1);
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-local-selection-confirm]')).toBeEnabled();
    const confirm = await page.locator('[data-local-selection-confirm]').boundingBox();
    const command = await page.locator('.auto-command-center').boundingBox();
    const hand = await page.locator('.auto-hand').boundingBox();
    expect(confirm!.y).toBeGreaterThanOrEqual(command!.y);
    expect(confirm!.y + confirm!.height).toBeLessThanOrEqual(Math.min(command!.y + command!.height, hand!.y) + 1);
    expect(hand!.y + hand!.height).toBeLessThanOrEqual(height + 1);
    const summary = await page.locator('.auto-confirmation-preview > span').boundingBox();
    expect(summary!.y + summary!.height).toBeLessThanOrEqual(command!.y + command!.height + 1);
    if (width <= 844) {
      const card = await page.locator('.auto-hand__cards .auto-card').first().boundingBox();
      expect(card!.height).toBeGreaterThanOrEqual(44);
      expect(card!.y + card!.height).toBeLessThanOrEqual(height + 1);
    }
    await page.screenshot({ path: `/tmp/tcg-explanations-${width}.png` });
  }
  const skill = state.game.legalActions.find((a: any) => a.type === 'skill:activate');
  skill.selection.min = skill.selection.max = 2;
  skill.interaction.cost.amount = 2;
  state.revision++; publish();
  await expect(page.locator('.auto-confirmation-preview')).toContainText('还需选择 1 个费用承担者');
  await expect(page.locator('[data-local-selection-confirm]')).toBeDisabled();
  skill.selection.min = skill.selection.max = 0;
  skill.interaction.cost = { kind: 'none' };
  state.revision++; publish();
  await expect(page.locator('.auto-confirmation-preview')).toContainText('无额外费用');
  await expect(page.locator('[data-auto-card="role-b"]')).not.toHaveClass(/is-selected/);
  await page.locator('[data-explain="preview"]').click();
  state.game.legalActions = state.game.legalActions.filter((a: any) => a.type !== 'skill:activate');
  state.game.legalSkillInstanceIds = [];
  state.revision++; publish();
  await expect(page.locator('.auto-explanation')).toHaveCount(0);
  await expect(page.locator('[data-local-selection-confirm]')).toHaveCount(0);
  await page.locator('[data-explain="event"]').click();
  state.revision++;
  state.game.prompt = { id: 'new-response', kind: 'response', playerId: 'p1', title: '响应出刀', message: '请选择响应', options: [{ value: 'pass', label: '放弃响应' }] };
  state.game.responsePlayerId = 'p1'; publish();
  await expect(page.locator('.auto-explanation')).toHaveCount(0);
  await expect(page.locator('.auto-table-event')).toContainText('响应出刀');
  expect(commands).toHaveLength(0); expect(errors).toEqual([]);
});

test('match results support consent, cancellation, table inspection and changing decks across viewports', async ({ page }) => {
  const { state, commands, errors, publish, ack } = await flowTable(page);
  state.revision++; state.game.winnerId = 'p1'; state.game.turnNumber = 8;
  state.game.legalActions = ['same-decks','change-decks'].map(mode => ({ type: 'room:rematchRequest', payload: { mode } }));
  publish();
  const dialog = page.getByRole('dialog', { name: '对局结果', exact: true });
  await expect(dialog).toContainText('你获胜了');
  await expect(page.locator('[data-result-title]')).toBeFocused();
  await page.keyboard.press('Enter'); expect(commands).toHaveLength(0);
  for (const [width,height] of [[1920,1080],[1366,768],[900,700],[390,844],[844,390],[320,640],[740,360]]) {
    await page.setViewportSize({ width,height });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const sheet = await page.locator('.auto-result article').boundingBox();
    expect(sheet!.x).toBeGreaterThanOrEqual(0); expect(sheet!.y).toBeGreaterThanOrEqual(0);
    expect(sheet!.x+sheet!.width).toBeLessThanOrEqual(width+1);
    expect(sheet!.y+sheet!.height).toBeLessThanOrEqual(height+1);
    await expect(dialog.getByRole('button', { name: '再来一局', exact: true })).toBeVisible();
    for (const counter of await dialog.locator('.auto-health-counter').all()) {
      const icons = await counter.locator('.auto-health-counter__icons').boundingBox();
      const value = await counter.locator(':scope > strong').boundingBox();
      expect(icons!.y).toBeGreaterThanOrEqual(value!.y + value!.height - 1);
      expect(await counter.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await page.screenshot({ path: `/tmp/tcg-result-${width}.png` });
  }
  await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
  state.revision++; publish(); await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-result-open]')).toBeFocused();
  await page.locator('[data-result-open]').click(); await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '再来一局', exact: true }).click();
  await dialog.getByRole('button', { name: '再来一局', exact: true }).dispatchEvent('click');
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ type: 'room:rematchRequest', payload: { mode: 'same-decks' } });
  state.game.rematch = { id: 'request-1', requestedBy: 'p1', mode: 'same-decks' };
  state.game.legalActions = [{ type: 'room:rematchCancel', payload: { requestId: 'request-1' } }];
  await ack(); await expect(dialog).toContainText('等待对手同意');
  await dialog.getByRole('button', { name: '取消邀请', exact: true }).click();
  delete state.game.rematch; state.game.legalActions = []; await ack();
  await page.keyboard.press('Escape');
  state.game.rematch = { id: 'request-2', requestedBy: 'p2', mode: 'change-decks' };
  state.game.legalActions = [true,false].map(accept => ({ type: 'room:rematchRespond', payload: { requestId: 'request-2', accept } }));
  state.revision++; publish(); await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '同意返回准备室换组', exact: true }).click();
  expect(commands.at(-1)).toMatchObject({ type: 'room:rematchRespond', payload: { requestId: 'request-2', accept: true } });
  state.game.started = false; delete state.game.winnerId; delete state.game.rematch;
  state.players.forEach((p: any) => { p.ready = false; p.deckId = 'deck_aggro_001'; });
  state.game.legalActions = []; await ack();
  await expect(page.locator('.auto-lobby')).toContainText('自动对战准备室');
  await expect(page.locator('#auto-deck-select')).toBeEnabled();
  await expect(dialog).toHaveCount(0); expect(errors).toEqual([]);
});

test('spectator result uses stable seats and offers no rematch controls', async ({ page }) => {
  const { state, commands, errors, publish } = await flowTable(page);
  state.you = 'spectator'; state.revision++; state.game.winnerId = 'p2';
  state.game.legalActions = []; publish();
  const dialog = page.getByRole('dialog', { name: '对局结果', exact: true });
  await expect(dialog).toContainText('玩家 B获胜');
  await expect(dialog).not.toContainText('我方');
  await expect(dialog.locator('[data-rematch-action]')).toHaveCount(0);
  expect(commands).toHaveLength(0); expect(errors).toEqual([]);
});

test('hand organization remains local, stable after draw and removal, and costs show destinations', async ({ page }) => {
  const { state, commands, errors, publish } = await flowTable(page);
  const ids = () => page.locator('.auto-hand__cards [data-auto-card]').evaluateAll(els => els.map(el => el.getAttribute('data-auto-card')));
  await page.locator('[data-hand-arrange]').click();
  await page.locator('[data-auto-card="strike"]').click();
  await page.locator('[data-hand-shift="1"]').click();
  expect(await ids()).toEqual(['target','strike','joker']);
  await page.keyboard.press('Enter'); expect(commands).toHaveLength(0);
  state.players[0].hand.unshift({ instanceId: 'new', definitionId: 'hand_basic_003', suit: '红桃', rank: '4' });
  state.revision++; publish();
  await expect.poll(ids).toEqual(['target','strike','joker','new']);
  state.players[0].hand = state.players[0].hand.filter((c: any) => c.instanceId !== 'strike');
  state.revision++; publish();
  await expect.poll(ids).toEqual(['target','joker','new']);
  await page.locator('[data-hand-sort]').click();
  for (const [width,height] of [[1366,768],[390,844],[740,360],[320,640]]) {
    await page.setViewportSize({width,height});
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('[data-hand-arrange]')).toBeVisible();
    expect(await page.locator('.auto-hand').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const card = await page.locator('.auto-hand__cards .auto-card').first().boundingBox();
    expect(card!.height).toBeGreaterThanOrEqual(44);
    expect(card!.y + card!.height).toBeLessThanOrEqual(height + 1);
    await page.screenshot({path:`/tmp/tcg-hand-${width}.png`});
  }
  await page.keyboard.press('Escape');
  await page.locator('[data-auto-card="role-a"]').click();
  await page.locator('[data-role-action="skill"]').click();
  await expect(page.locator('[data-auto-card="role-b"] .auto-card__cost')).toHaveAttribute('title', '休整费用：进入角色牌堆');
  await page.locator('[data-auto-card="role-b"]').click();
  await expect(page.locator('.auto-confirmation-preview')).toContainText('进入角色牌堆');
  await expect(page.locator('.auto-confirmation-preview')).toContainText('我方的刺客-微笑尅乐');
  await page.screenshot({path:'/tmp/tcg-cost-destination.png'});
  expect(commands).toHaveLength(0); expect(errors).toEqual([]);
});

test.describe('touch hand organization', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('touch controls and scroll anchor survive card removal without submitting', async ({ page }) => {
    const { state, publish, commands, errors } = await flowTable(page);
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    state.players[0].hand = Array.from({length:15}, (_,i) => ({instanceId:`scroll-${i}`,definitionId:'hand_basic_001',suit:'黑桃',rank:'3'}));
    state.revision++; publish();
    const strip = page.locator('.auto-hand__cards');
    await expect(strip.locator('[data-auto-card]')).toHaveCount(15);
    await strip.evaluate(el => {el.scrollLeft = 300;});
    const anchor = await strip.evaluate(el => {
      const card = [...el.querySelectorAll<HTMLElement>('[data-auto-card]')].find(c => c.getBoundingClientRect().bottom > el.getBoundingClientRect().top)!;
      return {id:card.dataset.autoCard, y:card.getBoundingClientRect().top};
    });
    state.players[0].hand.shift(); state.revision++; publish();
    await expect(strip.locator('[data-auto-card]')).toHaveCount(14);
    expect(Math.abs((await strip.locator(`[data-auto-card="${anchor.id}"]`).boundingBox())!.y - anchor.y)).toBeLessThanOrEqual(1);
    await page.locator('[data-hand-arrange]').tap();
    await strip.locator('[data-auto-card]').nth(4).tap();
    await page.locator('[data-hand-shift="1"]').tap();
    for (const [width,height] of [[390,844],[740,360]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(page.locator(".auto-battle")).toHaveAttribute("data-mobile-layout", width > height ? "landscape" : "portrait");
      const button = await page.locator('[data-hand-arrange]').boundingBox();
      expect(button!.height).toBeGreaterThanOrEqual(44);
      const card = await strip.locator('[data-auto-card]').first().boundingBox();
      expect(card!.height).toBeGreaterThanOrEqual(44);
      expect(card!.y+card!.height).toBeLessThanOrEqual(height+1);
      await page.screenshot({path:`/tmp/tcg-hand-touch-${width}.png`});
    }
    expect(commands).toHaveLength(0); expect(errors).toEqual([]);
  });
});

test('atelier table renders live cards over the shared artwork', async ({ page }) => {
  const {state,publish,errors} = await flowTable(page);
  state.players[0].nickname = '夜行'; state.players[1].nickname = '电脑 · 策略';
  state.players[0].health=6; state.players[1].health=5; state.game.turnNumber=4;
  state.players[0].hand = Array.from({length:6},(_,i)=>({instanceId:`art-hand-${i}`,definitionId:['hand_basic_001','hand_basic_002','hand_basic_003'][i%3],suit:'红桃',rank:['5','6','A'][i%3]}));
  state.game.legalHandCardIds=state.players[0].hand.map((c:any)=>c.instanceId);
  state.players[0].handCount=6; state.players[1].handCount=5;
  state.game.legalActions.push(...state.players[0].hand.map((c:any)=>({type:'hand:play',payload:{instanceId:c.instanceId},interaction:{quickPlay:true}})));
  state.players.forEach((p:any)=>{p.characterSlots[2]={...p.characterSlots[0],instanceId:`art-third-${p.id}`};});
  state.revision++;publish();
  await expect(page.locator('.auto-hand__cards .auto-card')).toHaveCount(6);

  await expect(page.locator('#auto-attention-toast')).toBeHidden();
  for(const [width,height] of [[1920,1080],[1366,768],[1100,700],[390,844]]) {
    await page.setViewportSize({width,height});
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await expect.poll(()=>page.locator('.auto-slot img, .auto-hand__cards img').evaluateAll(imgs=>imgs.every(img=>(img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth>0))).toBe(true);
    await expect(page.locator('.auto-battle')).toHaveCSS('background-image', width>=1100 ? /compass-table/ : /slate-table/);
    if(width>=1100) {
      const card = await page.locator('.is-self .auto-slot .auto-card').first().boundingBox();
      const body = await page.locator('.is-self .auto-body-card .auto-card').boundingBox();
      const meter = await page.locator('.is-self .auto-health-counter').boundingBox();
      expect(card!.width/card!.height).toBeCloseTo(.623,2);
      expect(body!.height).toBeGreaterThanOrEqual(125);
      expect(body!.width/body!.height).toBeCloseTo(.623,2);
      expect(meter!.width).toBeCloseTo(body!.width,0);
      for(const region of ['opponent','lower']) {
        const bodyBox=await page.locator(`[data-auto-region="${region}"] .auto-body-card .auto-card`).boundingBox();
        const healthBox=await page.locator(`[data-auto-region="${region}"] .auto-health-counter`).boundingBox();
        const energyBox=await page.locator(`[data-auto-region="${region}"] .auto-progress-counter`).boundingBox();
        expect(healthBox!.y).toBeGreaterThanOrEqual(bodyBox!.y+bodyBox!.height);
        expect(energyBox!.y).toBeGreaterThanOrEqual(healthBox!.y+healthBox!.height);
        expect(healthBox!.x).toBeCloseTo(bodyBox!.x,0);
      }
      const opponentBody=await page.locator('[data-auto-region="opponent"] .auto-body-card .auto-card').boundingBox();
      const opponentCard=await page.locator('[data-auto-region="opponent"] .auto-slot .auto-card').first().boundingBox();
      const divider=await page.locator('.auto-table-event').boundingBox();
      expect(opponentCard!.y+opponentCard!.height).toBeLessThanOrEqual(divider!.y);
      expect(card!.y).toBeGreaterThanOrEqual(divider!.y+divider!.height);
      await expect(page.locator('.auto-hand__cards .auto-card > img').first()).toHaveCSS('object-fit','contain');
      const firstHand=page.locator('.auto-hand__cards .auto-card').first();
      const handBox=(await firstHand.boundingBox())!;
      expect(handBox.y+handBox.height).toBeLessThanOrEqual(height);
      await firstHand.hover();
      const preview=page.locator('#auto-hover-preview');
      await expect(preview).toBeVisible();
      await preview.locator('img').evaluate((img:HTMLImageElement)=>img.decode());
      const previewBox=(await preview.boundingBox())!;
      expect(previewBox.y+previewBox.height).toBeLessThanOrEqual(height);
      await page.mouse.move(0,0);
      expect(body!.x).toBeGreaterThan(card!.x+card!.width);
      expect(opponentBody!.x+opponentBody!.width).toBeLessThan(opponentCard!.x);
      expect(opponentBody!.y+opponentBody!.height).toBeGreaterThan(divider!.y+divider!.height/2);
      expect(body!.y).toBeLessThan(divider!.y+divider!.height/2);
      expect(opponentCard!.x-card!.x).toBeCloseTo(card!.width/2,0);
      for(const selector of ['.is-self .auto-body-card .auto-card','.is-self .auto-slot .auto-card']) {
        expect(await page.locator(selector).first().evaluate(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})).toBe(true);
      }
    }
    await page.screenshot({path:`/tmp/tcg-atelier-${width}.png`});
  }
  expect(errors).toEqual([]);
});

test('single target is preselected and inspection can close from backdrop without auto-skipping choices', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  const {state,commands,publish,ack}=await flowTable(page);
  await page.setViewportSize({width:390,height:844});
  state.game.legalActions=state.game.legalActions.filter((a:any)=>a.payload?.instanceId!=='target'||a.payload.targetSlotIndex===0);
  state.revision++;publish();
  await page.locator('[data-auto-card="target"]').click();
  await expect(page.locator('[data-auto-card="target-a"]')).toHaveClass(/is-selected/);
  expect(commands).toHaveLength(0);
  state.game.prompt={id:'inspect',kind:'character-skill',playerId:'p1',title:'查看结果',message:'已查看此牌。',selectableCards:[{instanceId:'inspected',definitionId:'hand_basic_001',kind:'hand'}],options:[{value:'done',label:'完成'}]};
  state.revision++;publish();
  const close=page.getByRole('button',{name:'完成查看，返回牌桌'});
  await expect(close).toBeVisible();
  await close.click({position:{x:5,y:5}});
  await expect.poll(()=>commands.length).toBe(1);
  expect(commands[0].payload).toMatchObject({promptId:'inspect',value:'done'});
  await ack();
  state.game.prompt.options=[{value:'done',label:'完成'},{value:'reveal',label:'明置'}];state.revision++;publish();
  await expect(close).toHaveCount(0);
});

test('mobile long prompt keeps confirmation footer reachable',async({page})=>{
 await page.setViewportSize({width:390,height:844});
 const {state,publish}=await flowTable(page);
 await page.setViewportSize({width:390,height:844});
 state.game.prompt={id:'long-inspection',kind:'character-skill',playerId:'p1',title:'查看结果',message:'查看卡牌后完成。'.repeat(40),selectableCards:[{instanceId:'view-card',definitionId:'hand_basic_001',kind:'hand'}],options:[{value:'done',label:'完成'}]};
 state.revision++;publish();
 const footer=page.locator('.auto-prompt-modal .auto-prompt__actions');
 await expect(footer).toBeVisible();
 expect(await footer.evaluate(el=>getComputedStyle(el).position)).toBe('sticky');
 const button=footer.getByRole('button',{name:'完成',exact:true});await expect(button).toBeInViewport();
 await page.screenshot({path:'/tmp/tcg-responsive-mobile.png'});
});

test('automatic phase deadline survives presence snapshots',async({page})=>{
 const {state,commands,publish}=await flowTable(page);
 await page.clock.install();
 state.game.phase='deployment';state.game.canAutoAdvancePhase=true;state.game.legalSkillInstanceIds=[];state.game.legalActions=[{type:'phase:advance'}];state.revision++;publish();
 await expect(page.locator('.auto-table-event')).toContainText('正在自动继续');
 await page.clock.runFor(150);
 state.players[1].connected=false;state.revision++;publish();
 await expect(page.locator('.auto-player.is-opponent')).toContainText('暂离');
 await page.clock.runFor(120);
 await expect.poll(()=>commands.length).toBe(1);
 expect(commands[0].type).toBe('phase:advance');
});

test('retired cards stay out of battlefield and appear in a dedicated picker',async({page})=>{
 const {state,publish,commands}=await flowTable(page);
 state.players[0].retired=Array.from({length:8},(_,i)=>({instanceId:`retired-${i}`,definitionId:'char_001_keke_assassin',kind:'character',ownerId:'p1'}));state.revision++;publish();
 for(const [width,height] of [[1366,768],[390,844]]){
  await page.setViewportSize({width,height});
  await expect(page.locator('.auto-player [data-zone="retired"]')).toHaveCount(0);
  await page.locator('[data-retired-owner="p1"]').click();
  const dialog=page.getByRole('dialog',{name:'退场区',exact:true});await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-zone="retired"]')).toHaveCount(8);
  const box=await dialog.locator('section').boundingBox();expect(box!.y).toBeGreaterThanOrEqual(0);expect(box!.y+box!.height).toBeLessThanOrEqual(height);
  await dialog.getByRole('button',{name:'返回牌桌'}).click();await expect(dialog).toHaveCount(0);
 }
 state.game.prompt={id:'recover',kind:'character-skill',playerId:'p1',title:'退场回收',message:'选择1张',min:1,max:1,cardInstanceIds:['retired-0'],selectableCards:[state.players[0].retired[0]]};state.revision++;publish();
 await expect(page.locator('[data-prompt-card="retired-0"]')).toBeVisible();
 await page.locator('[data-prompt-card="retired-0"]').click();await expect(page.locator('[data-submit-prompt-selection]')).toBeEnabled();expect(commands).toHaveLength(0);
});

test('public plays remain readable, deduplicate and expose card details without moving the field', async ({ page }) => {
  const { state, publish, errors } = await flowTable(page);
  const before = await page.locator('.auto-player.is-self').boundingBox();
  state.revision++;
  state.game.stack = [{ kind:'hand', id:'attack', definitionId:'hand_basic_001', sourcePlayerId:'p2', targetPlayerId:'p1' }];
  state.game.prompt = { id:'incoming', kind:'response', playerId:'p1', title:'响应出刀', message:'请响应', options:[{value:'pass', label:'放弃'}] };
  state.game.recentEvents = [{ id:'play-1', type:'card_used', sourcePlayerId:'p2', targetPlayerId:'p1', cardDefinitionId:'hand_basic_001' }];
  publish();
  await expect(page.locator('.auto-table-event')).toContainText('【出刀】');
  await expect(page.locator('[data-play-event]')).toHaveCount(1);
  publish();
  await expect(page.locator('[data-play-event]')).toHaveCount(1);
  const after = await page.locator('.auto-player.is-self').boundingBox();
  expect(after!.y).toBeCloseTo(before!.y, 0);
  state.revision++;
  state.game.stack = []; delete state.game.prompt;
  state.game.recentEvents.push({id:'play-2', type:'card_responded', sourcePlayerId:'p1', targetPlayerId:'p2', cardDefinitionId:'hand_basic_002', virtual:true}, {id:'result',type:'strike_dodged',sourcePlayerId:'p2',targetPlayerId:'p1'});
  publish();
  await expect(page.locator('[data-play-event]')).toHaveCount(2);
  const flight = page.locator('.table-flight[data-event="card_responded"]');
  await expect(flight).toBeVisible();
  await expect(flight).toContainText('闪避');
  await expect(page.locator('#auto-battle-root[inert]')).toHaveCount(0);
  await page.locator('[data-play-event="play-2"]').click();
  await expect(flight).toHaveCount(0);
  publish();
  await expect(flight).toHaveCount(0);
  await expect(page.locator('.auto-explanation')).toContainText('视为打出【闪避】');
  await expect(page.locator('.auto-play-detail-art')).toBeVisible();
  await page.locator('.auto-explanation .auto-detail__close').click();
  for (const width of [1366,390]) {
    await page.setViewportSize({width,height:width===390?844:768});
    const bounds=await page.locator('.auto-recent-plays').boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({path:`/tmp/tcg-play-receipts-${width}.png`});
  }
  state.revision++; state.game.winnerId='p1'; publish();
  await expect(page.locator('.auto-result')).toBeVisible();
  state.revision++; delete state.game.winnerId; state.game.recentEvents=[]; publish();
  await expect(page.locator('[data-play-event]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('polished play history keeps three touch targets and readable details with reduced motion', async ({ page }) => {
  const { state, publish, errors } = await flowTable(page);
  await page.emulateMedia({ reducedMotion:'reduce' });
  state.revision++;
  state.game.recentEvents = [
    {id:'history-a',type:'card_used',sourcePlayerId:'p2',targetPlayerId:'p1',cardDefinitionId:'hand_basic_001'},
    {id:'history-b',type:'card_responded',sourcePlayerId:'p1',targetPlayerId:'p2',cardDefinitionId:'hand_basic_002'},
    {id:'history-c',type:'card_used',sourcePlayerId:'p2',targetPlayerId:'p2',cardDefinitionId:'hand_basic_003'},
  ];
  publish();
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:844});
    await expect(page.locator('[data-play-event]').first()).toHaveCSS("height", "44px");
    for (const button of await page.locator('[data-play-event]').all()) {
      const box=await button.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.x).toBeGreaterThanOrEqual(0);expect(box!.x+box!.width).toBeLessThanOrEqual(width);
      expect(await button.evaluate(el=>getComputedStyle(el).animationName)).toBe('none');
    }
    await page.locator('[data-play-event="history-c"]').click();
    await expect(page.locator('.auto-play-inspect')).toContainText('发动时机');
    await expect(page.locator('.auto-play-inspect')).toContainText('卡牌效果');
    await expect.poll(()=>page.locator('.auto-play-detail-art').evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth>0)).toBe(true);
    const modal=await page.locator('.auto-explanation article').boundingBox();
    expect(modal!.x).toBeGreaterThanOrEqual(0);expect(modal!.x+modal!.width).toBeLessThanOrEqual(width);
    await page.screenshot({path:`/tmp/tcg-play-polish-detail-${width}.png`});
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-play-event="history-c"]')).toBeFocused();
  }
  expect(errors).toEqual([]);
});

test('battle music loops independently and remembers volume and mute', async ({ page }) => {
  await page.addInitScript(() => {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function(...args) {
      (window as any).score = { loop: this.loop, duration: this.buffer?.duration };
      start.apply(this, args);
    };
  });
  const { state, publish, errors } = await flowTable(page);
  const open = page.locator('[data-music-open]');
  const toggle = page.locator('[data-music-enabled]');
  const volume = page.locator('[data-music-volume]');
  for (const width of [1366,390,320]) {
    await page.setViewportSize({width, height:844});
    await expect(open).toBeInViewport();
  }
  await open.click();
  await expect.poll(() => page.evaluate(() => (window as any).score?.loop)).toBe(true);
  expect(await page.evaluate(() => (window as any).score.duration)).toBeCloseTo(90,1);
  await volume.fill('38');
  await expect(page.locator('#battle-music output')).toHaveText('38%');
  await toggle.uncheck();
  await page.locator('#battle-music button').click();
  expect(await page.evaluate(() => localStorage.getItem('qunyou-battle-sound'))).toBeNull();
  state.revision++; publish();
  await page.reload();
  await open.click();
  await expect(toggle).not.toBeChecked();
  await expect(volume).toHaveValue('38');
  expect(await page.evaluate(() => (window as any).score)).toBeUndefined();
  expect(errors).toEqual([]);
});

test('combat cues follow confirmed targets, amounts, mute and event identity', async ({page}) => {
  await page.addInitScript(() => {
    const start = AudioBufferSourceNode.prototype.start;
    (window as any).combatAudio = [];
    AudioBufferSourceNode.prototype.start = function(...args) {
      if (!this.loop) (window as any).combatAudio.push(this.buffer?.duration);
      start.apply(this,args);
    };
  });
  const {state,publish,errors} = await flowTable(page);
  const samples = () => page.evaluate(() => (window as any).combatAudio as number[]);
  const fx = (kind:string,id:string) => page.locator(`[data-impact="${kind}"][data-owner="${id}"]`);
  await page.keyboard.press('Shift');
  const send = (...events:any[]) => {
    state.revision++;
    state.game.recentEvents.push(...events);
    publish();
  };
  const strike = {id:'attack',type:'card_used',cardDefinitionId:'hand_basic_001',sourcePlayerId:'p2',targetPlayerId:'p1'};
  send(strike);
  await expect(fx('strike','p1')).toBeVisible();
  await expect.poll(async () => (await samples()).length).toBe(1);
  send({id:'avoid',type:'strike_dodged',sourcePlayerId:'p1',targetPlayerId:'p2'});
  await expect(fx('dodge','p1')).toHaveText('闪避');
  await expect(page.locator('[data-impact=damage]')).toHaveCount(0);
  await expect(fx('dodge','p1')).toHaveCount(0);
  send();
  await page.setViewportSize({width:390,height:844});
  state.players[1].health -= 2;
  send({...strike,id:'return',sourcePlayerId:'p1',targetPlayerId:'p2'},
    {id:'hit',type:'damage_after',targetPlayerId:'p2',amount:2});
  await expect(fx('damage','p2')).toHaveText('−2');
  await expect(fx('damage','p2')).toBeInViewport();
  await expect(fx('damage','p2')).toHaveCount(0);
  await page.emulateMedia({reducedMotion:'reduce'});
  state.players[1].health++;
  send({id:'recover',type:'health_recovered',targetPlayerId:'p2',amount:1});
  await expect(fx('heal','p2')).toHaveText('+1');
  await expect(page.locator('.impact-spark')).toHaveCount(0);
  await expect.poll(async () => (await samples()).length).toBe(5);
  await page.locator('[data-auto-sound]').click();
  state.players[0].health--;
  send({id:'muted',type:'damage_after',targetPlayerId:'p1',amount:1});
  await expect(fx('damage','p1')).toHaveText('−1');
  await expect(fx('damage','p1')).toHaveCount(0);
  expect(await samples()).toHaveLength(5);
  expect(errors).toEqual([]);
});

test('combat arrows, payments, skill and damage cues follow public events once', async ({page}) => {
  const {state,publish,commands,errors} = await flowTable(page);
  await page.locator('[data-auto-card="strike"]').click();
  await expect(page.locator('[data-aim="attack"] line')).toHaveCount(1);
  await page.locator('[data-cancel-play]').click();
  await expect(page.locator('#auto-target-layer line')).toHaveCount(0);
  const send = (...events:any[]) => {
    state.game.recentEvents=events;
    state.revision++;publish();
  };
  const cost = {id:'paid',type:'character_rested',sourcePlayerId:'p1',targetPlayerId:'p1',costSlot:1};
  const skill = {id:'skill',type:'skill_used',sourcePlayerId:'p1',characterDefinitionId:'char_001_keke_assassin'};
  send(cost,skill);
  await expect(page.locator('.combat-payment')).toBeVisible();
  await expect(page.locator('[data-cue=character_rested]')).toContainText('角色牌堆');
  await expect(page.locator('[data-cue=skill_used]')).toContainText('暗杀');
  send(cost,skill);
  await expect(page.locator('.combat-caption')).toHaveCount(0);
  await page.emulateMedia({reducedMotion:'reduce'});
  send({...cost,id:'retired',type:'character_retired'});
  await expect(page.locator('[data-cue=character_retired]')).toContainText('退场区');
  await expect(page.locator('.combat-payment')).toHaveCount(0);
  send({id:'reduce',type:'damage_prevented',targetPlayerId:'p2',amount:1},
    {id:'bonus',type:'damage_after',targetPlayerId:'p2',sourcePlayerId:'p1',amount:2,damageBonus:2});
  await expect(page.locator('[data-cue=damage_prevented]')).toContainText('防止 1 点伤害');
  await expect(page.locator('[data-cue=damage_after]')).toContainText('实际造成 2 点伤害');
  send({id:'enemy',type:'character_rested',sourcePlayerId:'p1',targetPlayerId:'p2',effectSlot:1});
  await expect(page.locator('#combat-resolution [data-aim=skill]')).toBeVisible();
  expect(commands).toHaveLength(0);
  expect(errors).toEqual([]);
});
