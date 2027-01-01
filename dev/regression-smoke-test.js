"use strict";
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.BTR_CHROME_PATH || undefined, headless: true });
  const tests = [
    ["navigation-test.html", "navigation-result"],
    ["multipart-navigation-test.html", "multipart-navigation-result"],
    ["interactive-navigation-test.html", "interactive-navigation-result"],
    ["interactive-navigation-test.html?av", "interactive-navigation-result"],
    ["av-address-test.html", "av-address-result"],
    ["av-address-test.html?direct", "av-address-result"],
    ["bangumi-navigation-test.html", "bangumi-navigation-result"],
    ["bangumi-navigation-test.html?lang=zh-Hans", "bangumi-navigation-result"],
    ["episode-settings-test.html", "episode-settings-result"],
    ["takeover-error-test.html", "takeover-error-result"],
    ["floating-button-test.html", "result"],
    ["mse-abort-test.html", "mse-abort-result"],
    // Its 自动 steps wait for several sync ticks.
    ["quality-sync-test.html", "quality-sync-result", 30000],
    ["quality-sync-test.html?auto", "quality-sync-result"],
    // 自动 in the full takeover: waits out the ten seconds between two picks.
    ["auto-quality-test.html", "auto-quality-result", 30000],
    ["auto-quality-test.html?kept=5000", "auto-quality-result", 60000],
    ["auto-quality-test.html?kept=50000", "auto-quality-result", 60000],
    ["auto-quality-test.html?kept=3500", "auto-quality-result", 30000],
    ["auto-quality-test.html?kept=50000&limit=80", "auto-quality-result", 40000],
    ["fast-takeover-test.html", "fast-takeover-result"],
    ["buffer-window-test.html", "buffer-window-result"],
    ["buffer-window-test.html?ui-timeout", "buffer-window-result"],
    ["autoplay-choice-test.html", "autoplay-choice-result"],
    ["playback-state-test.html", "playback-state-result"],
    ["seek-intent-test.html", "seek-intent-result"],
    ["secondary-buffer-test.html?case=on", "secondary-buffer-result"],
    ["secondary-buffer-test.html?case=off", "secondary-buffer-result"],
    ["secondary-buffer-test.html?case=limit", "secondary-buffer-result"],
    ["secondary-buffer-test.html?case=adaptive", "secondary-buffer-result"],
    ["secondary-buffer-test.html?case=long", "secondary-buffer-result"],
    ["retake-position-test.html", "retake-position-result", 40000],
    ["source-switch-test.html", "source-switch-result", 30000],
    ["source-switch-test.html?probe=attached", "source-switch-result"],
    ["source-switch-test.html?probe=late", "source-switch-result"],
    ["source-switch-test.html?probe=paused", "source-switch-result"],
    ["codec-choice-test.html", "codec-choice-result"],
    ["takeover-mode-test.html", "takeover-mode-result"],
    ["compat-switch-test.html", "compat-switch-result"],
    ["compat-outside-test.html", "compat-outside-result", 30000],
    ["compat-p2p-test.html", "compat-p2p-result"],
    ["compat-cache-test.html", "compat-cache-result", 30000],
    ["playback-diagnostics-test.html", "playback-diagnostics-result"],
    ["native-core-lock-test.html", "native-core-lock-result", 30000],
    // Several scenarios that wait for buffer checks and rebuffering, hence the longer limit.
    ["quota-refresh-test.html", "quota-refresh-result", 90000],
    ["address-refresh-test.html", "address-refresh-result", 40000],
    ["live-hook-test.html", "live-hook-result"],
    ["buffered-shim-test.html", "buffered-shim-result"]
  ];
  try {
    for (let offset = 0; offset < tests.length; offset += 3) {
      const results = await Promise.allSettled(tests.slice(offset, offset + 3).map(async ([file, id, timeout = 20000]) => {
        const context = await browser.newContext();
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        if (file === "mse-abort-test.html") {
          // Cancellation happens before sourceopen. Supply only a valid manifest;
          // no actual media response or network success is faked in this test.
          const representation = (mimeType, codecs) => ({ id: 80, mimeType, codecs, baseUrl: "https://test.bilivideo.com/abort.m4s", segment_base: { initialization: "0-1", index_range: "2-3" } });
          await page.route("**/playinfo", route => route.fulfill({ json: { data: { dash: { duration: 10, video: [representation("video/mp4", "avc1.640028")], audio: [representation("audio/mp4", "mp4a.40.2")] } } } }));
        }
        try {
          if (file.endsWith("?ui-timeout")) await page.clock.install();
          await page.goto(`http://127.0.0.1:18763/dev/${file}`);
          if (file.endsWith("?ui-timeout")) {
            await page.waitForFunction(() => window.__awaitingUiTimeout);
            await page.clock.fastForward(45001);
            await page.evaluate(() => window.__continueUiTimeoutTest());
          }
          await page.waitForFunction(id => document.getElementById(id)?.dataset.pass === "true", id, { timeout });
          // The navigation fixtures emit early snapshots: wait past stale callbacks.
          await page.waitForTimeout(1200);
          const result = JSON.parse(await page.locator(`#${id}`).innerText());
          assert.equal(result.pass, true, JSON.stringify(result));
          assert.deepEqual(errors, []);
          console.log(`PASS ${file}`);
        } catch (error) {
          console.error(file, await page.locator(`#${id}`).textContent().catch(() => "missing result"), errors);
          throw error;
        } finally { await context.close(); }
      }));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
