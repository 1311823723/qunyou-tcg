/** Timing only: never invents actions or resolves optional decisions. */
type Action = {type:string;payload?:Record<string,unknown>};
export function automaticStep(game:{phase:string;canAutoAdvancePhase?:boolean;legalActions?:Action[];prompt?:{id:string;kind:string;playerId:string};currentPlayerId?:string;stack?:unknown[]},you:string){
 const actions=game.legalActions||[];
 if(actions.length!==1)return;
 const action=actions[0];
 if(game.prompt?.playerId===you&&game.prompt.kind==='response'&&action.type==='response:pass')return {key:`response:${game.prompt.id}`,type:'response:pass',delay:800};
 if(!game.prompt&&game.currentPlayerId===you&&!game.stack?.length&&game.canAutoAdvancePhase&&action.type==='phase:advance'&&['preparation','draw','deployment','discard','end'].includes(game.phase))return {key:`phase:${game.phase}`,type:'phase:advance',delay:game.phase==='draw'?400:250};
}
export function computerStepDelay(actions:Action[],mode?:string){
 if(mode!=='strategy')return 150;
 if(actions.length===1&&actions[0].type==='phase:advance')return 150;
 if(actions.length===1&&actions[0].type==='response:pass')return 250;
 return 550;
}
