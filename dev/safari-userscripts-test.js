"use strict";

// Runs the built userscript in a real isolated content-script world, mimicking Safari's
// Userscripts extension (no unsafeWindow, no GM_addElement, no GM_addValueChangeListener),
// and verifies both:
//   1. Video page (#73): loader injects into the page main world so compat mode reaches
//      window.player and activates instead of falling back to full takeover.
//   2. Live room (#75): same-origin /blanc/ player iframe receives settings synced via the
//      localStorage mirror, intercepts protocol-relative playlists and signed query-string
//      segments, and reports aggregated threads/speed/count (and native HLS) to the parent.
// Pass --webkit locally to run the same test under WebKit.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium, webkit, selectors } = require("playwright");

const root = path.resolve(__dirname, "..");

(async () => {
  const version = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8").match(/^## \[(\d+\.\d+\.\d+\.\d+)\]/m)[1];
  const { buildUserscript } = await import(pathToFileURL(path.join(root, "scripts/build.mjs")).href);
  const script = buildUserscript(version);

  // Two isolated content-script worlds: one with no unsafeWindow (Safari Userscripts),
  // and one where unsafeWindow === window in the isolated world.
  for (const [name, withSelfUnsafeWindow] of [["userscripts", false], ["userscripts-self-unsafe", true]]) {
    await selectors.register(name, `(() => {
      function install(doc) {
        if (!window.__testUserscriptsWorld) {
          window.__testUserscriptsWorld = true;
          ${withSelfUnsafeWindow ? "const unsafeWindow = window;" : ""}
          const GM_info = { scriptHandler: "Userscripts", version: "4.8.6" };
          const GM = {
            getValue: async (key) => localStorage.getItem("manager." + key),
            setValue: async (key, value) => localStorage.setItem("manager." + key, value)
          };
          ${script}
        }
        return [doc.documentElement];
      }
      return { queryAll: install, query: (doc) => install(doc)[0] };
    })()`, { contentScript: true });
  }

  const safari = process.argv.includes("--webkit");
  const browser = safari
    ? await webkit.launch()
    : await chromium.launch({ executablePath: process.env.BTR_CHROME_PATH || undefined, headless: true });

  const playlist = "//d1--ov-gotcha207.bilivideo.com/live-bvc/123/live_1234/index.m3u8";
  const media = '#EXTM3U\n#EXT-X-MAP:URI="init.m4s?key=init"\n#EXTINF:1,\n1.m4s?key=test\n';

  try {
    // ---- 1. Video page (#73): compat mode reaches page window.player from isolated world ----
    for (const selector of ["userscripts", "userscripts-self-unsafe"]) {
      const context = await browser.newContext({
        reducedMotion: "reduce",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15"
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await context.route("https://www.bilibili.com/**", (route) => route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body>
          <div id="bilibili-player"><div class="bpx-player-container" style="width:960px;height:540px"><video muted></video></div></div>
          <script>
            const video = document.querySelector("video");
            if (typeof video.requestVideoFrameCallback !== "function") video.requestVideoFrameCallback = () => 1;
            const dash = { getVideoElement: () => video, on() {}, off() {}, getQualityFor: () => 0 };
            const wrapper = { getCorePlayer: () => dash, fire() {}, getQualityChangedData: (e) => e };
            window.player = { __core: () => wrapper, getQuality: () => ({ nowQ: 80, newQ: 80, realQ: 80 }) };
            window.__INITIAL_STATE__ = { videoData: { bvid: "BV1b8sr6cEAg", cid: 900001 } };
            window.__playinfo__ = { data: { dash: {
              video: [{ id: 80, baseUrl: "https://upos-sz-mirrorali.bilivideo.com/upgcxcode/1/2/900001/900001-1-80.m4s", backupUrl: [], mimeType: "video/mp4", codecs: "avc1.640032", bandwidth: 3000000 }],
              audio: [{ id: 30280, baseUrl: "https://upos-sz-mirrorali.bilivideo.com/upgcxcode/1/2/900001/900001-1-30280.m4s", backupUrl: [], mimeType: "audio/mp4", codecs: "mp4a.40.2", bandwidth: 128000 }]
            } } };
          </script>
        </body></html>`
      }));
      await page.goto("https://www.bilibili.com/video/BV1b8sr6cEAg/");
      await page.evaluate(() => localStorage.setItem("manager.sync", JSON.stringify({ enabled: true, takeover: "compat" })));
      await page.locator(`${selector}=install`).count();
      assert.equal(await page.evaluate(() => typeof window.__testUserscriptsWorld), "undefined", "content world stays isolated");
      await page.waitForFunction(() => window.__biliThreadRipperDebug?.getPlayer()?.nativeTransport === true, null, { timeout: 5000 });
      const report = JSON.parse(await page.evaluate(() => window.__biliThreadRipperDebug.report()));
      assert.equal(report.actualTakeover, "compat");
      assert.deepEqual(report.nativeQuality, { nowQ: 80, newQ: 80, realQ: 80 });
      assert.equal(report.scriptManager, "Userscripts 4.8.6");
      assert.deepEqual(errors, []);
      await context.close();
      console.log(`PASS ${safari ? "WebKit" : "Chromium"} ${selector} 视频页：注入到页面主世界，兼容模式拿到 window.player 与清晰度菜单`);
    }

    // ---- 2. Live page + same-origin /blanc/ iframe (#75) ----
    for (const takeover of ["full", "compat"]) {
      const context = await browser.newContext({
        hasTouch: true,
        reducedMotion: "reduce",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await context.route("https://live.bilibili.com/**", (route) => route.fulfill({
        contentType: "text/html",
        body: route.request().url().includes("/blanc/") ? "<body>Player</body>" : '<body><iframe src="/blanc/123"></iframe></body>'
      }));
      const downloads = [];
      let release;
      const pending = new Promise((resolve) => { release = resolve; });
      await context.route("https://*.bilivideo.com/**", async (route) => {
        const url = new URL(route.request().url());
        const headers = { "Access-Control-Allow-Origin": "*" };
        if (url.pathname.endsWith(".m3u8")) return route.fulfill({ contentType: "application/vnd.apple.mpegurl", headers, body: media });
        downloads.push(url.pathname + url.search);
        await pending;
        await route.fulfill({ contentType: "video/iso.segment", headers, body: Buffer.alloc(8192, 42) });
      });
      await page.goto("https://live.bilibili.com/123");
      await page.evaluate((mode) => localStorage.setItem("manager.sync", JSON.stringify({
        enabled: true, liveEnabled: false, mode: "custom", customHosts: [], takeover: mode
      })), takeover);
      const player = page.frames().find((frame) => frame.url().includes("/blanc/"));
      for (const frame of [page.mainFrame(), player]) {
        await frame.locator("userscripts=install").count();
        assert.equal(await frame.evaluate(() => typeof window.__testUserscriptsWorld), "undefined", "isolated test world");
        await frame.waitForFunction(() => window.__biliThreadRipperLiveDebug?.getStats().playerState === "disabled");
      }
      // The switch is toggled in the parent; the unfocused iframe syncs via localStorage mirror.
      await page.evaluate(() => {
        window.__BTR_SETTINGS_PANEL__.open();
        window.postMessage({ channel: "__BILI_RANGE_ACCELERATOR_V1__", type: "settings-update", payload: { liveEnabled: true } }, "*");
      });
      await player.waitForFunction(() => window.__biliThreadRipperLiveDebug.getStats().playerState === "waiting");
      await player.evaluate((url) => fetch(url).then((r) => r.text()), playlist);
      const panelText = (selector, text) => page.locator(selector).filter({ hasText: text }).waitFor();
      await panelText("#active-count", /^2$/);
      release();
      const bytes = await player.evaluate(async (url) => {
        const segment = new URL("1.m4s?key=test", new URL(url, location.href));
        const body = new Uint8Array(await (await fetch(segment)).arrayBuffer());
        return { length: body.length, first: body[0] };
      }, playlist);
      assert.equal(bytes.length, 8192);
      assert.equal(bytes.first, 42);
      assert.equal(downloads.filter((item) => item.endsWith("/1.m4s?key=test")).length, 1, "player received the prefetched segment");
      await panelText(".live-progress", "已加速 1 个分片");
      await panelText(".run-speed", /^16 KB\/s$/);
      await panelText(".run-speed", /^0 KB\/s$/);
      await panelText("#active-count", /^0$/);
      assert.equal(await player.evaluate(() => window.__biliThreadRipperLiveDebug.getStats().acceleratedBytes), 8192);
      await page.evaluate(() => document.querySelector("iframe").remove());
      await panelText(".live-progress", "已加速 0 个分片");
      // A native HLS load exposes its URL on <video> without going through page fetch.
      await page.evaluate((url) => {
        const video = document.body.appendChild(document.createElement("video"));
        Object.defineProperty(video, "currentSrc", { value: new URL(url, location.href).href });
      }, playlist);
      await panelText(".live-progress", "浏览器原生 HLS 播放");
      assert.deepEqual(errors, []);
      await context.close();
      console.log(`PASS ${safari ? "WebKit" : "Chromium"} Userscripts 直播，${takeover} 模式，内嵌播放器同步设置与统计`);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
