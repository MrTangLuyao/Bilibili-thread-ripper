// 二级缓冲 with a browser buffer that holds only 20 seconds of video and a 160 second video:
// ?case=on    the rest of the 180 seconds waits in memory, each segment is downloaded once, and
//             a drag ahead into it downloads nothing again;
// ?case=off   the downloads stop where the buffer does, as they always did;
// ?case=limit 20 MB segments: what waits in memory stays under the memory limit.
// ?case=adaptive the reserve follows the same pause and playback-rate limits as playback.
// ?case=long the first segment alone covers the paused startup target.
(async function runSecondaryBufferTest(root) {
  "use strict";

  const video = document.querySelector("video");
  const testCase = new URLSearchParams(location.search).get("case") || "on";
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const errors = [];

  // The fake buffer refuses a write once it holds 20 seconds of video, as Chromium does at 150 MB.
  const addSourceBuffer = root.MediaSource.prototype.addSourceBuffer;
  const buffers = [];
  root.MediaSource.prototype.addSourceBuffer = function (type) {
    const buffer = addSourceBuffer.call(this, type);
    buffers.push(buffer);
    const appendBuffer = buffer.appendBuffer.bind(buffer);
    buffer.appendBuffer = (bytes) => {
      const held = buffer.ranges.reduce((sum, [from, to]) => sum + (to - from), 0);
      if (buffer.kind === "video" && held >= 20) throw new DOMException("full", "QuotaExceededError");
      return appendBuffer(bytes);
    };
    return buffer;
  };
  if (testCase === "limit" || testCase === "long") {
    const parseSidx = root.__BILI_SIDX__.parseSidx;
    root.__BILI_SIDX__.parseSidx = (...args) => {
      const parsed = parseSidx(...args);
      if (testCase === "long") {
        parsed.segments.length = 2;
        for (const segment of parsed.segments) {
          segment.startTime = segment.index * 6;
          segment.endTime = segment.startTime + 6;
          segment.durationSeconds = 6;
        }
      } else {
        for (const segment of parsed.segments) segment.length = 20 * 1024 * 1024;
      }
      return parsed;
    };
  }
  const downloads = new Map();
  const factory = root.__BILI_IDM_DOWNLOADER_FACTORY__;
  const createDownloader = factory.createDownloader;
  factory.createDownloader = (...args) => {
    const downloader = createDownloader(...args);
    return { ...downloader, downloadRange(range, resolver, options) {
      if (options.kind === "video") downloads.set(range.index, (downloads.get(range.index) || 0) + 1);
      return downloader.downloadRange(range, resolver, options);
    } };
  };

  const representation = (id, codecs) => ({ id, codecs, height: 1080, width: 1920,
    mimeType: codecs.startsWith("mp4a") ? "audio/mp4" : "video/mp4", bandwidth: 2000000,
    baseUrl: `https://upos-sz-mirrorali.bilivideo.com/${id}-${codecs}.m4s`,
    segment_base: { initialization: "0-99", index_range: "100-999" } });
  const playinfo = { data: { dash: { duration: testCase === "long" ? 12 : 160,
    video: [representation(80, "avc1.640028")], audio: [representation(30280, "mp4a.40.2")] } } };
  const adaptive = testCase === "adaptive" || testCase === "long";
  const settings = { enabled: true, mode: "mainland", concurrency: 8, autoConcurrency: false,
    bufferAheadSeconds: 180, secondaryBuffer: testCase !== "off", adaptiveBuffer: adaptive };
  if (adaptive) video.playbackRate = 2;
  const player = root.__BILI_NATIVE_MSE_PLAYER_FACTORY__.createNativePlayer({
    container: document.querySelector(".bpx-player-container"), playinfo,
    initialTime: 0, initialResume: !adaptive, preferredQuality: 80, preferredCodec: "avc",
    getSettings: () => settings,
    nativeFetch: () => Promise.reject(new Error("no network in this test")),
    onFatal: error => errors.push(String(error?.message || error))
  });
  const reserve = () => player.getDebug().reserve || { seconds: 0, bytes: 0, limitBytes: 0 };
  const twice = () => [...downloads].filter(([, count]) => count > 1).map(([index]) => index);
  // Playback, sped up: two seconds of video every 40 ms, with the checks the element would send.
  const play = async (seconds) => {
    for (let i = 0; i < seconds / 2; i += 1) {
      video.currentTime = Math.min(159.9, video.currentTime + 2);
      video.dispatchEvent(new Event("timeupdate"));
      await sleep(40);
    }
    await sleep(1500);
  };

  const checks = {};
  async function checkFixed() {
    await sleep(3000);
    const start = { reserveSeconds: reserve().seconds, downloaded: downloads.size, maxBytes: reserve().bytes, limitBytes: reserve().limitBytes };
    await play(50);
    const before = downloads.size;
    video.currentTime = 120;
    video.dispatchEvent(new Event("seeking"));
    await sleep(1500);
    const afterSeek = downloads.size;
    await play(40);
    Object.assign(checks, { start, before, afterSeek, end: downloads.size, twice: twice(), reserveAtEnd: reserve().seconds });
    if (testCase === "on") {
      checks.pass = start.reserveSeconds > 100 && afterSeek === before && checks.twice.length === 0 && checks.reserveAtEnd === 0;
    } else if (testCase === "off") {
      checks.pass = start.reserveSeconds < 10 && start.downloaded < 20 && checks.twice.length === 0;
    } else {
      checks.pass = start.maxBytes <= start.limitBytes && start.maxBytes > start.limitBytes / 2 && checks.twice.length === 0;
    }
  }

  // Two-second segments. Count all requests, including the reserve beyond the 20 s quota.
  async function checkAdaptive() {
    const filled = async (expected) => {
      player.applySettings();
      const until = performance.now() + 3500;
      while (downloads.size < expected && performance.now() < until) await sleep(20);
      await sleep(250);
      return downloads.size;
    };
    if (testCase === "long") {
      checks.paused = await filled(1);
      await video.play();
      checks.playing = await filled(2);
      settings.adaptiveBuffer = false;
      player.applySettings();
      checks.target = player.getDebug().adaptiveBufferTarget;
      checks.pass = player.getDebug().playbackActivated && checks.paused === 1 && checks.playing === 2 && checks.target === 0;
      return;
    }
    checks.paused = await filled(3);
    // A timeupdate during a drag still has the old track's next index. The viewer
    // returns to the start before the seek settles, so neither position needs data.
    for (const time of [120, 0]) {
      video.currentTime = time;
      video.dispatchEvent(new Event("seeking"));
      video.dispatchEvent(new Event("timeupdate"));
    }
    checks.duringDrag = await filled(3);
    await video.play();
    checks.double = await filled(12);
    video.playbackRate = 3;
    settings.bufferAheadSeconds = 30;
    checks.capped = await filled(15);
    settings.bufferAheadSeconds = 180;
    checks.triple = await filled(18);
    video.pause();
    checks.kept = await filled(18);
    settings.adaptiveBuffer = false;
    checks.fixed = await filled(80);
    checks.pass = checks.paused === 3 && checks.duringDrag === 3 && checks.double === 12 && checks.capped === 15
      && checks.triple === 18 && checks.kept === 18 && checks.fixed === 80;
  }

  try {
    const deadline = performance.now() + 5000;
    while (!player.getDebug().playbackActivated && performance.now() < deadline) await sleep(20);
    if (adaptive) await checkAdaptive();
    else await checkFixed();
  } catch (error) { errors.push(String(error?.message || error)); }

  const result = document.getElementById("secondary-buffer-result");
  const pass = errors.length === 0 && checks.pass === true;
  result.textContent = JSON.stringify({ testCase, checks, errors, pass });
  result.dataset.pass = String(pass);
})(globalThis);
