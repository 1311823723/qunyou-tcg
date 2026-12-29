import { test } from "node:test";
import assert from "node:assert/strict";
import { roomRuntime } from "./fixtures/auto-room-runtime.mjs";

test("练习双方使用正式技能、伤害与响应，重试并换入独立自由局", async () => {
  const runtime = await roomRuntime();
  runtime.room.env.BATTLE_LOBBY = { getByName: () => ({ async upsertRoom() {} }) };
  runtime.state.bot = { mode: "strategy", matchId: "practice", requests: 0, status: "idle" };
  runtime.opponent.controller = "bot";
  const assertBodies = () => assert.deepEqual(
    runtime.state.players.map(p => p.body.definitionId), ["body_aggro_001", "body_defense_001"]
  );
  runtime.room.startPractice(false);
  assertBodies();
  const choose = choice => runtime.command("p1", "practice:choose", { choice });
  await assert.rejects(choose("free"));
  await assert.rejects(choose("strengthen"));
  await runtime.activate(0, "p1", [1]);
  const clips = runtime.room.snapshotFor("p1").tutorialEvents;
  assert.equal(clips.find(e => e.type === "character_rested").costSlot, 1);
  assert.equal(clips.find(e => e.type === "skill_used").characterDefinitionId, "char_015_weixiaokele_lobbyist");
  await runtime.command("p1", "hand:play", { instanceId: runtime.owner.hand[0].instanceId });
  assert.equal(runtime.opponent.health, runtime.opponent.maxHealth - 2);
  assert.equal(runtime.room.snapshotFor("p1").tutorialEvents.find(e => e.type === "damage_after").damageBonus, 1);
  await choose("switch");
  assertBodies();
  await runtime.pass();
  assert.equal(runtime.owner.health, runtime.owner.maxHealth - 1);
  await choose("retry");
  assertBodies();
  await runtime.command("p1", "response:play", { instanceId: runtime.owner.hand[0].instanceId });
  assert.equal(runtime.owner.health, runtime.owner.maxHealth);
  await choose("free");
  assert.equal(runtime.state.practice, undefined);
  assertBodies();
  assert.equal(runtime.owner.hand.length, 5);
  assert.equal(runtime.state.phase, "preparation");
  await assert.rejects(choose("retry"));
});

test("课程逐级结算；失败只允许重试，毕业关按真实胜方判定", async () => {
  const r = await roomRuntime();
  r.room.env.BATTLE_LOBBY = { getByName: () => ({ async upsertRoom() {} }) };
  r.state.bot = { mode: "strategy", matchId: "course", requests: 0, status: "idle" };
  r.opponent.controller = "bot";
  const next = () => r.command("p1", "lesson:continue");
  const retry = () => r.command("p1", "lesson:continue", { retry: true });
  const play = (id, type = "hand:play") => r.command("p1", type, { instanceId: r.owner.hand.find(card => card.definitionId === id).instanceId });
  const phase = () => r.command("p1", "phase:advance");
  r.room.startLesson("turn");
  await assert.rejects(next());
  await play("hand_basic_002", "response:play");
  assert.equal(r.state.phase, "preparation");
  const playback = r.room.snapshotFor("p1").tutorialEvents.map(event => event.type);
  assert.ok(playback.includes("card_responded"));
  assert.ok(playback.indexOf("strike_dodged") > playback.indexOf("card_responded"));
  await phase(); await phase();
  await play("hand_basic_001");
  await play("hand_basic_003");
  assert.equal(r.owner.health, 4);
  await phase();
  await r.command("p1","character:reveal",{slotIndex:0});
  await phase();
  assert.equal(r.state.prompt.kind,"discard");
  await r.choose({cardInstanceIds:r.owner.hand.slice(0,r.state.prompt.min).map(card=>card.instanceId)});
  await phase(); await phase();
  assert.equal(r.state.currentPlayerId,"p2");
  await next();
  await play("hand_trick_001"); await play("hand_trick_006");
  assert.ok(r.owner.characterSlots[0]);
  await next();
  await assert.rejects(r.activate(0,"p1",[1]));
  await r.activate(0,"p1",[0]);
  await play("hand_basic_001");
  await r.activate(1,"p1");
  assert.equal(r.opponent.health,5);
  await next();
  await play("hand_basic_001");
  assert.ok(r.owner.bodyState.flipped);
  await play("hand_basic_001");
  await play("hand_basic_001");
  await next();
  assert.equal(r.state.lesson, "duel");
  assert.equal(r.state.practice, undefined);
  assert.equal(r.owner.hand.length, 5);
  assert.equal(r.room.snapshotFor("p1").lessonOutcome, undefined);
  await assert.rejects(next());
  for (const loser of ["p1", "p2"]) {
    // Enter an ordinary dying response and let the real rule handler declare the winner.
    r.state.players.find(p => p.id === loser).health = 0;
    r.state.prompt = { id: "last-aid", kind: "dying", playerId: loser, options: [{ value: "pass", label: "放弃" }] };
    await r.room.commitAction(r.state.players.find(p => p.id === loser), {
      type: "choice:submit", actionId: crypto.randomUUID(), baseRevision: r.state.revision,
      payload: { promptId: "last-aid", value: "pass" },
    });
    assert.equal(r.room.snapshotFor("p1").lessonOutcome, loser === "p1" ? "failed" : "cleared");
    if (loser === "p1") {
      await retry();
      assert.equal(r.state.winnerId, undefined);
      assert.equal(r.owner.health, r.owner.maxHealth);
    }
  }
});

test("毕业关从正式起手完整打到胜负", async () => {
  const { bot } = await import("./fixtures/bot-runtime.mjs");
  const r = await roomRuntime();
  r.opponent.controller = "bot";
  r.state.bot = { mode: "strategy", matchId: "duel", requests: 0, status: "idle" };
  let seed = 42;
  r.room.randomIndex = size => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % size; };
  r.room.startLesson("duel");
  const playedBy = new Set();
  let moves = 0;
  while (!r.state.winnerId && ++moves < 2500) {
    const actor = r.state.prompt?.playerId || r.state.currentPlayerId;
    const view = r.room.snapshotFor(actor);
    assert.equal(view.lessonOutcome, undefined);
    const choices = bot.fallbackChoices(bot.buildBotDecision(view, "duel", String(moves)));
    let applied = false;
    for (const choice of choices) {
      try {
        await r.room.commitAction(r.state.players.find(player => player.id === actor), {
          ...choice, actionId: crypto.randomUUID(), baseRevision: r.state.revision,
        });
        for (const event of r.room.snapshotFor("p1").tutorialEvents ?? []) {
          if (event.type === "card_used") playedBy.add(event.sourcePlayerId);
        }
        assert.equal(r.room.snapshotFor("p2").tutorialEvents, undefined);
        applied = true; break;
      } catch { /* The normal strategy also tries the next legal choice. */ }
    }
    assert.ok(applied, "毕业关有可执行的合法动作");
  }
  assert.deepEqual(playedBy, new Set(["p1", "p2"]));
  assert.ok(r.state.winnerId);
  assert.equal(r.room.snapshotFor("p1").lessonOutcome, r.state.winnerId === "p1" ? "cleared" : "failed");
});
