// Runs wherever the userscript manager puts the script. The accelerator itself has to run in
// the bilibili page, so pageCode is injected as a script element into the page's own world.
// With any @grant, Tampermonkey and Violentmonkey wrap window in a sandbox; in content-script
// modes (Violentmonkey's "content" mode, and Userscripts on macOS/iPadOS Safari) window is the
// isolated content world and unsafeWindow may be absent or equal to that isolated window, so
// injecting into the page is the only reliable way to reach Bilibili's player and fetch.
const LOADED = "data-btr-userscript";
// Which of the two scripts this is: the released one, or the Canary built from main.
const CHANNEL = "__BTR_CHANNEL__" === "canary" ? "canary" : "stable";
// Left on the page by the one of the two that found the other already running.
const ALSO_RUNNING = "data-btr-also-running";

// Which manager runs the script, its version and injection mode, for the diagnostic report
// (Tampermonkey and Violentmonkey both describe themselves in GM_info).
const MANAGER_MARK = "data-btr-userscript-manager";
function describeManager() {
  try {
    const info = typeof GM_info === "object" && GM_info ? GM_info : null;
    return info ? [info.scriptHandler, info.version, info.injectInto].filter(Boolean).map(String).join(" ").slice(0, 80) : "";
  } catch (_error) { return ""; }
}

// The settings live in the manager's storage, which every bilibili subdomain shares; this
// site's localStorage is separate on each one, so a setting changed on space.bilibili.com
// never reached the video pages. Only this side of the script can use the manager's storage:
// the page code (storage-shim.js) asks for it with events carrying JSON text. An empty
// manager starts with defaults; localStorage is only a fallback, never a migration source.
const STORAGE_MARK = "data-btr-userscript-storage";
const manager = typeof GM !== "undefined" && typeof GM?.getValue === "function" && typeof GM?.setValue === "function" ? GM : null;
const managerReportsChanges = typeof GM_addValueChangeListener === "function";

function answerPage(type, message) {
  document.dispatchEvent(new CustomEvent(type, { detail: JSON.stringify(message) }));
}

function serveStorage() {
  const read = async (area) => {
    const stored = await manager.getValue(area);
    return typeof stored === "string" ? stored : "{}";
  };
  // One request at a time: a change reads what is stored and writes it back.
  let queue = Promise.resolve();
  document.addEventListener("btr-userscript-storage-request", (event) => {
    let request = null;
    try { request = JSON.parse(event.detail); } catch (_error) { return; }
    if (!request || !["sync", "local"].includes(request.area)) return;
    queue = queue.then(async () => {
      let value = {};
      try { value = JSON.parse(await read(request.area)) || {}; } catch (_error) {}
      if (request.op === "set") Object.assign(value, request.items);
      else if (request.op === "remove") for (const key of [].concat(request.keys)) delete value[key];
      if (request.op === "set" || request.op === "remove") await manager.setValue(request.area, JSON.stringify(value));
      answerPage("btr-userscript-storage-reply", { id: request.id, value });
    }).catch((error) => answerPage("btr-userscript-storage-reply", { id: request.id, error: String(error?.message || error) }));
  });
  if (managerReportsChanges) {
    for (const area of ["sync", "local"]) {
      GM_addValueChangeListener(area, (_name, _oldValue, value, remote) => {
        if (remote) answerPage("btr-userscript-storage-change", { area, value: typeof value === "string" ? value : "{}" });
      });
    }
  }
}

function injected() {
  return document.documentElement?.hasAttribute(LOADED) === true;
}

function inject() {
  const source = `(${pageCode})();`;
  // Prefer the manager's own injection, which also works on pages with a strict CSP.
  if (typeof GM_addElement === "function") {
    try { GM_addElement(document.documentElement, "script", { textContent: source })?.remove?.(); }
    catch (_error) {}
  }
  if (injected()) return;
  const script = document.createElement("script");
  script.textContent = source;
  document.documentElement.append(script);
  script.remove();
  // Only fall back to running in-place if the manager explicitly put us in the page world
  // and inline script injection was blocked (e.g. strict CSP without GM_addElement).
  if (!injected() && typeof GM_info === "object" && GM_info?.injectInto === "page") pageCode();
  if (!injected()) console.error("BTR: 无法在页面里启动线程撕裂者");
}

function start() {
  // The released script and the Canary may both be installed and switched on. Only the one
  // that starts first runs: two would answer every settings request from two different
  // stores. The other leaves its mark for the settings page, which asks for one to go.
  if (injected()) {
    document.documentElement.setAttribute(ALSO_RUNNING, CHANNEL);
    return;
  }
  if (manager) serveStorage();
  // The page code reads this mark once, when it starts, to know whether its settings go
  // through the manager ("live": the manager also reports other tabs' changes).
  if (manager) document.documentElement.setAttribute(STORAGE_MARK, managerReportsChanges ? "manager live" : "manager");
  const described = describeManager();
  if (described) document.documentElement.setAttribute(MANAGER_MARK, described);
  inject();
}

if (document.documentElement) start();
else {
  const observer = new MutationObserver(() => {
    if (!document.documentElement) return;
    observer.disconnect();
    start();
  });
  observer.observe(document, { childList: true });
}

// The script runs in bilibili's iframes too; the manager menu entry stays one per tab.
let topLevelFrame = true;
try { topLevelFrame = window.self === window.top; } catch (_error) {}
if (typeof GM_registerMenuCommand === "function" && topLevelFrame) {
  GM_registerMenuCommand(CHANNEL === "canary" ? "线程撕裂者 Canary 设置" : "线程撕裂者设置", () => document.dispatchEvent(new CustomEvent("btr-userscript-open-settings")));
}
