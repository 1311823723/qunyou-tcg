/** Timing only: never invents actions or resolves optional decisions. */
type Action = {type:string;payload?:Record<string,unknown>};
export function automaticStep(game:{phase:string;canAutoAdvancePhase?:boolean;legalActions?:Action[];prompt?:{id:string;kind:string;playerId:string};currentPlayerId?:string;stack?:unknown[]},you:string){
 const actions=game.legalActions||[];
 if(actions.length!==1)return;
 const action=actions[0];
 if(game.prompt?.playerId===you&&game.prompt.kind==='response'&&action.type==='response:pass')return {key:`response:${game.prompt.id}`,type:'response:pass',delay:800};
 if(!game.prompt&&game.currentPlayerId===you&&!game.stack?.length&&game.canAutoAdvancePhase&&action.type==='phase:advance'&&['preparation','draw','deployment','discard','end'].includes(game.phase))return {key:`phase:${game.phase}`,type:'phase:advance',delay:game.phase==='draw'?400:250};
}
export function computerStepDelay(actions: Action[], mode?: string, previous?: string) {
  // Phase bookkeeping is short. Leave time to read a card flight or a paid skill.
  const pause = previous === "skill_resolved" || previous === "skill_used" ? 1450
    : previous === "card_resolved" || previous === "card_used" ? 1100 : 0;
  const only = actions.length === 1 ? actions[0].type : undefined;
  if (only === "phase:advance") return Math.max(pause,350);
  if (only === "response:pass") return Math.max(pause,650);
  if (actions.some(action => action.type === "skill:activate")) return Math.max(pause,1400);
  if (actions.some(action => ["hand:play", "response:play", "body:activate"].includes(action.type))) return Math.max(pause,1150);
  return Math.max(pause,mode === "strategy" ? 850 : 650);
}
