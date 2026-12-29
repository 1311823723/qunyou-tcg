import { test, expect, type WebSocketRoute } from '@playwright/test';

for (const viewport of [{width:1366,height:768},{width:390,height:844}]) {
  test(`人机入口、限定预组和电脑状态 ${viewport.width}`,async({page})=>{
    await page.setViewportSize(viewport);
    await page.addInitScript(()=>localStorage.setItem('qunyou-battle-profile-v1',JSON.stringify({nickname:'人机测试'})));
    const errors:string[]=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
    await page.route('**/auto/capabilities',route=>route.fulfill({json:{botEnabled:true,strategyEnabled:true}}));
    await page.route('**/lobby',route=>route.fulfill({json:{rooms:[]}}));
    let creation:any;
    await page.route('**/auto/rooms',route=>{creation=route.request().postDataJSON();return route.fulfill({json:{roomCode:'BOTEST',mode:'auto'}});});
    await page.route('**/auto/rooms/BOTEST/join',route=>route.fulfill({json:{ok:true,playerId:'p1'}}));
    let channel:WebSocketRoute|undefined;
    const commands:any[]=[];
    const player=(id:string)=>({id,nickname:id==='p1'?'人机测试':'电脑 · 策略',controller:id==='p2'?'bot':'human',deckId:'deck_aggro_001',ready:id==='p2',connected:true,health:7,maxHealth:7,hand:[],handCount:0,characterSlots:id==='p1'?[{instanceId:'role-ready',definitionId:'char_001_keke_assassin',kind:'character',ownerId:'p1',faceDown:false},{instanceId:'role-blocked',definitionId:'char_015_weixiaokele_lobbyist',kind:'character',ownerId:'p1',faceDown:false},null,null]:[null,null,null,null],retired:[],markers:[],characterDeckCount:14,body:{instanceId:`body-${id}`,definitionId:'body_aggro_001'},bodyState:{progress:0,progressMax:5,flipped:false,extraFormUsed:false,trackedCharacterInstanceIds:[]}});
    const state:any={mode:'auto',roomCode:'BOTEST',you:'p1',revision:0,players:[player('p1')],game:{started:false,currentPlayerId:'p2',firstPlayerId:'p2',turnNumber:1,phase:'play',handDeckCount:44,handDiscard:[],resolving:[],stack:[],deployedThisPhase:0,recentEvents:[],legalHandCardIds:[],legalSkillInstanceIds:[],canAutoAdvancePhase:false,legalActions:[],legalBodyActionPlayerIds:[],skillCostRestReductionByCharacterId:{},logs:[]}};
    const publish=()=>channel!.send(JSON.stringify({type:'snapshot',snapshot:state}));
    await page.routeWebSocket('**/auto/rooms/BOTEST/connect?*',socket=>{
      channel=socket;
      socket.onMessage(message=>{
        const command=JSON.parse(String(message));commands.push(command);
        if(command.type==='player:selectDeck')state.players[0].deckId=command.payload.deckId;
        if(command.type==='bot:selectDeck')state.players[1].deckId=command.payload.deckId;
        if(command.type==='player:ready'){state.players[0].ready=true;state.game.started=true;state.bot.status='thinking';}
        state.revision++;
        socket.send(JSON.stringify({type:'actionAck',actionId:command.actionId,revision:state.revision}));publish();
      });
    });
    await page.goto('/play');
    await page.addStyleTag({content:'astro-dev-toolbar{display:none!important}'});
    await page.locator('#battle-create-room').click();
    await expect(page.locator('#auto-opponent-type')).toHaveCount(0);
    await page.screenshot({path:`/tmp/tcg-mode-${viewport.width}.png`,animations:'disabled'});
    await page.locator('[data-create-mode=auto]').click();
    await expect(page).toHaveURL(/\/play\/auto\/room\?code=BOTEST/);
    expect(creation.botMode).toBeUndefined();expect(creation.opponentType).toBeUndefined();
    await expect.poll(()=>Boolean(channel)).toBe(true);publish();
    await page.addStyleTag({content:'astro-dev-toolbar{display:none!important}'});
    await expect(page.getByRole('heading',{name:'自动对战准备室'})).toBeVisible();
    await page.route('**/auto/rooms/BOTEST/bot',route=>{
      const body=route.request().postDataJSON();expect(body.botMode).toBe('strategy');
      state.bot={mode:'strategy',status:'idle'};state.players.push({...player('p2'),deckId:body.botDeckId});state.players[0].deckId=body.deckId;state.revision++;publish();
      return route.fulfill({json:{ok:true}});
    });
    await page.locator('[data-add-computer]').click();
    await expect(page.locator('[data-computer-confirm]')).toBeEnabled();
    await expect(page.locator('#computer-human-deck option:checked')).toContainText('微笑尅乐');
    await expect(page.locator('#computer-bot-deck option:checked')).toContainText('搞莫子');
    await page.screenshot({path:`/tmp/tcg-add-computer-${viewport.width}.png`,animations:'disabled'});
    await page.locator('[data-computer-confirm]').click();
    await expect(page.getByRole('heading',{name:'人机对战准备室'})).toBeVisible();
    await expect(page.locator('#auto-deck-select option')).toHaveCount(8);
    await expect(page.locator('#auto-bot-deck-select option')).toHaveCount(8);
    await expect(page.locator('[data-auto-custom-editor]')).toHaveCount(0);
    await page.locator('#auto-deck-select').selectOption('deck_defense_001');
    await expect.poll(()=>commands.at(-1)?.type).toBe('player:selectDeck');
    await expect(page.locator('#auto-bot-deck-select')).toHaveValue('deck_defense_001');
    await page.locator('#auto-bot-deck-select').selectOption('deck_aggro_001');
    await expect.poll(()=>commands.at(-1)?.type).toBe('bot:selectDeck');
    await page.screenshot({path:`/tmp/tcg-bot-lobby-${viewport.width}.png`});
    await page.locator('[data-auto-command=ready]').click();
    await expect(page.locator('#auto-battle-app')).toHaveAttribute('data-phase','game');
    await expect(page.locator('.auto-table-event')).toContainText('电脑正在选择行动');
    state.bot.status='fallback';state.revision++;publish();
    await expect(page.locator('.auto-table-event')).toContainText('策略接管');
    await expect(page.locator('.auto-player.is-opponent')).not.toContainText('暂离');
    await expect(page).toHaveTitle(/自动对战/);
    await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);
    expect(overflow).toBe(false);
    state.game.currentPlayerId='p1';state.game.legalSkillInstanceIds=['role-ready'];state.game.skillBlockers={'role-blocked':{code:'cost',message:'需要休整角色支付费用'}};state.game.legalActions=[{type:'phase:advance'},{type:'skill:activate',payload:{instanceId:'role-ready'}}];state.bot.status='idle';state.revision++;publish();
    await expect(page.locator('.auto-table-event')).toHaveAttribute('data-attention','ready');
    await expect(page.locator('.auto-table-event')).toContainText('轮到你行动');
    await expect(page.locator('#auto-attention-toast')).toBeVisible();
    await expect(page.locator('.auto-card__availability.is-ready')).toHaveText('◆ 可发动');
    await expect(page.locator('.auto-card__availability.is-blocked')).toHaveText('— 费用不足');
    const badgeColors=await page.locator('.auto-card__availability').evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).backgroundColor));expect(new Set(badgeColors).size).toBe(2);
    await page.locator('[data-auto-sound]').click();
    await expect(page.locator('[data-auto-sound]')).toHaveAttribute('aria-pressed','false');
    await page.screenshot({path:`/tmp/tcg-bot-game-${viewport.width}.png`,animations:'disabled'});
    expect(errors).toEqual([]);
  });
}

