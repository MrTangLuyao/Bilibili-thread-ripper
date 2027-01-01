(async function runPlaybackStateTest(root) {
  "use strict";

  const video = document.querySelector("video");
  const errors = [], checks = [];
  const representation = (id, codecs, height) => ({ id, codecs, height,
    mimeType: "video/mp4", bandwidth: 2000000, width: height === 1080 ? 1920 : 1280,
    baseUrl: `https://upos-sz-mirrorali.bilivideo.com/${id}-${codecs}.m4s`,
    segment_base: { initialization: "0-99", index_range: "100-999" } });
  const playinfo = { data: { dash: { duration: 160,
    video: [representation(80, "avc1.640028", 1080), representation(80, "av01.0.08M.08", 1080),
      representation(64, "avc1.640028", 720), representation(64, "av01.0.08M.08", 720)],
    audio: [{ id: 30280, mimeType: "audio/mp4", codecs: "mp4a.40.2", bandwidth: 128000,
      baseUrl: "https://upos-sz-mirrorali.bilivideo.com/audio.m4s",
      segment_base: { initialization: "0-99", index_range: "100-999" } }] } } };
  const create = options => {
    video.currentTime = 0;
    video.pause();
    return root.__BILI_NATIVE_MSE_PLAYER_FACTORY__.createNativePlayer({
      container: document.querySelector(".bpx-player-container"), playinfo,
      initialTime: 0, initialResume: false, preferredQuality: 80, preferredCodec: "avc",
      getSettings: () => ({ enabled: true, mode: "mainland", concurrency: 8, autoConcurrency: false }),
      nativeFetch: () => Promise.reject(new Error("no network in this test")),
      onFatal: error => errors.push(String(error?.message || error)), ...options
    });
  };
  const ready = async player => {
    const deadline = performance.now() + 4000;
    while (!player.getDebug().playbackActivated && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    if (!player.getDebug().playbackActivated) throw new Error("player did not become ready");
  };
  async function switched(name, options, method, value, expectedTime, shouldPlay, duringStartup = false) {
    const player = create(options);
    try {
      if (!duringStartup) await ready(player);
      const pausedBefore = video.paused;
      await player[method](value);
      await ready(player);
      const debug = player.getDebug();
      checks.push({ name, pausedBefore, pausedAfter: video.paused, time: video.currentTime,
        resumeWanted: debug.resumeWanted, sessions: debug.sessionStarts, quality: debug.qualityId, codec: debug.codec,
        pass: video.paused === !shouldPlay && player.wantsToPlay() === shouldPlay
          && Math.abs(video.currentTime - expectedTime) < 0.01 && debug.sessionStarts === 2
          && (method === "setQuality" ? debug.qualityId === value : debug.codec === value) });
    } finally { player.destroy({ resumeNative: false }); }
  }

  // #89: HEVC is unavailable, AV1 reports smooth playback, only AVC is power efficient.
  async function codecFallback() {
    const stream = (codecs, bandwidth) => ({ ...representation(120, codecs, 2160), width: 3840, frame_rate: "60000/1000", bandwidth });
    const fourK = deadline => ({ dash: { ...playinfo.data.dash,
      video: [stream("av01.0.13M.08", 16940000), stream("hev1.1.6.L153.90", 20000000), stream("avc1.640034", 25000000)]
        .map(item => ({ ...item, baseUrl: `${item.baseUrl}?deadline=${deadline}` })) } });
    const original = 2000000000, refreshed = 2100000000;
    const options = { preferredQuality: 120, preferredCodec: "", initialTime: 19.2, initialResume: true };
    let hold, probes = 0;
    root.MediaSource.isTypeSupported = type => !type.includes("hev1");
    Object.defineProperty(navigator, "mediaCapabilities", { configurable: true, value: {
      async decodingInfo({ video }) {
        probes++;
        if (hold) await hold;
        return { supported: true, smooth: true, powerEfficient: video.contentType.includes("avc1") };
      }
    } });
    async function check(player, name, expected, sessions, deadline, playing = true) {
      await ready(player);
      const { codec, sessionStarts, qualityId, videoBandwidth, urlDeadline } = player.getDebug();
      const bitrate = player.playableQualities().find(item => item.id === 120)?.bandwidth;
      checks.push({ name, codec, sessionStarts, qualityId, bitrate, urlDeadline, probes, paused: video.paused, time: video.currentTime,
        pass: codec === expected && sessionStarts === sessions && qualityId === 120 && urlDeadline === deadline && probes === 2
          && bitrate === videoBandwidth && bitrate === (expected === "avc" ? 25000000 : 16940000)
          && Math.abs(video.currentTime - 19.2) < 0.01 && video.paused === !playing && player.wantsToPlay() === playing });
    }
    for (const preferredCodec of ["", "hevc"]) {
      probes = 0;
      const initialResume = preferredCodec === "hevc";
      const player = create({ ...options, preferredCodec, initialResume, playinfo: fourK(original) });
      try {
        await check(player, `4K60: ${preferredCodec || "default"} starts directly with AVC`, "avc", 1, original, initialResume);
        if (!preferredCodec) continue;
        await player.updatePlayinfo(fourK(refreshed));
        await player.setCodec("avc");
        await check(player, "AVC after URL refresh: same session", "avc", 1, refreshed);
        await player.setCodec("av1");
        await check(player, "explicit AV1 wins", "av1", 2, refreshed);
        await player.setCodec("");
        await check(player, "default returns to AVC", "avc", 3, refreshed);
      } finally { player.destroy({ resumeNative: false }); }
    }
    // #61: a real element only queues an event when its state changes. In particular,
    // pause() while already paused gives the player no "pause" event to listen for.
    let paused = true;
    // A load drops pending events from the previous source.
    const later = (name, src = video.src) => setTimeout(() => {
      if (src === video.src) video.dispatchEvent(new Event(name));
    }, 0);
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    video.play = () => { if (paused) { paused = false; later("play"); } return Promise.resolve(); };
    video.pause = () => { if (!paused) { paused = true; later("pause"); } };
    const activation = { isActive: false };
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });
    const corePlay = () => video.play().then(() => "played", error => error.name);
    for (const action of ["switch", "destroy", "pause", "pause while playing", "quick pause", "resume", "core pause", "new episode"]) {
      let release;
      hold = new Promise(resolve => { release = resolve; });
      probes = 0;
      const initialTime = action === "switch" ? options.initialTime : action === "new episode" ? 0 : undefined;
      const player = create({ ...options, playinfo: fourK(original), initialTime });
      try {
        await tick();
        if (!probes || player.getDebug().sessionStarts) throw new Error("expected pending 4K60 probes before startup");
        if (action === "destroy") {
          player.destroy({ resumeNative: false });
          release();
          await tick();
          checks.push({ name: "no startup after destroy", pass: !player.getDebug().sessionStarts && !video.hasAttribute("src") });
        } else if (action === "switch") {
          const refresh = player.updatePlayinfo(fourK(refreshed));
          const choose = player.setCodec("av1");
          release();
          await Promise.all([refresh, choose]);
          await check(player, "fresh URLs and manual AV1 supersede pending probes", "av1", 1, refreshed);
        } else if (action === "new episode") {
          // The element can still show the previous episode while the new one starts.
          video.currentTime = 27;
          video.dispatchEvent(new Event("timeupdate"));
          release();
          await ready(player);
          const { sessionStartTime } = player.getDebug();
          checks.push({ name: "explicit zero wins over the previous episode", sessionStartTime,
            pass: sessionStartTime === 0 && video.currentTime === 0 });
        } else {
          video.currentTime = 27;
          if (action === "pause while playing" || action === "core pause") {
            await video.play();
            await tick();
          }
          activation.isActive = action !== "core pause";
          // Finish probing between the queued play and pause. The load drops the latter.
          const stalePlay = action === "quick pause" && new Promise(resolve => video.addEventListener("play", resolve, { once: true }));
          if (stalePlay) await video.play();
          video.pause();
          await (stalePlay || tick());
          const wantedAfterPause = player.wantsToPlay();
          if (action === "resume") {
            await video.play();
            await tick();
          }
          activation.isActive = false;
          const shouldPlay = action === "resume" || action === "core pause";
          // The native core tries to start both before and just after BTR takes over.
          if (player.getDebug().sessionStarts) throw new Error("probe ended before the viewer's input");
          const probing = shouldPlay ? null : await corePlay();
          release();
          await tick();
          const first = player.getDebug();
          const loading = shouldPlay ? null : await corePlay();
          await ready(player);
          const { sessionStartTime, resumeWanted } = player.getDebug();
          checks.push({ name: `${action} during codec probing`, wantedAfterPause, probing, loading, sessionStartTime, resumeWanted,
            pass: wantedAfterPause === (action === "core pause") && first.sessionStarts === 1 && !first.playbackActivated
              && first.resumeWanted === shouldPlay
              && (shouldPlay || (probing === "AbortError" && loading === "AbortError"))
              && sessionStartTime === 27 && video.currentTime === 27 && resumeWanted === shouldPlay
              && video.paused === !shouldPlay && player.wantsToPlay() === shouldPlay });
        }
      } finally { release(); player.destroy({ resumeNative: false }); }
    }
    delete navigator.userActivation;
  }

  try {
    await switched("paused at zero: quality", {}, "setQuality", 64, 0, false);
    await switched("paused in the first second: codec", { initialTime: 0.5 }, "setCodec", "av1", 0.5, false);
    await switched("autoplay disabled: quality", { initialResume: undefined, autoplay: false }, "setQuality", 64, 0, false);
    // The element is still paused at zero before sourceopen, but the pending session knows
    // the requested start position and whether it should play once data is available.
    await switched("pending start position: quality", { initialTime: 120, initialResume: true }, "setQuality", 64, 120, true, true);
    await switched("pending start position: codec", { initialTime: 120, initialResume: true }, "setCodec", "av1", 120, true, true);
    await switched("playing in the first second: quality", { initialTime: 0.5, initialResume: true }, "setQuality", 64, 0.5, true);
    // #69: a quality picked by hand and then left for 自动 goes on playing, with no new
    // session: the menu shows it there. The playinfo asked for 720P here, and going to that
    // instead was the drop in resolution. shown is what the page passes on from the menu.
    const asked720 = { data: { ...playinfo.data, quality: 64 } };
    async function leftForAuto(name, shown, later = 0) {
      const player = create({ playinfo: asked720 });
      try {
        await ready(player);
        if (shown) await player.setAutoQuality(shown);
        await player.setQuality(0);
        await ready(player);
        const kept = player.getDebug();
        let pass = kept.sessionStarts === 1 && kept.qualityId === 80 && kept.preferredQuality === 0;
        // 自动 showing another quality later is followed, as before.
        if (later) {
          await player.setAutoQuality(later);
          await ready(player);
          pass = pass && player.getDebug().sessionStarts === 2 && player.getDebug().qualityId === later;
        }
        checks.push({ name, sessions: player.getDebug().sessionStarts, quality: player.getDebug().qualityId, pass });
      } finally { player.destroy({ resumeNative: false }); }
    }
    await leftForAuto("1080P picked by hand, then 自动 showing 1080P: stays", 80);
    await leftForAuto("1080P picked by hand, then 自动 with nothing shown yet: stays", 0);
    await leftForAuto("自动 shows 720P later: followed", 80, 64);
    const player = create({});
    let handedBack = null;
    try {
      await ready(player);
      player.destroy({ resumeNative: true, handBack(_video, time, play) { handedBack = { time, play }; return true; } });
      checks.push({ name: "paused at zero: native handoff", handedBack, pass: handedBack?.time === 0 && handedBack.play === false });
    } finally { player.destroy({ resumeNative: false }); }
    await codecFallback();
  } catch (error) { errors.push(String(error?.message || error)); }

  const result = document.getElementById("playback-state-result");
  const pass = errors.length === 0 && checks.length === 23 && checks.every(check => check.pass);
  result.textContent = JSON.stringify({ checks, errors, pass });
  result.dataset.pass = String(pass);
})(globalThis);
