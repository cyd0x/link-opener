// Link Opener - background service worker

const DEFAULTS = { enabled: false, maxTabs: 15, delayMs: 500, skipSameSite: true, closeDuplicates: true };
let runId = 0; // used to cancel a run that is in progress

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Duplicate tab closing -------------------------------------------------
// Google gives several different redirect links for the same site, so duplicates can
// only be detected once each tab has loaded and landed on its real address.
const runs = new Map();   // runId -> { seen: Set of page keys }
const tabRun = new Map(); // tabId -> runId (tabs still waiting to land)

function classifyUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch (e) {
    return { skip: true };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { skip: true };
  if (u.hostname.split(".").includes("google")) return { wait: true }; // still on a Google redirect page
  const drop = /^(utm_|fbclid|gclid|ref$|ref_src)/i;
  const params = [...u.searchParams.entries()].filter(([k]) => !drop.test(k)).sort();
  const search = params.length ? "?" + params.map(([k, v]) => k + "=" + v).join("&") : "";
  const host = u.hostname.replace(/(^|\.)(www|m)\./, "$1"); // en.m.wikipedia.org -> en.wikipedia.org
  const path = u.pathname.replace(/\/+$/, "");
  return { key: host + path + search }; // hash is ignored on purpose
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  const runId = tabRun.get(tabId);
  if (runId === undefined) return;
  const c = classifyUrl(tab.url || "");
  if (c.wait) return; // keep waiting for the redirect to finish
  tabRun.delete(tabId);
  const run = runs.get(runId);
  if (!run || c.skip) return;
  if (run.seen.has(c.key)) {
    if (!tab.active) chrome.tabs.remove(tabId).catch(() => {}); // never close a tab you're looking at
  } else {
    run.seen.add(c.key);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => tabRun.delete(tabId));
// ----------------------------------------------------------------------------

function updateBadge(enabled) {
  chrome.action.setBadgeText({ text: enabled ? "ON" : "OFF" });
  chrome.action.setBadgeBackgroundColor({ color: enabled ? "#2e7d32" : "#757575" });
}

// Always start switched OFF (prevents surprise tab floods after a browser restart)
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.local.set({ enabled: false });
  updateBadge(false);
});
chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.local.set({ enabled: false });
  updateBadge(false);
});

// This function runs INSIDE the web page (injected). It must be self-contained.
function collectLinks(skipSameSite) {
  const SECOND_LEVEL = ["co", "com", "org", "net", "gov", "edu", "ac"];
  const GOOGLE_EXTRA = [
    "gstatic.com", "googleusercontent.com", "googleadservices.com",
    "googlesyndication.com", "doubleclick.net",
  ];
  const baseDomain = (host) => {
    const parts = host.replace(/^www\./, "").split(".");
    if (parts.length <= 2) return parts.join(".");
    const n =
      parts[parts.length - 1].length === 2 &&
      SECOND_LEVEL.includes(parts[parts.length - 2])
        ? 3
        : 2;
    return parts.slice(-n).join(".");
  };
  // google.com, google.com.ng, about.google, accounts.google.com ...
  const isGoogleFamily = (host) => host.split(".").includes("google");

  const pageUrl = new URL(location.href);
  const pageBase = baseDomain(pageUrl.hostname);
  const pageIsGoogle = isGoogleFamily(pageUrl.hostname);

  const sameSite = (host) => {
    if (baseDomain(host) === pageBase) return true;
    if (pageIsGoogle) {
      return isGoogleFamily(host) || GOOGLE_EXTRA.includes(baseDomain(host));
    }
    return false;
  };

  // Google sometimes wraps results as google.com/url?q=<real link>. Unwrap them.
  const unwrap = (u) => {
    if (isGoogleFamily(u.hostname) && (u.pathname === "/url" || u.pathname === "/goto")) {
      const target = u.searchParams.get("q") || u.searchParams.get("url");
      if (target) {
        try {
          return new URL(target);
        } catch (e) {
          /* not a valid URL, keep the original */
        }
      }
    }
    return u;
  };

  const noHash = (u) => {
    const c = new URL(u.href);
    c.hash = "";
    return c.href;
  };

  const stats = { anchors: 0, shadowRoots: 0, nonWeb: 0, hidden: 0, sameSite: 0, duplicate: 0, sameSiteHosts: [] };

  // Collect links, including ones hidden inside open shadow roots (used by some modern pages)
  const anchors = [];
  const walk = (root) => {
    root.querySelectorAll("a[href]").forEach((a) => anchors.push(a));
    root.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot) {
        stats.shadowRoots++;
        walk(el.shadowRoot);
      }
    });
  };
  walk(document);
  stats.anchors = anchors.length;

  const seen = new Set([noHash(pageUrl)]); // never reopen the current page
  const links = [];

  for (const a of anchors) {
    let u;
    try {
      u = unwrap(new URL(a.href));
    } catch (e) {
      stats.nonWeb++;
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") { stats.nonWeb++; continue; } // mailto:, javascript:, etc.
    if (!a.getClientRects().length) { stats.hidden++; continue; } // hidden links
    const isResultRedirect =
      isGoogleFamily(u.hostname) && u.pathname === "/goto" && u.searchParams.has("url");
    if (skipSameSite && !isResultRedirect && sameSite(u.hostname)) {
      stats.sameSite++;
      if (stats.sameSiteHosts.length < 4 && !stats.sameSiteHosts.includes(u.hostname)) stats.sameSiteHosts.push(u.hostname);
      continue; // the site's own navigation
    }
    const key = noHash(u);
    if (seen.has(key)) { stats.duplicate++; continue; } // duplicates
    seen.add(key);
    links.push(key);
  }
  return { links, stats };
}

