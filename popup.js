const $ = (id) => document.getElementById(id);
const DEFAULTS = { enabled: false, maxTabs: 15, delayMs: 500, skipSameSite: true, closeDuplicates: true };

const clamp = (v, min, max, fallback) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab && tab.id;
}

function showResult(res) {
  if (!res) return ($("status").textContent = "");
  if (res.stopped) return ($("status").textContent = "Switched OFF. Any opening in progress was stopped.");
  if (!res.ok) return ($("status").textContent = res.error || "Something went wrong.");
  if (res.found > 0) {
    $("status").textContent = `Found ${res.found} links. Opening ${res.willOpen} in new tabs...`;
    return;
  }
  const st = res.stats;
  let msg = "No usable links found on this page.";
  if (st) {
    msg +=
      `\nDebug: ${st.anchors} links on page; ${st.hidden} hidden, ${st.nonWeb} not web links, ` +
      `${st.sameSite} same-site${st.sameSiteHosts.length ? " (" + st.sameSiteHosts.join(", ") + ")" : ""}, ` +
      `${st.duplicate} duplicates, ${st.shadowRoots} shadow roots.`;
  }
  $("status").textContent = msg;
}

async function saveSettings() {
  const maxTabs = clamp($("maxTabs").value, 1, 50, DEFAULTS.maxTabs);
  const delayMs = clamp($("delayMs").value, 100, 5000, DEFAULTS.delayMs);
  $("maxTabs").value = maxTabs;
  $("delayMs").value = delayMs;
  await chrome.storage.local.set({ maxTabs, delayMs, skipSameSite: $("skipSameSite").checked, closeDuplicates: $("closeDuplicates").checked });
}

async function init() {
  const s = await chrome.storage.local.get(DEFAULTS);
  $("enabled").checked = s.enabled;
  $("maxTabs").value = s.maxTabs;
  $("delayMs").value = s.delayMs;
  $("skipSameSite").checked = s.skipSameSite;
  $("closeDuplicates").checked = s.closeDuplicates;
  $("runNow").disabled = !s.enabled;

  ["maxTabs", "delayMs", "skipSameSite", "closeDuplicates"].forEach((id) => $(id).addEventListener("change", saveSettings));

  $("enabled").addEventListener("change", async () => {
    await saveSettings();
    const enabled = $("enabled").checked;
    $("runNow").disabled = !enabled;
    $("status").textContent = enabled ? "Working..." : "";
    const res = await chrome.runtime.sendMessage({ type: "setEnabled", enabled, tabId: await activeTabId() });
    showResult(res);
  });

  $("runNow").addEventListener("click", async () => {
    await saveSettings();
    $("status").textContent = "Working...";
    const res = await chrome.runtime.sendMessage({ type: "runNow", tabId: await activeTabId() });
    showResult(res);
  });
}

init();
