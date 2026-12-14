// 牌局序曲 · D minor, 36 bars, 96 BPM. Render raw 32 kHz stereo PCM to stdout.
// node tools/battle/compose-prelude.mjs | ffmpeg -f s16le -ar 32000 -ac 2 -i - -b:a 128k public/audio/prelude.mp3
const rate = 32000, beat = 60 / 96, length = rate * 90;
const channels = [new Float32Array(length), new Float32Array(length)];
const { sin, exp, PI, sqrt, tanh } = Math;
let seed = 57;
function random() { seed = (1664525 * seed + 1013904223) >>> 0; return seed / 4294967296; }
function voice(start, seconds, gain, pan, sample) {
  const a = gain * sqrt((1-pan)/2), b = gain * sqrt((1+pan)/2);
  const offset = Math.round((start*beat + random()*.009)*rate);
  for (let i=0; i<seconds*rate; i++) {
    const t=i/rate, v=sample(t)*Math.min(1,(seconds-t)*40);
    const j=(offset+i)%length;
    channels[0][j]+=v*a;
    channels[1][j]+=v*b;
  }
}
const pitch = n => 2*PI*440*2**((n-69)/12);
function harp(at,n,gain,pan) {
  const w=pitch(n);
  voice(at,2.6,gain,pan,t=>(1-exp(-380*t))*(exp(-2.45*t)*sin(w*t)
    +exp(-4*t)*(.46*sin(w*2.001*t)+.21*sin(w*3.004*t))
    +exp(-12*t)*(.19*sin(w*5.01*t)+.12*sin(w*7.03*t))+.13*exp(-65*t)*(random()-.5)));
}
function strings(at,n,gain,pan) {
  const w=pitch(n);
  for(const d of [-.003,.003]) {
    const phase=random()*6.28;
    voice(at,3.4,gain,pan+d*95,t=>{
      const x=w*(1+d)*t+.13*sin(29*t+phase)+phase;
      return (1-exp(-3.7*t))*exp(-4*Math.max(0,t-2.28))*(.88+.12*sin(3*t+phase))*
        (sin(x)+.42*sin(2*x)+.24*sin(3*x)+.13*sin(4*x)+.075*sin(5*x)+.04*sin(7*x));
    });
  }
}
function flute(at,n,dur,gain) {
  const w=pitch(n);
  voice(at,dur*beat+.48,gain,.1,t=>{
    const x=w*t+.17*sin(32*t)*(1-exp(-4*t))+.45*exp(-26*t);
    return (1-exp(-23*t))*exp(-9*Math.max(0,t-dur*beat+.08))*(.88+.08*sin(31*t)+.04*sin(7*t))*
      (sin(x)+.18*sin(2*x)+.09*sin(3*x)+.013*(random()-.5));
  });
}
function drum(at,gain,f=63) {
  voice(at,.78,gain,-.08,t=>(1-exp(-550*t))*exp(-7*t)*
    (sin(2*PI*f*t+5*(1-exp(-40*t)))+.35*sin(2*PI*f*1.56*t)+.15*exp(-65*t)*(random()-.5)));
}
function shaker(at,gain) {
  let prev=0;
  voice(at,.16,gain,.48,t=>{const v=random()-.5, out=v-prev; prev=v; return out*exp(-35*t)*(1-exp(-240*t));});
}
// Bass, followed by four open chord tones.
const harmony={
 d:[38,50,57,62,65], b:[34,53,58,62,69], f:[41,53,60,65,69], c:[36,52,55,60,62],
 g:[31,50,55,58,65], a:[33,52,57,61,67], e:[33,52,57,60,64], s:[33,52,57,62,67]
};
const changes='dbga'+'dbfcgbsa'+'dbfcgbda'+'bfcdgbsa'+'dbfcgbsa';
// Each pair is a MIDI note and its length in eighths. Zero leaves space for the accompaniment.
const A=[
 [0,2,69,1,72,1,74,3,76,1],[77,3,76,1,74,2,69,2],[72,3,69,1,67,2,65,2],[67,4,0,2,64,1,67,1],
 [70,3,69,1,67,2,62,2],[65,2,69,2,74,3,72,1],[69,3,67,1,64,2,62,2],[61,4,0,4]
];
const B=[
 [77,4,74,2,72,2],[69,3,72,1,77,2,79,2],[76,4,72,3,67,1],[69,6,0,2],
 [70,2,74,2,79,3,77,1],[74,3,72,1,70,2,65,2],[67,2,69,1,72,1,74,4],[73,4,69,2,0,2]
];
for(let i=0;i<36;i++) {
  const at=i*4, [bass,...chord]=harmony[changes[i]], bridge=i>=20&&i<28, quiet=i<4||i===35;
  const pulse=quiet?.65:bridge?.85:1;
  chord.slice(0,3).forEach((n,j)=>strings(at,n,.042,[-.4,.32,.14][j]));
  strings(at,bass,.057,0);
  const pattern=bridge?[0,2,3,2,1,2,3,1]:i%2?[0,1,2,1,3,2,1,2]:[0,1,2,3,1,2,3,2];
  pattern.forEach((j,k)=>{
    if((quiet&&k%2===1)||k===7&&i%4===3)return;
    harp(at+k/2,chord[j]+(k===6&&i%2?12:0),[.22,.085,.15,.11][k%4]*pulse,k%2?.34:-.38);
  });
  harp(at,bass,.25,0);
  if(!quiet) {
    drum(at,.32); drum(at+2.5,.19,86);
    if(i%4===3) {drum(at+3,.15,110);drum(at+3.5,.12,125);}
    if(i>=12) drum(at+1.5,.105,125);
    for(let j=0;j<8;j++) shaker(at+j/2,(j%2?.04:.017)*pulse);
  }
  if(i<4) {harp(at+.5,[74,77,70,69][i],.16,.25);continue;}
  let cursor=at;
  const melody=bridge?B[i-20]:A[(i-4)%8];
  for(let j=0;j<melody.length;j+=2) {
    let n=melody[j],dur=melody[j+1]/2;
    if(n) {
      if(i===18)n=[74,72,69,65][j/2];
      if(i<12||i>=28)harp(cursor,n,.235,-.17);
      if(i>=12)flute(cursor,n,dur,bridge?.16:.125);
      if(i>=28&&j===0)harp(cursor,n-12,.13,.36);
    }
    cursor+=dur;
  }
  if(i%4===3)chord.slice(0,3).forEach((n,j)=>harp(at+2.5+j*.5,n+12,.11,.46));
}
// Periodic delay taps carry the final bar's room reflections across the loop boundary.
const output=Buffer.alloc(length*4);
channels.forEach((dry,side)=>{
  const wet=dry.slice();
  for(let j=0;j<32;j++){
    const delay=Math.round(rate*(.025+.015*j+.001*j*j+random()*.014));
    const source=channels[j%2?side:1-side], weight=.097*exp(-j*.083)*(j%3?1:-1);
    for(let k=0;k<length;k++)wet[k]+=source[(length+k-delay)%length]*weight;
  }
  for(let i=0;i<length;i++)output.writeInt16LE(Math.round(30000*tanh(1.62*wet[i])),4*i+side*2);
});
process.stdout.write(output);