test('服务关闭时人机不可选，经典创建不带电脑参数',async({page})=>{
  await page.addInitScript(()=>localStorage.setItem('qunyou-battle-profile-v1',JSON.stringify({nickname:'模式检查'})));
  await page.route('**/auto/capabilities',route=>route.fulfill({json:{botEnabled:false}}));
  let body:any;
  await page.route('**/rooms',route=>{body=route.request().postDataJSON();return route.fulfill({status:503,json:{error:'测试到此为止'}});});
  await page.goto('/play');await page.locator('#battle-create-room').click();
  await expect(page.locator('#auto-opponent-type')).toHaveCount(0);
  await page.locator('[data-create-mode=classic]').click();
  await expect.poll(()=>Boolean(body)).toBe(true);expect(body.opponentType).toBeUndefined();expect(body.botDeckId).toBeUndefined();
});

test('模式入口只选择规则，不提前选择真人或电脑',async({page})=>{
 await page.addInitScript(()=>localStorage.setItem('qunyou-battle-profile-v1',JSON.stringify({nickname:'入口检查'})));
 await page.goto('/play');await page.locator('#battle-create-room').click();
 await expect(page.getByRole('heading',{name:'先选一种玩法'})).toBeVisible();
 await expect(page.locator('#auto-opponent-type')).toHaveCount(0);
 await expect(page.locator('[data-create-mode=auto]')).toContainText('准备室添加电脑');
 await expect(page.locator('[data-create-mode=classic]')).toContainText('仅支持真人');
});