// report() is called exactly once: after links are collected (or on error)
async function openLinksInner(tabId, report) {
  const myRun = ++runId;
  const s = await chrome.storage.local.get(DEFAULTS);
  if (s.closeDuplicates) runs.set(myRun, { seen: new Set() });
  for (const k of [...runs.keys()]) if (k < myRun - 5) runs.delete(k);

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (e) {
    report({ ok: false, error: "Could not find the current tab." });
    return;
  }

  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectLinks,
      args: [s.skipSameSite],
    });
  } catch (e) {
    report({
      ok: false,
      error: "Chrome doesn't allow extensions to run on this page (e.g. chrome:// pages or the Web Store).",
    });
    return;
  }

  const out = (results && results[0] && results[0].result) || { links: [], stats: null };
  const all = out.links;
  const links = all.slice(0, s.maxTabs);
  report({ ok: true, found: all.length, willOpen: links.length, stats: out.stats });

  for (let i = 0; i < links.length; i++) {
    if (myRun !== runId) break; // cancelled by a newer run or by switching OFF
    const { enabled } = await chrome.storage.local.get({ enabled: false });
    if (!enabled) break;
    try {
      const nt = await chrome.tabs.create({
        url: links[i],
        active: false, // keep focus on the current page
        index: tab.index + 1 + i, // keep tabs in page order, next to the original
        windowId: tab.windowId,
      });
      if (s.closeDuplicates && nt && nt.id != null) tabRun.set(nt.id, myRun);
    } catch (e) {
      /* ignore a single failed tab and carry on */
    }
    await sleep(s.delayMs);
  }
}

// Wrapper: guarantees the popup always gets exactly one reply, even on an unexpected error
async function openLinks(tabId, report) {
  let reported = false;
  const once = (r) => {
    if (!reported) {
      reported = true;
      report(r);
    }
  };
  try {
    await openLinksInner(tabId, once);
  } catch (e) {
    once({ ok: false, error: "Unexpected error: " + ((e && e.message) || e) });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "setEnabled") {
    chrome.storage.local.set({ enabled: msg.enabled }).then(() => {
      updateBadge(msg.enabled);
      if (msg.enabled) {
        openLinks(msg.tabId, sendResponse);
      } else {
        runId++; // cancel any run in progress
        sendResponse({ ok: true, stopped: true });
      }
    });
    return true; // async response
  }

  if (msg.type === "runNow") {
    chrome.storage.local.get({ enabled: false }).then(({ enabled }) => {
      if (!enabled) {
        sendResponse({ ok: false, error: "Switch the extension ON first." });
        return;
      }
      openLinks(msg.tabId, sendResponse);
    });
    return true;
  }
});
