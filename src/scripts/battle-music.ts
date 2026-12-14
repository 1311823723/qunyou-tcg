// Separate from notification sounds so muting the score never silences a turn cue.
export function battleMusic() {
  const key = "qunyou-battle-music-v1";
  const dialog = document.querySelector<HTMLDialogElement>("#battle-music")!;
  const open = document.querySelector<HTMLButtonElement>("[data-music-open]")!;
  const toggle = dialog.querySelector<HTMLInputElement>("[data-music-enabled]")!;
  const volume = dialog.querySelector<HTMLInputElement>("[data-music-volume]")!;
  const label = dialog.querySelector("output")!;
  const status = dialog.querySelector<HTMLElement>("[role=status]")!;
  try {
    const stored = JSON.parse(localStorage.getItem(key) || "null");
    if (typeof stored?.enabled === "boolean") toggle.checked = stored.enabled;
    if (Number.isFinite(stored?.volume)) volume.valueAsNumber = stored.volume;
  } catch { /* Private browsing can disable storage. */ }

  let active = false;
  let unlocked = false;
  let ctx: AudioContext | undefined;
  let gain: GainNode | undefined;
  let source: AudioBufferSourceNode | undefined;
  let loading = false;
  const audible = () => active && !document.hidden && toggle.checked && volume.valueAsNumber > 0;
  function mix() {
    const on = toggle.checked && volume.valueAsNumber > 0;
    label.value = volume.value + "%";
    open.textContent = on ? "♫" : "♪×";
    open.title = on ? "对战音乐 · " + label.value : "对战音乐已静音";
    if (!ctx || !gain) return;
    gain.gain.setTargetAtTime(audible() ? volume.valueAsNumber / 100 : 0, ctx.currentTime, .08);
  }
  async function sync() {
    mix();
    if (!audible() || !unlocked || loading) return;
    if (source && ctx?.state === "running") return;
    loading = true;
    try {
      ctx ??= new AudioContext();
      if (ctx.state !== "running") await ctx.resume();
      if (!source && audible()) {
        status.textContent = "正在加载音乐…";
        const response = await fetch("/audio/prelude.mp3");
        if (!response.ok) throw new Error("Music unavailable");
        const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
        gain = ctx.createGain();
        gain.gain.value = 0;
        gain.connect(ctx.destination);
        source = ctx.createBufferSource();
        source.buffer = buffer;
        source.loop = true;
        source.connect(gain);
        source.start();
        mix();
      }
      status.textContent = "";
    } catch {
      status.textContent = "音乐暂时无法播放，点击牌桌重试。";
      unlocked = false;
    } finally { loading = false; }
  }
  function gesture() {
    unlocked = true;
    if (active && (!source || ctx?.state !== "running")) void sync();
  }
  function update() {
    try { localStorage.setItem(key, JSON.stringify({enabled:toggle.checked, volume:volume.valueAsNumber})); } catch {}
    void sync();
  }
  toggle.addEventListener("change", update);
  volume.addEventListener("input", update);
  open.addEventListener("click", () => dialog.showModal());
  document.addEventListener("click", gesture);
  document.addEventListener("keydown", gesture);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) void ctx?.suspend().catch(() => {});
    else void sync();
  });
  window.addEventListener("pagehide", () => { void ctx?.suspend().catch(() => {}); });
  window.addEventListener("pageshow", () => void sync());
  mix();
  return (playing: boolean) => {
    if (active === playing) return;
    active = playing;
    void sync();
  };
}
