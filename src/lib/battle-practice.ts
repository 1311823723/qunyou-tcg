export const practiceDecks = { attack: "deck_aggro_001", defense: "deck_defense_001" } as const;
export const practiceCards = { role: "char_015_weixiaokele_lobbyist", strike: "hand_basic_001", dodge: "hand_basic_002" } as const;
export type PracticeStep = "card-drill" | "drill-result" | "strengthen" | "strike" | "attack-result" | "defend" | "defense-result";

export const lessons = [
  { id: "turn", name: "打一整个回合", goal: "先响应对手，再从准备到结束，完成出刀、急救、布阵和弃牌。", card: practiceCards.strike },
  { id: "actions", name: "使用行动牌", goal: "用【摸鱼】补充手牌，再用【临时布阵】调动角色。", card: "hand_trick_001" },
  { id: "roles", name: "角色的费用与时机", goal: "依次发动说客和忍者，体验休整与退场两种费用。", card: practiceCards.role },
  { id: "body", name: "本体与 Mega 进化", goal: "触发本体特性，完成 Mega 进化，再打出本回合第三张【出刀】。", card: "body_aggro_001" },
  { id: "duel", name: "毕业对决", goal: "使用上头组，在完整对局中战胜不落组策略电脑。", card: "body_aggro_001" },
] as const;
export type LessonId = typeof lessons[number]["id"];
export function lessonById(id: unknown) { return lessons.find(lesson => lesson.id === id); }
export function nextLesson(id: LessonId) { return lessons[lessons.findIndex(lesson => lesson.id === id) + 1]; }

type Drill = { type: string; card?: string; title: string; hint: string };
export const drills: Record<Exclude<LessonId, "duel">, Drill[]> = {
  turn: [
    {type:"response:play", card:practiceCards.dodge, title:"先接住对手的进攻", hint:"这是对手的出牌阶段。点击【闪避】并确认响应，随后开始你的回合。"},
    {type:"phase:advance", title:"准备阶段", hint:"现在轮到你。点击阶段按钮进入摸牌阶段。"},
    {type:"phase:advance", title:"摸牌阶段", hint:"两张手牌已经入手。查看手牌，再进入出牌阶段。"},
    {type:"hand:play", card:practiceCards.strike, title:"出刀", hint:"选择手里的【出刀】，向对方本体发动攻击。"},
    {type:"hand:play", card:"hand_basic_003", title:"回复体力", hint:"你的本体已有损伤。打出【急救】，留意体力变化。"},
    {type:"phase:advance", title:"完成出牌", hint:"结束出牌，进入布阵阶段。"},
    {type:"character:reveal", title:"布阵阶段", hint:"角色已暗置上阵。点击一张己方暗置角色，再选择明置。"},
    {type:"phase:advance", title:"检查手牌上限", hint:"完成布阵，进入弃牌阶段。"},
    {type:"choice:submit", title:"弃牌阶段", hint:"按牌桌显示的数量点选手牌，再确认弃牌。"},
    {type:"phase:advance", title:"完成弃牌", hint:"手牌已符合上限，推进到结束阶段。"},
    {type:"phase:advance", title:"交出回合", hint:"再推进一次，将行动权交给对手。"},
  ],
  actions: [
    {type:"hand:play", card:"hand_trick_001", title:"补充手牌", hint:"你手里有两种行动牌。先选择【摸鱼】，查看牌面并确认打出。"},
    {type:"hand:play", card:"hand_trick_006", title:"调动阵容", hint:"观察摸牌后的手牌数。现在打出【临时布阵】，看看阵地里多了什么。"},
  ],
  roles: [
    {type:"skill:activate", card:practiceCards.role, title:"出牌阶段发动 · 休整", hint:"点击说客，查看技能费用和时机。发动时选择说客自身支付休整费用，留住忍者。"},
    {type:"hand:play", card:practiceCards.strike, title:"制造发动时机", hint:"说客已强化下一击。忍者的发动时机是使用【出刀】时，现在打出【出刀】。"},
    {type:"skill:activate", card:"char_006_weixiaokele_ninja", title:"出刀时发动 · 退场", hint:"攻击尚未结算。在己方阵地点击忍者，确认退场自身发动技能，再观察攻击结果。"},
  ],
  body: [
    {type:"hand:play", card:practiceCards.strike, title:"触发本体特性", hint:"这是一段接近进化的中盘。本体距离 Mega 只差一点进度。查看己方本体牌面，再使用第一张【出刀】。"},
    {type:"hand:play", card:practiceCards.strike, title:"查看进化后的本体", hint:"首次伤害触发了本体摸牌，进度已满并翻面。点击本体可查看背面，再打出本回合第二张【出刀】。"},
    {type:"hand:play", card:practiceCards.strike, title:"使用 Mega 增加的次数", hint:"正面特性允许每回合出两刀。现在点击第三张【出刀】，体验进化后的次数提升。"},
  ],
};
export function lessonDrill(id: LessonId | undefined, index?: number) {
  return id && id !== "duel" ? drills[id]?.[index ?? 0] : undefined;
}
