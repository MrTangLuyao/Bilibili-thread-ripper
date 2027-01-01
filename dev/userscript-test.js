"use strict";
// Needs dev/server.js. Builds the userscript from the current source files into
// dist/userscript-test.user.js and runs that in dev/userscript-test.html; the published
// user_scripts/bilibili-thread-ripper.user.js only changes when a version is released.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "..");
const meta = JSON.parse(fs.readFileSync(path.join(root, "user_scripts/adapter/meta.json"), "utf8"));
// The published file carries the version of the newest release in CHANGELOG.md; the test
// build uses the same one.
const version = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8").match(/^## \[(\d+\.\d+\.\d+\.\d+)\]/m)[1];
const published = fs.readFileSync(path.join(root, "user_scripts/bilibili-thread-ripper.user.js"), "utf8");
let script = "";
let canaryScript = "";
const scriptUrl = "https://raw.githubusercontent.com/MrTangLuyao/Bilibili-thread-ripper/main/user_scripts/bilibili-thread-ripper.user.js";
const canaryScriptUrl = "https://raw.githubusercontent.com/MrTangLuyao/Bilibili-thread-ripper/main/canary/bilibili-thread-ripper-canary.user.js";
const source = (file, channel = "stable") => fs.readFileSync(path.join(root, file), "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trimEnd()
  .split("__BTR_VERSION__").join(version).split("__BTR_CHANNEL__").join(channel);

function checkPublished() {
  const header = published.slice(0, published.indexOf("// ==/UserScript=="));
  const values = name => [...header.matchAll(new RegExp(`^// @${name}\\s+(.+)$`, "gm"))].map(match => match[1].trim());
  assert.deepEqual(values("version"), [version], "the published script is not the newest release in CHANGELOG.md");
  assert.deepEqual(values("updateURL"), [scriptUrl]);
}

function checkFile() {
  assert.ok(script.startsWith("// ==UserScript==\n"), "Tampermonkey needs the header on the first line");
  const header = script.slice(0, script.indexOf("// ==/UserScript=="));
  const values = name => [...header.matchAll(new RegExp(`^// @${name}\\s+(.+)$`, "gm"))].map(match => match[1].trim());
  assert.deepEqual(values("version"), [version]);
  assert.equal(script.includes("__BTR_VERSION__"), false, "the version placeholder was left in the built file");
  assert.deepEqual(values("updateURL"), [scriptUrl]);
  assert.deepEqual(values("downloadURL"), [scriptUrl]);
  // Every bilibili.com page: the settings panel opens everywhere, the video and live
  // modules keep to their own hostnames in the page code.
  assert.deepEqual(values("match"), ["https://*.bilibili.com/*"]);
  assert.deepEqual(values("run-at"), ["document-start"]);
  assert.deepEqual(values("grant").sort(), ["GM.getValue", "GM.setValue", "GM_addElement", "GM_addValueChangeListener", "GM_registerMenuCommand", "unsafeWindow"]);
  // Live players sit in live.bilibili.com iframes, so the script must run in frames; the
  // page code itself keeps other sites' iframes out.
  assert.doesNotMatch(header, /^\/\/ @noframes$/m);
  assert.match(script, /window\.top !== window && !\/\^live/);
  new vm.Script(script, { filename: "bilibili-thread-ripper.user.js" });
  // The page files, settings panel included, are there unchanged (apart from the version)
  // and in the order meta.json gives; each appears once.
  const files = [...meta.pageFiles, meta.loader];
  let position = 0;
  for (const file of files) {
    const part = `/* ${file} */\n${source(file)}\n`;
    const at = script.indexOf(part, position);
    assert.ok(at >= position, `${file} missing, changed or out of order`);
    assert.equal(script.indexOf(`/* ${file} */\n`, at + 1), -1, `${file} is included twice`);
    position = at;
  }
  assert.ok(files.includes("src/settings-panel.js"));
  console.log("PASS 油猴脚本头部、自动更新地址和打包内容正确");
}

// The Canary is a second script: its own name (a manager keeps both), its own file to update
// from, and the same code with the channel filled in.
function checkCanary() {
  const header = canaryScript.slice(0, canaryScript.indexOf("// ==/UserScript=="));
  const values = name => [...header.matchAll(new RegExp(`^// @${name}\\s+(.+)$`, "gm"))].map(match => match[1].trim());
  assert.deepEqual(values("name"), ["Bilibili 线程撕裂者 Canary"]);
  assert.deepEqual(values("namespace"), [meta.header.find(([key]) => key === "namespace")[1]]);
  assert.deepEqual(values("version"), [version]);
  assert.deepEqual(values("updateURL"), [canaryScriptUrl]);
  assert.deepEqual(values("downloadURL"), [canaryScriptUrl]);
  assert.match(values("description")[0], /^测试版/);
  for (const placeholder of ["__BTR_VERSION__", "__BTR_CHANNEL__"]) assert.equal(canaryScript.includes(placeholder), false, `${placeholder} was left in the Canary`);
  assert.equal(script.includes("__BTR_CHANNEL__"), false, "the channel placeholder was left in the released script");
  new vm.Script(canaryScript, { filename: "bilibili-thread-ripper-canary.user.js" });
  let position = 0;
  for (const file of [...meta.pageFiles, meta.loader]) {
    const at = canaryScript.indexOf(`/* ${file} */\n${source(file, "canary")}\n`, position);
    assert.ok(at >= position, `${file} missing, changed or out of order in the Canary`);
    position = at;
  }
  console.log("PASS Canary 是另一个脚本：名字、更新地址和渠道都是 Canary 的，代码和正式版相同");
}

const settingsHost = "#__bilibili_thread_ripper_settings__";
const openSettings = page => page.evaluate(() => document.dispatchEvent(new CustomEvent("btr-userscript-open-settings")));
const settingsOf = page => page.evaluate(() => __biliThreadRipperDebug.getSettings());
const themeOf = panel => panel.locator("#theme").getAttribute("data-value");
// The theme button goes round its three choices: click it until the wanted one shows.
async function chooseTheme(page, panel, value) {
  for (let i = 0; i < 3 && await themeOf(panel) !== value; i += 1) {
    await panel.locator("#theme").click();
    await page.waitForFunction(chosen => __biliThreadRipperDebug.getSettings().theme === chosen, await themeOf(panel));
  }
  assert.equal(await themeOf(panel), value);
}
// 高级设置 is a page of its own, opened from the main one and kept open for the rest of the
// page; its settings are on tabs. 接管方式 and 运行状态 are on the main page.
// Its pages and tabs glide in; a forced click lands only once they stand still. Only those
// animations of the panel count: a transition of a control just hidden never reports its end.
const settle = panel => panel.evaluate(node => Promise.all(node.getAnimations({ subtree: true })
  .filter(animation => animation.constructor === Animation)
  .map(animation => animation.finished.catch(() => {}))));
async function unfold(panel) {
  if (!(await panel.locator("#advanced").evaluate(node => node.open))) await panel.locator("#advanced > summary").click();
  await settle(panel);
}
async function showTab(panel, name) {
  await unfold(panel);
  await panel.locator(`[role="tab"][data-tab="${name}"]`).click();
  await settle(panel);
}
// The bubble of a question mark: whether it shows, whether it opened under the mark, and
// whether all of it is inside the panel (which it must not widen either).
function bubble(help) {
  return help.evaluate((node) => {
    const style = getComputedStyle(node, "::after");
    if (style.display === "none") return { shown: false };
    const popup = node.closest(".btr-popup"), frame = popup.getBoundingClientRect(), box = node.getBoundingClientRect();
    const left = box.left + parseFloat(style.left), top = box.top + parseFloat(style.top);
    return { shown: true, low: node.classList.contains("is-low"),
      inside: popup.scrollWidth <= popup.clientWidth && left >= frame.left && left + parseFloat(style.width) <= frame.left + popup.clientWidth
        && top >= frame.top && top + parseFloat(style.height) <= frame.top + popup.clientHeight };
  });
}
async function showMain(panel) {
  if (await panel.locator("#advanced").evaluate(node => node.open)) await panel.locator("#advanced-back").click();
  await settle(panel);
}

(async () => {
  checkPublished();
  const { buildUserscript } = await import(pathToFileURL(path.join(root, "scripts/build.mjs")).href);
  script = buildUserscript(version);
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist/userscript-test.user.js"), script);
  checkFile();
  canaryScript = buildUserscript(version, { channel: "canary" });
  fs.writeFileSync(path.join(root, "dist/userscript-test-canary.user.js"), canaryScript);
  checkCanary();
  const browser = await chromium.launch({ executablePath: process.env.BTR_CHROME_PATH || undefined, headless: true });
  const origin = "http://127.0.0.1:18763/dev/userscript-test.html";
  const errors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);
    const stored = (target = page) => target.evaluate(() => JSON.parse(localStorage.getItem("BTR_Userscript.sync") || "{}"));

    // No welcome panel any more: in the userscript its "seen" flag lived in each bilibili
    // domain's own localStorage, so it came back on every domain (issue #26). The settings
    // are simply the defaults until something changes them.
    await page.waitForFunction(() => window.__biliThreadRipperDebug?.getSettings().concurrency === 8);
    assert.equal(await page.locator("#__bilibili_thread_ripper_onboarding__").count(), 0);
    const settings = await settingsOf(page);
    assert.deepEqual([settings.enabled, settings.mode, settings.concurrency, settings.autoConcurrency, "debugNotices" in settings], [true, "mainland", 8, true, false]);
    // The button in the page corner opens the panel, and closes it again.
    const launcherButton = page.locator("#__bilibili_thread_ripper_launcher__ .btr-launcher");
    await launcherButton.waitFor();
    // Nothing BTR draws on the page can be selected as text, apart from fields to type in.
    assert.equal(await launcherButton.evaluate(node => getComputedStyle(node).userSelect), "none");
    await launcherButton.evaluate((node) => node.click());
    await page.locator(`${settingsHost} .btr-popup`).waitFor();
    assert.equal(await launcherButton.count(), 0, "悬浮按钮 steps aside while the panel is open");
    await page.keyboard.press("Escape");
    await page.locator(settingsHost).waitFor({ state: "detached" });
    await launcherButton.waitFor();
    assert.equal(await page.evaluate(() => window.chrome?.storage), undefined, "the page's own chrome object must stay untouched");
    // The player menu keeps only what the extension puts there.
    const menu = page.locator("#__bilibili_thread_ripper_native_settings__");
    await menu.waitFor({ state: "attached" });
    assert.deepEqual(await menu.locator(".btr-native-setting-title").allTextContents(), ["线程撕裂者 CDN", "并发线程"]);
    assert.deepEqual(await menu.locator('input[name="btr-native-mode"]').evaluateAll(nodes => nodes.map(node => node.value)), ["mainland", "overseas", "custom"]);
    assert.equal(await menu.evaluate(node => getComputedStyle(node).userSelect), "none");
    console.log("PASS 不再弹欢迎设置；页面角落的悬浮按钮能打开设置；播放器菜单里的设置项齐全");

    // The menu command opens the settings panel inside the bilibili page, the same one the
    // extension's toolbar icon opens.
    await openSettings(page);
    const panel = page.locator(`${settingsHost} .btr-popup`);
    await panel.waitFor();
    // 高级设置 starts closed with its note showing. A press ripples, and a ripple cut short by
    // going back to the main page does not play again when 高级设置 opens again.
    const advanced = panel.locator("#advanced");
    assert.equal(await advanced.evaluate(node => node.open), false);
    assert.match(await advanced.locator("summary").textContent(), /高级设置[\s\S]*默认设置在绝大多数场景就是表现最优的/);
    assert.equal(await panel.locator(".mode-select").isVisible(), false);
    await advanced.locator("summary").click();
    await panel.locator(".mode-select").waitFor();
    await panel.locator('.mode-select input[value="mainland"] + span').click();
    assert.equal(await panel.locator(".mode-select .btr-ripple").count(), 1);
    await panel.locator("#advanced-back").click();
    await page.waitForTimeout(800);
    await advanced.locator("summary").click();
    await panel.locator(".mode-select").waitFor();
    assert.equal(await panel.locator(".mode-select .btr-ripple").count(), 0, "a hidden ripple played again");
    const palette = () => panel.evaluate(node => ({ theme: node.dataset.theme, background: getComputedStyle(node).backgroundColor, scheme: getComputedStyle(node).colorScheme }));
    assert.deepEqual(await panel.evaluate(node => [getComputedStyle(node).userSelect, getComputedStyle(node.querySelector("#host-form input")).userSelect]), ["none", "text"]);
    assert.equal(await themeOf(panel), "auto");
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => document.getElementById("__bilibili_thread_ripper_settings__").shadowRoot.querySelector(".btr-popup").dataset.theme === "light");
    assert.deepEqual(await palette(), { theme: "light", background: "rgb(255, 255, 255)", scheme: "light" });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.getElementById("__bilibili_thread_ripper_settings__").shadowRoot.querySelector(".btr-popup").dataset.theme === "dark");
    assert.deepEqual(await palette(), { theme: "dark", background: "rgb(23, 25, 31)", scheme: "dark" });
    // The theme button, right of the GitHub icon, shows the choice in use. A click goes from
    // 自动 to the colors the system is not showing, then to its own colors kept by hand, then
    // back to 自动.
    const shownTheme = async () => [await themeOf(panel), await panel.locator("#theme svg:visible").getAttribute("class"), (await palette()).theme];
    const goRound = async () => {
      const seen = [];
      for (let i = 0; i < 3; i += 1) {
        await panel.locator("#theme").click();
        await page.waitForFunction(chosen => __biliThreadRipperDebug.getSettings().theme === chosen, await themeOf(panel));
        seen.push(await shownTheme());
      }
      return seen;
    };
    assert.deepEqual(await shownTheme(), ["auto", "icon-auto", "dark"]);
    assert.equal(await panel.locator("#theme").getAttribute("aria-label"), "面板主题：自动（跟随系统）。点击切换");
    assert.deepEqual(await goRound(), [["light", "icon-light", "light"], ["dark", "icon-dark", "dark"], ["auto", "icon-auto", "dark"]]);
    await page.emulateMedia({ colorScheme: "light" });
    assert.deepEqual(await goRound(), [["dark", "icon-dark", "dark"], ["light", "icon-light", "light"], ["auto", "icon-auto", "light"]]);
    await chooseTheme(page, panel, "light");
    await page.emulateMedia({ colorScheme: "dark" });
    assert.equal((await palette()).theme, "light", "explicit light ignores a dark system");
    await chooseTheme(page, panel, "dark");
    await page.emulateMedia({ colorScheme: "light" });
    assert.equal((await palette()).theme, "dark", "explicit dark ignores a light system");
    await page.screenshot({ path: "dist/theme-dark.png" });
    await chooseTheme(page, panel, "light");
    await page.screenshot({ path: "dist/theme-light.png" });
    assert.equal(await panel.locator("h1").textContent(), "线程撕裂者");
    // The version sits under the title in small print.
    assert.equal(await panel.locator(".name .version").textContent(), `v${version}`);
    assert.equal(await panel.locator("#enabled").isChecked(), true);
    // 音频加速, 剧集加速 and 直播加速 sit in a block of their own, each with a line of
    // explanation: audio and episodes are sped up by default, live rooms only once switched on.
    assert.deepEqual(await panel.locator(".accel-controls input").evaluateAll(nodes => nodes.map(node => [node.id, node.checked])), [["audio-acceleration", true], ["episode-enabled", true], ["live-enabled", false]]);
    assert.deepEqual(await panel.locator(".accel-controls .row-help").evaluateAll(nodes => nodes.map(node => node.closest(".row").querySelector("input").id)), ["audio-acceleration", "episode-enabled", "live-enabled"]);
    assert.equal(await panel.locator(".notice-controls #live-enabled").count(), 0);
    // The panel shows the script's own icon.
    assert.equal(await panel.locator("img.logo").getAttribute("src"), `data:image/png;base64,${fs.readFileSync(path.join(root, "icons/icon-128.png")).toString("base64")}`);
    await showTab(panel, "features");
    await panel.locator("#episode-enabled").setChecked(false, { force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().episodeEnabled === false);
    await panel.locator("#episode-enabled").setChecked(true, { force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().episodeEnabled === true);
    assert.equal(await panel.locator('input[name="mode"][value="mainland"]').isChecked(), true);
    assert.equal(await panel.locator('input[name="mode"]').count(), 3);
    assert.equal(await panel.locator("#custom-hosts").isVisible(), false);
    // The takeover switch sits where the old compatibility modes were, full takeover by
    // default, with the two modes described under it: the full takeover does not get along
    // with other Bilibili plugins. The line for Safari users is not shown in other browsers.
    assert.equal(await panel.locator('input[name="takeover"][value="full"]').isChecked(), true);
    assert.match(await panel.locator(".takeover-note").textContent(), /几乎不兼容所有的第三方插件/);
    assert.equal(await panel.locator(".safari-note").isVisible(), false);
    // In Safari, and in every browser on iOS (all of them WebKit underneath), it is.
    const safariContext = await browser.newContext();
    await safariContext.addInitScript(() => Object.defineProperty(Navigator.prototype, "vendor", { get: () => "Apple Computer, Inc." }));
    const safari = await safariContext.newPage();
    await safari.goto(origin);
    await safari.waitForFunction(() => window.__biliThreadRipperDebug?.getSettings().concurrency === 8);
    await openSettings(safari);
    await safari.locator(`${settingsHost} .safari-note`).waitFor({ state: "visible", timeout: 5000 });
    await safariContext.close();
    await showMain(panel);
    await panel.locator('input[name="takeover"][value="compat"]').check({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().takeover === "compat");
    await panel.locator('input[name="takeover"][value="full"]').check({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().takeover === "full");
    assert.equal(await panel.locator("#thread-value").textContent(), "自动");
    assert.equal(await panel.locator(".row", { has: page.locator("#auto-concurrency") }).locator(".row-name").textContent(), "自动线程数");
    // Nothing shows on the page any more: Debug 模式, 显示错误 and the message filters are gone.
    assert.equal(await panel.locator("#debug-notices, #error-notices, #debug-filters, [data-debug-category]").count(), 0);
    await page.waitForFunction(() => __userscriptTest.statusRequests > 0);
    assert.match(await panel.locator("#active-count").textContent(), /^\d+$/);
    // The diagnostic copy is English and reads what BTR records. Two errors: a range that
    // failed, through the page's own download path (the fake player is handed the same
    // onTransfer as the real one), and an error event of the element.
    await page.waitForFunction(() => __biliThreadRipperDebug.getPlayer()?.video && __userscriptTest.calls.length > 0 && __biliThreadRipperDebug.getStats().playerState === "ready");
    await page.evaluate(() => {
      const { onTransfer } = __userscriptTest.calls.at(-1).options;
      const signed = "https://upos-sz-mirrorali.bilivideo.com/a.m4s?deadline=1&upsig=secret";
      const id = onTransfer({ phase: "start", kind: "video", url: signed, totalBytes: 65536 });
      onTransfer({ phase: "error", id, error: new Error(`range test failure at ${signed}`) });
      __biliThreadRipperDebug.getPlayer().video.dispatchEvent(new Event("error"));
    });
    const recorded = await page.evaluate(() => ({ report: __biliThreadRipperDebug.report(), media: __BTR_RUNTIME_NOTICES__.history() }));
    assert.ok(JSON.parse(recorded.report).page.some(event => event.what === "range failed" && event.level === "warn"
      && event.detail === "video upos-sz-mirrorali.bilivideo.com after 0 KiB: range test failure at https://upos-sz-mirrorali.bilivideo.com/a.m4s"), "the failed range is not among the page events");
    assert.equal(/upsig|deadline=/.test(recorded.report), false, "a signed address got into report()");
    assert.ok(recorded.media.some(event => event.name === "error"), "the element's error event was not recorded");
    await showTab(panel, "buffer");
    const adaptive = panel.locator("#adaptive-buffer");
    assert.equal(await adaptive.isChecked(), false);
    await adaptive.check({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().adaptiveBuffer === true);
    await adaptive.uncheck({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().adaptiveBuffer === false);
    // The slider only counts once the automatic mode is switched off.
    assert.equal(await panel.locator("#auto-concurrency").isChecked(), true);
    assert.equal(await panel.locator("#concurrency").isDisabled(), true);
    await showTab(panel, "network");
    await panel.locator("#auto-concurrency").uncheck({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().autoConcurrency === false);
    await panel.locator("#concurrency").fill("2");
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().concurrency === 16);
    assert.equal(await panel.locator("#thread-value").textContent(), "16");
    await showTab(panel, "features");
    // 调试 comes first on this page.
    assert.equal(await panel.locator("#panel-features .block-title").first().textContent(), "调试");
    // The question mark beside a name shows the setting's explanation in a bubble over it while
    // the pointer is on it, and no longer. The bubble takes no room in the row, and the mark
    // is a larger target than it looks. A press on it changes nothing.
    const audioRow = panel.locator(".row", { has: page.locator("#audio-acceleration") });
    const audioHelp = audioRow.locator(".row-help");
    const rowHeight = (await audioRow.boundingBox()).height;
    const helpBox = await audioHelp.boundingBox();
    assert.ok(helpBox.width >= 30 && helpBox.height >= 30, "the question mark is a small target");
    assert.equal(await audioHelp.getAttribute("aria-label"), "关掉后只加速视频，音频照常下载。");
    assert.deepEqual(await bubble(audioHelp), { shown: false });
    await audioHelp.hover();
    assert.deepEqual(await bubble(audioHelp), { shown: true, low: false, inside: true });
    assert.equal((await audioRow.boundingBox()).height, rowHeight, "the bubble took room in the row");
    await audioHelp.click();
    assert.deepEqual(await bubble(audioHelp), { shown: true, low: false, inside: true });
    assert.equal(await panel.locator("#audio-acceleration").isChecked(), true);
    await panel.locator(".page-title").hover();
    assert.deepEqual(await bubble(audioHelp), { shown: false }, "the bubble stayed after the pointer left");
    // The keyboard shows it too.
    await panel.locator("#audio-acceleration").focus();
    await page.keyboard.press("Shift+Tab");
    assert.deepEqual(await bubble(audioHelp), { shown: true, low: false, inside: true });
    await page.keyboard.press("Tab");
    assert.deepEqual(await bubble(audioHelp), { shown: false });
    // The name itself belongs to the switch.
    await audioRow.locator(".row-name").click();
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().audioAcceleration === false);
    await audioRow.locator(".row-name").click();
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().audioAcceleration === true);
    // Every bubble of every page stays inside the panel.
    for (const name of ["network", "buffer", "interface", "features"]) {
      await showTab(panel, name);
      const helps = await panel.locator(`#panel-${name} .row-help`).all();
      assert.ok(helps.length > 0);
      for (const help of helps) {
        await help.hover();
        assert.deepEqual(await bubble(help), { shown: true, low: false, inside: true }, `the bubble “${await help.getAttribute("aria-label")}” is not all inside the panel`);
      }
    }
    // 音频加速 and the limit of 自动 are saved, and a slider off its default says so.
    const smoothSwitch = panel.locator("#smooth-quality-switch");
    assert.equal(await smoothSwitch.isChecked(), true);
    await smoothSwitch.uncheck({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().smoothQualitySwitch === false);
    await smoothSwitch.check({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().smoothQualitySwitch === true);
    await panel.locator("#audio-acceleration").uncheck({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().audioAcceleration === false);
    await panel.locator("#auto-quality-max").fill("2");
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().autoQualityMax === 80);
    assert.equal(await panel.locator("#quality-value").textContent(), "1080P");
    assert.equal(await panel.locator(".row.is-changed #auto-quality-max").count(), 1);
    await panel.locator("#auto-quality-max").fill("5");
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().autoQualityMax === 0);
    assert.equal(await panel.locator("#quality-value").textContent(), "不限");
    assert.equal(await panel.locator(".row.is-changed #auto-quality-max").count(), 0);
    await panel.locator("#audio-acceleration").check({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().audioAcceleration === true);
    // The GitHub mark next to the title opens the project in a new tab.
    const github = panel.locator("#github-link");
    assert.deepEqual([await github.getAttribute("href"), await github.getAttribute("target")], ["https://github.com/MrTangLuyao/Bilibili-thread-ripper", "_blank"]);
    assert.equal(await panel.locator("h1").textContent(), "线程撕裂者");
    // "复制诊断信息" copies what a bug report needs, in English, with no signed addresses.
    // The errors stay in the copy, however many downloads come after them: 60 that finish and
    // 60 copies that lose the race, which no longer leave an event each.
    await page.evaluate(() => {
      const { onTransfer } = __userscriptTest.calls.at(-1).options;
      for (let i = 0; i < 60; i++) {
        const done = onTransfer({ phase: "start", kind: "video", url: "https://upos-sz-mirrorhw.bilivideo.com/v.m4s?deadline=1&upsig=secret", totalBytes: 1024 });
        onTransfer({ phase: "progress", id: done, bytes: 1024 });
        onTransfer({ phase: "done", id: done });
        const lost = onTransfer({ phase: "start", kind: "audio", url: "https://upos-sz-mirrorbd.bilivideo.com/a.m4s?deadline=1&upsig=secret", totalBytes: 1024 });
        onTransfer({ phase: "cancel", id: lost, error: new DOMException("并发副本已取消", "AbortError") });
      }
      window.__copied = null;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.__copied = text; } } });
    });
    const counted = JSON.parse(await page.evaluate(() => __biliThreadRipperDebug.report())).downloads;
    assert.deepEqual([counted.byKind.video, counted.byKind.audio], [{ started: 61, ok: 60, failed: 1, cancelled: 0, bytes: 61440 }, { started: 60, ok: 0, failed: 0, cancelled: 60, bytes: 0 }]);
    assert.deepEqual(counted.cancelReasons, { 并发副本已取消: 60 });
    await panel.locator("#debug-copy").click();
    await page.waitForFunction(() => typeof window.__copied === "string");
    const copied = await page.evaluate(() => window.__copied);
    assert.ok(copied.startsWith("BTR diagnostics (format 1) | "), "the copy does not start with its header");
    for (const part of [`BTR ${version}`, "== Summary ==", "== Environment ==", "== Settings ==", "== Downloads ==", "== Events ==", "== End =="]) assert.ok(copied.includes(part), `the copy lacks ${part}`);
    assert.match(copied, new RegExp(`^btr +${version.replace(/\./g, "\\.")} stable\\b`, "m"));
    assert.match(copied, /^ *\d+\.\d{3} +WARN +page +.*range failed: video upos-sz-mirrorali\.bilivideo\.com after 0 KiB: range test failure at https:\/\/upos-sz-mirrorali\.bilivideo\.com\/a\.m4s/m, "the failed range is not in the copy");
    assert.match(copied, /^ *\d+\.\d{3} +[A-Z]+ +media +.*\berror\b/m, "the element's error event is not in the copy");
    assert.match(copied, /^video +61 started, 60 ok, 1 failed, 0 cancelled\b/m);
    assert.match(copied, /^audio +60 started, 0 ok, 0 failed, 60 cancelled\b/m);
    assert.equal(/upsig|deadline=/.test(copied), false, "a signed address got into the copy");
    const notAscii = copied.split("\n").find(line => /[^\x00-\x7f]/.test(line));
    assert.equal(notAscii, undefined, `the copy is not plain English text: ${notAscii}`);
    // The button says so in place for a moment, then goes back.
    assert.equal(await panel.locator("#debug-copy").textContent(), "已复制");
    assert.equal(await panel.locator("#debug-copy-status").textContent(), "");
    await page.waitForTimeout(2700);
    assert.equal(await panel.locator("#debug-copy").textContent(), "复制");
    console.log("PASS 设置面板：开关、线程和实时线程数都能用；标题旁的 GitHub 图标指向项目；诊断信息是英文的，里面有记下的错误，没有带签名的地址");

    // BTR 统计信息 is a panel of its own over the player, apart from the settings.
    // "BTR 统计信息" in the menu of a right click opens it; BTR adds the entry after every right
    // click, once, because Bilibili's player builds that menu anew each time, and moves a
    // menu up that the entry pushes out of the player.
    await page.keyboard.press("Escape");
    await page.locator(settingsHost).waitFor({ state: "detached" });
    const statsHost = "#__bilibili_thread_ripper_stats__";
    const entry = page.locator(".bpx-player-contextmenu [data-btr-stats]");
    const rightClick = async () => {
      await page.locator(".bpx-player-container video").click({ button: "right", position: { x: 700, y: 400 } });
      await page.waitForTimeout(150);
    };
    await rightClick();
    await rightClick();
    assert.deepEqual(await page.locator(".bpx-player-contextmenu li").allTextContents(), ["快捷键说明", "视频统计信息", "BTR 统计信息"]);
    await page.evaluate(() => { document.querySelector(".bpx-player-contextmenu").style.top = "520px"; });
    await rightClick();
    assert.ok(await page.evaluate(() => document.querySelector(".bpx-player-contextmenu").getBoundingClientRect().bottom <= document.querySelector(".bpx-player-container").getBoundingClientRect().bottom + .5), "the menu hangs out of the player");
    await page.evaluate(() => { document.querySelector(".bpx-player-contextmenu").style.top = "100px"; });
    assert.equal(await page.locator(statsHost).count(), 0);
    // The entry answers the press. The player takes its menu away a moment after a press, so
    // a button held a little longer is released on the video and no click ever comes.
    await rightClick();
    await entry.hover();
    await page.mouse.down();
    await page.waitForTimeout(300);
    assert.equal(await entry.isVisible(), false, "the menu of the test page stayed");
    await page.mouse.up();
    assert.equal(await page.locator(`.bpx-player-container > ${statsHost}`).count(), 1, "a press held a little longer did not open the panel");
    assert.equal(await page.locator(settingsHost).count(), 0, "the settings opened with it");
    assert.equal(await page.locator(`${statsHost} h2`).textContent(), "BTR 统计信息");
    // The same entry closes it, and a short click opens it once (not open and shut again).
    await rightClick();
    await entry.click();
    assert.equal(await page.locator(statsHost).count(), 0);
    await rightClick();
    await entry.click();
    assert.equal(await page.locator(statsHost).count(), 1);
    // The fake player of this page does not say that it plays the video: the panel says so.
    const list = page.locator(`${statsHost} .rows`).last();
    assert.equal(await page.locator(`${statsHost} .rows`).first().textContent(), "这个视频现在由 B 站自己的播放器播放。");
    assert.equal(await list.isHidden(), true);
    // BTR plays, and downloads from two nodes: 640 KiB and 160 KiB a second. A third node is
    // known and refused.
    await page.evaluate(() => {
      const container = document.querySelector(".bpx-player-container");
      container.dataset.btrMseActive = "true";
      const { onTransfer, onState } = __userscriptTest.calls.at(-1).options;
      onState({ playerState: "ready", quality: "720P", bufferedAhead: 12, cdnHosts: [
        { host: "upos-btr-video.bilivideo.com", state: "healthy" }, { host: "upos-btr-audio.bilivideo.com", state: "healthy" }, { host: "upos-btr-slow.bilivideo.com", state: "blocked" }] });
      const video = onTransfer({ phase: "start", kind: "video", url: "https://upos-btr-video.bilivideo.com/v.m4s", totalBytes: 4 << 20 });
      const audio = onTransfer({ phase: "start", kind: "audio", url: "https://upos-btr-audio.bilivideo.com/a.m4s", totalBytes: 1 << 20 });
      const feed = setInterval(() => {
        onTransfer({ phase: "progress", id: video, bytes: 64 * 1024 });
        onTransfer({ phase: "progress", id: audio, bytes: 16 * 1024 });
      }, 100);
      window.__statsEnd = () => {
        clearInterval(feed);
        onTransfer({ phase: "done", id: video });
        onTransfer({ phase: "done", id: audio });
        delete container.dataset.btrMseActive;
      };
    });
    await page.waitForTimeout(1300);
    const sizeEarly = await page.locator(`${statsHost} .panel`).boundingBox();
    await page.waitForTimeout(2100);
    // Every row a name and one value. The row of the bitrate coming up is not there, as the
    // fake player does not know it.
    const shown = await list.locator(".row").evaluateAll(rows => Object.fromEntries(rows.filter(row => !row.hidden && row.querySelector(".name").textContent)
      .map(row => [row.querySelector(".name").textContent.replace(":", ""), row.querySelector(".text").textContent])));
    for (const name of ["下载速度", "节点"]) {
      assert.ok(/^\d+ KB\/s$/.test(shown[name]) && parseInt(shown[name], 10) >= 400 && parseInt(shown[name], 10) <= 1100, `${name} reads ${shown[name]}`);
      delete shown[name];
    }
    assert.deepEqual(shown, { 接管方式: "全接管", 画面: "1280 x 720@25 [AV1]", 平均码率: "0.4 Mbps", 分段: "5 / 80", 丢帧: "0 / 0", 卡顿: "1 次", 缓冲: "12 / 45 秒", 线程: "2 / 16" });
    assert.equal(/，/.test(await page.locator(`${statsHost} .panel`).textContent()), false, "a value is two things joined by a comma");
    assert.ok((await page.locator(`${statsHost} .graph polyline`).first().getAttribute("points")).split(" ").length >= 2, "no line on the graph of the speed");
    assert.equal(await page.locator(`${statsHost} .cells i`).count(), 2);
    // The nodes stay in the order BTR knows them in, whatever they bring.
    const nodes = await list.locator(".node").evaluateAll(names => names.map(name => [name.textContent, Number(name.nextElementSibling.style.getPropertyValue("--at")), name.nextElementSibling.nextElementSibling.textContent]));
    assert.deepEqual(nodes.map(([name]) => name), ["btr-video", "btr-audio", "btr-slow"]);
    assert.ok(nodes[0][1] === 1 && nodes[1][1] > .2 && nodes[1][1] < .3 && nodes[2][2] === "已屏蔽", JSON.stringify(nodes));
    // Nothing moved while the numbers changed.
    assert.deepEqual(await page.locator(`${statsHost} .panel`).boundingBox(), sizeEarly, "the panel changed its size with its numbers");
    // Bilibili's own 视频统计信息 panel is as its player wrote it.
    assert.equal(await page.locator(".bpx-player-info-panel").textContent(), "Video Host:native-video.bilivideo.com");
    await page.evaluate(() => window.__statsEnd());
    // Its own button closes it.
    await page.locator(`${statsHost} .close`).click();
    assert.equal(await page.locator(statsHost).count(), 0);
    // 运行状态 in the settings panel has an arrow: it opens BTR 统计信息, and the settings close.
    await openSettings(page);
    await panel.waitFor();
    assert.equal(await panel.locator(".run-state svg").isVisible(), true);
    await panel.locator(".run-state").click();
    await page.locator(settingsHost).waitFor({ state: "detached" });
    assert.equal(await page.locator(statsHost).count(), 1);
    // Switched off, BTR adds nothing to the menu, and the open panel goes.
    await openSettings(page);
    await panel.waitFor();
    await panel.locator("#enabled").uncheck({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().enabled === false);
    await page.keyboard.press("Escape");
    await page.locator(settingsHost).waitFor({ state: "detached" });
    await page.locator(statsHost).waitFor({ state: "detached" });
    await rightClick();
    assert.equal(await entry.count(), 0);
    await openSettings(page);
    await panel.waitFor();
    await panel.locator("#enabled").check({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().enabled === true);
    console.log("PASS BTR 统计信息：右键菜单里有入口，按久一点也能打开；面板独立浮在播放器上，每行一个值，数字变化时不晃动；设置里的运行状态有箭头能打开它；B 站自己的统计面板不再被改动");

    // Closing stops the status polling; opening again starts clean.
    await page.keyboard.press("Escape");
    await page.locator(settingsHost).waitFor({ state: "detached" });
    const requests = await page.evaluate(() => __userscriptTest.statusRequests);
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate(() => __userscriptTest.statusRequests), requests, "no polling after close");
    await openSettings(page);
    await panel.waitFor();
    assert.equal(await panel.locator("#auto-concurrency").isChecked(), false);
    assert.equal(await panel.locator("#thread-value").textContent(), "16");
    await openSettings(page);
    await page.locator(settingsHost).waitFor({ state: "detached" });
    await openSettings(page);
    await page.locator(`${settingsHost} .btr-backdrop`).click({ position: { x: 20, y: 20 } });
    await page.locator(settingsHost).waitFor({ state: "detached" });
    console.log("PASS 菜单再点一次、Esc、点空白处都能关闭，关闭后不再轮询");

    // Issue #8: the page's own top layer (an open popover, or a modal dialog of the page)
    // must not cover the settings or take the click on "关闭". The button also stays in
    // reach when the window is too short for the whole panel.
    const clickClose = async (target) => {
      const box = await target.locator(`${settingsHost} .btr-close`).boundingBox();
      await target.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await target.locator(settingsHost).waitFor({ state: "detached", timeout: 3000 });
    };
    for (const cover of ["popover", "dialog"]) {
      await page.evaluate((kind) => {
        window.__coverClicks = 0;
        const node = document.createElement(kind === "dialog" ? "dialog" : "div");
        node.id = "page-cover";
        node.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;border:0;background:rgba(0,128,255,.05)";
        node.addEventListener("click", () => { window.__coverClicks += 1; });
        document.body.append(node);
        if (kind === "dialog") node.showModal();
        else { node.popover = "manual"; node.showPopover(); }
      }, cover);
      await openSettings(page);
      await page.locator(`${settingsHost} .btr-popup`).waitFor();
      await clickClose(page);
      assert.equal(await page.evaluate(() => window.__coverClicks), 0, `the page's ${cover} took the click`);
      await page.evaluate(() => { const node = document.getElementById("page-cover"); if (node.open) node.close(); else node.hidePopover?.(); node.remove(); });
    }
    await page.setViewportSize({ width: 1100, height: 480 });
    await openSettings(page);
    await page.locator(`${settingsHost} .btr-popup`).waitFor();
    const shortBox = await page.locator(`${settingsHost} .btr-close`).boundingBox();
    assert.ok(shortBox.y + shortBox.height <= 480, "关闭 is below the bottom of a short window");
    // 恢复默认设置 is at the bottom beside it, of the same height, on the first page as on every other.
    const resetBox = await page.locator(`${settingsHost} #reset-settings`).boundingBox();
    assert.ok(resetBox && Math.abs(resetBox.y - shortBox.y) < 1 && Math.abs(resetBox.height - shortBox.height) < 1 && resetBox.x + resetBox.width <= shortBox.x, "恢复默认设置 is not in reach beside 关闭");
    // In a window this short a question mark can be at the top of the panel with no room for
    // its bubble above: the bubble opens under the mark, still inside the panel.
    const shortPanel = page.locator(`${settingsHost} .btr-popup`);
    await showTab(shortPanel, "features");
    const topHelp = shortPanel.locator(".row", { has: page.locator("#episode-enabled") }).locator(".row-help");
    await topHelp.evaluate((node) => node.closest(".row").scrollIntoView({ block: "start" }));
    await topHelp.hover();
    assert.deepEqual(await bubble(topHelp), { shown: true, low: true, inside: true });
    await clickClose(page);
    await page.setViewportSize({ width: 1100, height: 900 });
    console.log("PASS 页面自己的弹层或模态框开着时设置页仍在最上层，窗口很矮时“关闭”也点得到");

    // A second tab follows changes and a reload keeps them.
    const second = await context.newPage();
    second.on("pageerror", error => errors.push(error.message));
    await second.goto(origin);
    await second.waitForFunction(() => window.__biliThreadRipperDebug?.getSettings().concurrency === 16);
    await openSettings(second);
    const secondPanel = second.locator(`${settingsHost} .btr-popup`);
    await secondPanel.waitFor();
    assert.equal(await themeOf(secondPanel), "light");
    await chooseTheme(second, secondPanel, "dark");
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().theme === "dark");
    await unfold(secondPanel);
    await secondPanel.locator('input[name="mode"][value="overseas"]').check({ force: true });
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().mode === "overseas");
    await page.goto(origin);
    await page.waitForFunction(() => window.__biliThreadRipperDebug?.getSettings().mode === "overseas");
    assert.equal((await settingsOf(page)).theme, "dark", "theme survives reload");
    assert.deepEqual(await settingsOf(page).then(value => [value.concurrency, value.autoConcurrency]), [16, false]);
    console.log("PASS 另一个标签页同步设置，刷新后设置保留");

    // "自定义" in the gear menu opens the panel on the custom servers. Known servers are
    // ticked, others typed in; only Bilibili's video servers are taken, and what is typed
    // there does not reach the player's keyboard shortcuts.
    await page.evaluate(() => { window.__pageKeys = 0; document.addEventListener("keydown", () => { window.__pageKeys += 1; }); });
    await page.locator('#__bilibili_thread_ripper_native_settings__ input[name="btr-native-mode"][value="custom"]').check({ force: true });
    await panel.waitFor();
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().mode === "custom");
    await panel.locator("#custom-hosts").waitFor();
    assert.equal(await panel.locator("#custom-count").textContent(), "0");
    assert.equal(await panel.locator("#custom-empty").isVisible(), true);
    await panel.locator('#known-hosts input[value="upos-sz-mirrorcos.bilivideo.com"]').check();
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().customHosts.join() === "upos-sz-mirrorcos.bilivideo.com");
    await panel.locator("#host-input").pressSequentially("example.com");
    await panel.locator("#host-input").press("Enter");
    assert.match(await panel.locator("#host-error").textContent(), /不是 B 站/);
    await panel.locator("#host-input").fill("");
    await panel.locator("#host-input").pressSequentially("https://CN-GDFS-CT-01-01.bilivideo.com:4483/x");
    await panel.locator("#host-form button").click();
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().customHosts.join() === "upos-sz-mirrorcos.bilivideo.com,cn-gdfs-ct-01-01.bilivideo.com");
    assert.equal(await panel.locator("#custom-count").textContent(), "2");
    assert.equal(await panel.locator(".manual-host span").textContent(), "cn-gdfs-ct-01-01.bilivideo.com");
    assert.equal(await page.evaluate(() => window.__pageKeys), 0, "keys typed into the panel reached the page");
    await panel.locator(".manual-host button").click();
    await page.waitForFunction(() => __biliThreadRipperDebug.getSettings().customHosts.join() === "upos-sz-mirrorcos.bilivideo.com");
    await page.keyboard.press("Escape");
    await page.locator(settingsHost).waitFor({ state: "detached" });
    console.log("PASS 自定义服务器：齿轮菜单打开设置，勾选已知服务器、手动添加和删除，只收 B 站视频服务器，输入不触发播放器快捷键");

    // A manager that runs the script outside the page: the accelerator is injected into the
    // page once and the manager's menu entry opens the same settings page.
    const isolated = await (await browser.newContext()).newPage();
    isolated.on("pageerror", error => errors.push(error.message));
    await isolated.goto(`${origin}?mode=sandbox`);
    await isolated.waitForFunction(() => window.__biliThreadRipperDebug && document.documentElement.hasAttribute("data-btr-userscript"));
    assert.deepEqual(await isolated.evaluate(() => [__userscriptTest.injected, __userscriptTest.menus.map(item => item.name)]), [1, ["线程撕裂者设置"]]);
    await isolated.evaluate(() => __userscriptTest.menus[0].callback());
    await isolated.locator(`${settingsHost} .btr-popup`).waitFor();
    await isolated.evaluate(() => __userscriptTest.menus[0].callback());
    await isolated.locator(settingsHost).waitFor({ state: "detached" });
    console.log("PASS 油猴在独立环境运行时：核心只注入页面一次，油猴菜单“线程撕裂者设置”能打开和关闭设置页");

    // Settings in the manager's storage, shared by every bilibili subdomain. Separate browser
    // contexts stand in for subdomains: each has its own localStorage, all share the store.
    const gmStores = new Map();
    const gmStore = { get: key => gmStores.get("1")?.get(key) };
    const gmPages = new Set();
    const managerTab = async (seed) => {
      const context = await browser.newContext();
      if (seed) await context.addInitScript(value => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("BTR_Userscript.sync", value); sessionStorage.setItem("seeded", "1"); } }, JSON.stringify(seed));
      await context.exposeBinding("__gmCall", async (source, op, key, value, storeId = "1") => {
        if (!gmStores.has(storeId)) gmStores.set(storeId, new Map());
        const store = gmStores.get(storeId);
        if (op === "get") return store.get(key);
        const old = store.get(key);
        store.set(key, value);
        for (const other of gmPages) {
          if (other === source.page || other.isClosed()) continue;
          await other.evaluate(([name, before, after, id]) => { if (window.__gmStoreId === id) __gmListeners.filter(item => item.key === name).forEach(item => item.callback(name, before, after, true)); }, [key, old, value, storeId]).catch(() => {});
        }
      });
      const tab = await context.newPage();
      tab.on("pageerror", error => errors.push(error.message));
      gmPages.add(tab);
      return tab;
    };
    const modeOf = (target, mode) => target.waitForFunction(value => window.__biliThreadRipperDebug?.getSettings().mode === value, mode);
    // An empty manager ignores a previous manager's local copy and starts with defaults.
    const space = await managerTab({ mode: "overseas", autoConcurrency: false, concurrency: 16 });
    await space.goto(`${origin}?gm=live`);
    await modeOf(space, "mainland");
    await space.waitForFunction(() => JSON.parse(localStorage.getItem("BTR_Userscript.sync") || "{}").mode === "mainland");
    assert.equal(JSON.parse(gmStore.get("sync")).mode, "mainland");
    // Existing settings in this manager still win over a stale local copy. Settings that
    // earlier versions left (the status notice, 显示错误, the Debug message filters and Debug
    // 模式) are removed from the store.
    const retired = { statusNotice: true, errorNotices: true, debugCategories: { download: false }, debugNotices: true };
    const leftover = () => Object.keys(retired).filter(key => key in JSON.parse(gmStore.get("sync")));
    gmStores.get("1").set("sync", JSON.stringify({ mode: "overseas", autoConcurrency: false, concurrency: 16, ...retired }));
    await space.goto(`${origin}?gm=live`);
    await modeOf(space, "overseas");
    for (let i = 0; i < 50 && leftover().length; i += 1) await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(leftover(), [], "old settings were left in the store");
    assert.equal(JSON.parse(gmStore.get("sync")).mode, "overseas");
    assert.equal(JSON.parse(await space.evaluate(() => localStorage.getItem("BTR_Userscript.sync"))).mode, "overseas");
    // Another subdomain, with nothing in its own localStorage, reads the same settings.
    const video = await managerTab();
    await video.goto(`${origin}?gm=live`);
    await modeOf(video, "overseas");
    assert.deepEqual(await settingsOf(video).then(value => [value.autoConcurrency, value.concurrency]), [false, 16]);
    // A change on one shows on the other at once, is stored for both, and each subdomain keeps
    // a copy in its own localStorage. A reload keeps it.
    await openSettings(space);
    const spacePanel = space.locator(`${settingsHost} .btr-popup`);
    await spacePanel.waitFor();
    await unfold(spacePanel);
    await openSettings(video);
    await video.emulateMedia({ colorScheme: "dark" });
    const videoPanel = video.locator(`${settingsHost} .btr-popup`);
    await chooseTheme(space, spacePanel, "light");
    await video.waitForFunction(() => __biliThreadRipperDebug.getSettings().theme === "light");
    assert.equal(await videoPanel.getAttribute("data-theme"), "light", "GM changes update an open panel on another subdomain");
    assert.equal(JSON.parse(gmStore.get("sync")).theme, "light");
    await chooseTheme(space, spacePanel, "auto");
    await video.waitForFunction(() => __biliThreadRipperDebug.getSettings().theme === "auto");
    assert.equal(await videoPanel.getAttribute("data-theme"), "dark", "auto resolves against each tab's own system preference");
    await video.keyboard.press("Escape");
    await spacePanel.locator('input[name="mode"][value="mainland"]').check({ force: true });
    await modeOf(video, "mainland");
    assert.equal(JSON.parse(gmStore.get("sync")).mode, "mainland");
    assert.equal(JSON.parse(await video.evaluate(() => localStorage.getItem("BTR_Userscript.sync"))).mode, "mainland", "the other subdomain's copy follows");
    await video.goto(`${origin}?gm=live`);
    await modeOf(video, "mainland");
    // A manager that does not report other tabs' changes: the tab reads the storage again
    // when it comes back.
    const plain = await managerTab();
    await plain.goto(`${origin}?gm=plain`);
    await modeOf(plain, "mainland");
    await spacePanel.locator('input[name="mode"][value="overseas"]').check({ force: true });
    await modeOf(video, "overseas");
    assert.equal(await settingsOf(plain).then(value => value.mode), "mainland");
    await plain.evaluate(() => dispatchEvent(new Event("focus")));
    await modeOf(plain, "overseas");
    // The same when the manager runs the script outside the page and injects it.
    const injectedTab = await managerTab();
    await injectedTab.goto(`${origin}?mode=sandbox&gm=live`);
    await modeOf(injectedTab, "overseas");
    await spacePanel.locator('input[name="mode"][value="mainland"]').check({ force: true });
    await modeOf(injectedTab, "mainland");
    // The diagnostic report names the manager (here one that describes itself like
    // Violentmonkey in its "content" mode), its version and injection mode.
    assert.equal(JSON.parse(await injectedTab.evaluate(() => __biliThreadRipperDebug.report())).scriptManager, "Violentmonkey 2.49.0 content");
    // Moving to another manager starts independently, even with a current local copy.
    await spacePanel.locator('input[name="mode"][value="custom"]').check({ force: true });
    await modeOf(video, "custom");
    await video.goto(`${origin}?gm=live&gmstore=2`);
    await modeOf(video, "mainland");
    await video.waitForFunction(() => JSON.parse(localStorage.getItem("BTR_Userscript.sync") || "{}").mode === "mainland");
    assert.equal(JSON.parse(gmStores.get("2").get("sync")).mode, "mainland");
    await video.goto(`${origin}?gm=live`);
    await modeOf(video, "custom");
    assert.equal(JSON.parse(gmStores.get("1").get("sync")).mode, "custom");
    // A manager whose storage never answers must not keep the settings, and so the takeover,
    // from loading: after three seconds this site's localStorage is used as before.
    const silentContext = await browser.newContext();
    await silentContext.addInitScript(() => localStorage.setItem("BTR_Userscript.sync", JSON.stringify({ mode: "overseas" })));
    const silent = await silentContext.newPage();
    silent.on("pageerror", error => errors.push(error.message));
    const silentStarted = Date.now();
    await silent.goto(`${origin}?gm=silent`);
    await silent.waitForFunction(() => window.__biliThreadRipperDebug?.getSettings().mode === "overseas", null, { timeout: 8000 });
    assert.ok(Date.now() - silentStarted < 6000);
    console.log("PASS 管理器设置独立：不导入 localStorage，切回原管理器保留设置，旧版留下的设置会删掉；跨子域与标签页同步、诊断和 localStorage 故障回退正常");

    // The Canary alone: its own entry in the manager's menu, a yellow mark by the version and
    // its channel in the diagnostic report.
    const canaryOnly = await (await browser.newContext()).newPage();
    canaryOnly.on("pageerror", error => errors.push(error.message));
    await canaryOnly.goto(`${origin}?mode=sandbox&scripts=canary`);
    await canaryOnly.waitForFunction(() => window.__biliThreadRipperDebug && document.documentElement.hasAttribute("data-btr-userscript"));
    assert.deepEqual(await canaryOnly.evaluate(() => [__userscriptTest.injected, __userscriptTest.menus.map(item => item.name)]), [1, ["线程撕裂者 Canary 设置"]]);
    assert.equal(JSON.parse(await canaryOnly.evaluate(() => __biliThreadRipperDebug.report())).channel, "canary");
    await openSettings(canaryOnly);
    const canaryPanel = canaryOnly.locator(`${settingsHost} .btr-popup`);
    await canaryPanel.waitFor();
    assert.equal(await canaryPanel.locator(".name .version").textContent(), `v${version}Canary`);
    assert.equal(await canaryPanel.locator("#also-running").isVisible(), false);
    // Both switched on, the released script first: only it runs, every settings request gets
    // exactly one answer, and its settings page asks for one of the two to go.
    const both = await managerTab();
    await both.goto(`${origin}?gm=live&scripts=both`);
    await modeOf(both, JSON.parse(gmStore.get("sync")).mode);
    assert.equal(await both.evaluate(() => document.documentElement.getAttribute("data-btr-also-running")), "canary");
    const replies = await both.evaluate(() => Object.values(__userscriptTest.replies));
    assert.ok(replies.length > 0 && replies.every(count => count === 1), `settings answers per request: ${replies}`);
    assert.equal(JSON.parse(await both.evaluate(() => __biliThreadRipperDebug.report())).channel, "stable");
    await openSettings(both);
    const bothPanel = both.locator(`${settingsHost} .btr-popup`);
    await bothPanel.waitFor();
    assert.equal(await bothPanel.locator(".version .canary").count(), 0);
    assert.match(await bothPanel.locator("#also-running").textContent(), /同时启用了。现在生效的是正式版，Canary没有运行/);
    console.log("PASS Canary：单独装时菜单、版本号和诊断都标明 Canary；和正式版同时开时只有一个在运行，设置请求只答一次，设置页提示只开一个");

    assert.deepEqual(errors, []);
    console.log("PASS 没有脚本错误");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
