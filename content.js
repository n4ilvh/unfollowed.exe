let scanning = false;
let diagnostics;
const MODAL = '[role="dialog"], [aria-modal="true"], dialog[open]';
function visible(node) {
  if (getComputedStyle(node).visibility === "hidden") return false;
  if (node.getClientRects().length) return true;
  return getComputedStyle(node).display === "contents" && Array.from(node.children).some(visible);
}
let openedListPath = null;
let scanGeneration = 0;
const followers = new Set();
const following = new Set();
let currentMode = "followers";
let scannedCount = 0;
let totalCount = 0;
let stuckCount = 0;
let totalMode = null;
let lastScannedCount = 0;
let lastGrowthAt = 0;
// A one-account discrepancy can be caused by Instagram count lag.
// Allow Instagram 25 seconds to load more accounts before treating a list
// as finished. This is elapsed time, not a count of timer callbacks.
const STALL_TIMEOUT_MS = 25000;
// Guard against saving a list that stopped halfway through loading.
const MIN_COMPLETENESS = 0.80;

// Totals read from the profile header ("945 followers") BEFORE the list is
// opened. This is the reliable source: once the dialog is open Instagram
// doesn't repeat the count anywhere we can read it.
const expectedTotals = { followers: 0, following: 0 };

// Paths that look like usernames to the regex but are really app routes.
const RESERVED_PATHS = new Set([
  "explore", "reels", "reel", "direct", "accounts", "stories", "p", "tv",
  "about", "legal", "privacy", "terms", "directory", "web", "api", "emails",
  "challenge", "nametag", "session", "oauth", "developer", "docs",
  "popular", "popular_users", "home", "inbox", "notifications", "search",
  "create", "saved", "settings", "login", "signup", "verified", "tags",
  "locations", "topics", "business", "help", "press", "jobs", "blog", "ads"
]);

// The user's own handle (saved by the popup). It sits in the page nav and
// must never be counted as a follower/following.
let ownUsername = "";
try {
  chrome.storage.local.get("username", (r) => {
    ownUsername = (r?.username || "").toLowerCase();
  });
} catch (e) {}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.command === "openList") {
    const request = ++scanGeneration;
    scanning = false;
    openListAndWait(message.mode, request).then(sendResponse, () =>
      sendResponse({ success: false, reason: "Could not open the Instagram list." }));
    return true;
  }

  if (message.command === "cancelScan") {
    scanGeneration++;
    scanning = false;
    closeDialog().catch(() => {});
    sendResponse?.({ ok: true });
    return;
  }

  if (message.command === "startScrolling") {
    scanGeneration++;
    const generation = scanGeneration;
    currentMode = message.mode || "followers";
    scannedCount = 0;
    totalCount = 0;
    stuckCount = 0;
    totalMode = null;
    lastScannedCount = 0;
    lastGrowthAt = Date.now();

    // Start this list from a clean slate so leftovers from an earlier or
    // aborted scan can't inflate the count.
    (currentMode === "followers" ? followers : following).clear();
    totalCount = expectedTotals[currentMode] || 0;
    totalMode = currentMode;

    console.log("Scrolling started for mode:", currentMode);

    diagnostics = { steps: 0, moved: 0, position: 0, range: 0, state: "Starting" };
    scanning = true;
    runScan(generation).catch(error => {
      if (generation !== scanGeneration) return;
      scanning = false;
      console.error("List scan failed", error);
      chrome.runtime.sendMessage({command: "scanError", error: "Could not scroll the list. Refresh Instagram and try again."});
    });

    sendResponse?.({ status: "scrolling started" });
  }

  if (message.command === "stopScrolling") {
    scanGeneration++;
    console.log("Scrolling stopped");
    scanning = false;

    chrome.runtime.sendMessage({
      command: "usernamesCollected",
      data: {
        followers: Array.from(followers),
        following: Array.from(following)
      },
      mode: currentMode,
      verified: false
    });
  }

  if (message.command === "closeDialog") {
    // Always answer, even on failure - background.js waits on this reply.
    closeDialog()
      .then((closed) => sendResponse?.({ closed }))
      .catch((err) => sendResponse?.({ closed: false, error: String(err) }));
    return true;
  }

  if (message.command === "resetData") {
    console.log("resetData received in content.js");
    followers.clear();
    following.clear();
    
    scannedCount = 0;
    totalCount = 0;
    stuckCount = 0;
    lastScannedCount = 0;
    lastGrowthAt = 0;
    totalMode = null;
  }

  if (message.action === "getProgress") {
    sendResponse?.({ scanned: scannedCount, total: totalCount });
  }
});

// ---------------------------------------------------------------------
// Finding + clicking the followers/following trigger
// ---------------------------------------------------------------------

// Tries several strategies to find the clickable element that opens the
// followers/following overlay. Returns the element, or null.
function findListTrigger(mode, scope = Array.from(document.querySelectorAll('main, [role="main"]')).find(visible) || document) {
  const isUsable = (el) => {
    if (el.closest(MODAL)) return false; // ignore dialog remnants
    if (el.offsetParent === null && getComputedStyle(el).position !== "fixed") {
      return false; // not actually visible/rendered
    }
    return true;
  };



  // Strategy 1/2: real hrefs, kept as a cheap first try in case Instagram
  // ever brings semantic links back. Harmless if they don't match.
  let el =
    scope.querySelector(`a[href$="/${mode}/"]`) ||
    scope.querySelector(`a[href$="/${mode}"]`);
  if (el && isUsable(el)) return el;

  const anchors = scope.querySelectorAll('a[href^="/"]');
  for (const a of anchors) {
    if (!isUsable(a)) continue;
    try {
      const path = new URL(a.getAttribute("href"), location.href).pathname;
      if (new RegExp(`^/[^/]+/${mode}/?$`).test(path)) return a;
    } catch (e) {}
  }

  // Strategy 3 (the one that actually matters here): Instagram renders
  // "945 followers" as plain text on a <span> with NO href - the click is
  // handled by a JS listener higher up the tree, not a real link. So
  // instead of hunting for a specific clickable wrapper, just find the
  // deepest element whose text matches and click IT directly - the click
  // will bubble up to whatever handler Instagram attached above it.
  const textRegex = new RegExp(`^[\\d,.\\s]*[kKmM]?\\s*${mode}$`, "i");
  const candidates = scope.querySelectorAll("span, div, a, button, li");
  let bestMatch = null;

  for (const candidate of candidates) {
    if (!isUsable(candidate)) continue;

    const text = (candidate.textContent || "").trim();

    if (text.length > 0 && text.length < 40 && /\d/.test(text) && textRegex.test(text)) {
      const hasMatchingChild = Array.from(
        candidate.querySelectorAll("span, div, a, button, li")
      ).some(child => /\d/.test(child.textContent) && textRegex.test(child.textContent.trim()));

      if (!hasMatchingChild) {
        const clickable =
          candidate.closest('a, button, [role="link"], [role="button"]') || candidate;
        if (isUsable(clickable)) {
          bestMatch = clickable;
          break;
        }
      }
    }
  }

  if (bestMatch) return bestMatch;

  return scope === document ? null : findListTrigger(mode, document);
}

// Polls for the trigger (header can render after initial page load),
// clicks it once found, then waits for the dialog to appear. Retries the
// click a couple of times in case the first click lands before handlers
// are attached.
async function openListAndWait(mode, request, timeout = 15000) {
  // If any dialog is already open (a leftover list, a notifications prompt)
  // waitForDialog() below would instantly "succeed" on it and we'd scan the
  // wrong list under the wrong label. Start from a known-clean page.
  if (getListDialog()) {
    const closed = await closeDialog();
    if (!closed) {
      return {
        success: false,
        reason: "Couldn't close the dialog that's already open. Close it manually and try again."
      };
    }
  }

  const start = Date.now();
  let trigger = null;

  while (Date.now() - start < timeout) {
    if (request !== scanGeneration) return { success: false };
    trigger = findListTrigger(mode);
    if (trigger) break;
    await sleep(300);
  }

  if (!trigger) {
    console.log(`Couldn't find the "${mode}" link on this page. Return to your profile and refresh Instagram.`);
    return {
      success: false,
      reason: `Couldn't find the "${mode}" link on this page. Return to your profile and refresh Instagram.`
    };
  }

  // Remember how many Instagram says there are (e.g. "945 followers").
  const headerTotal = readTotalFromTrigger(trigger);
  expectedTotals[mode] = headerTotal;
  console.log(`[unfollowed.exe] ${mode} total from profile header: ${headerTotal}`);

  for (let attempt = 0; attempt < 3; attempt++) {
    if (request !== scanGeneration) return { success: false };
    if (!getListDialog()) dispatchFullClick(trigger);

    const dialog = await waitForDialog(4000);
    if (dialog) {
      openedListPath = dialog.matches('main, [role="main"]') ? location.pathname : null;
      return { success: true };
    }

    trigger = findListTrigger(mode) || trigger;
    await sleep(300);
  }

  return {
    success: false,
    reason: `Found the "${mode}" link but clicking it didn't open the list. Try scrolling to the top of the profile and running the scan again.`
  };
}

// Instagram won't open a second overlay on top of the first, so we need to
// close "Following" before opening "Followers". Resolves true once no dialog
// is left, false if every strategy failed. Never throws.
//
// NOTE: Instagram's close "X" is an <svg aria-label="Close"> inside a
// <div role="button">, not a <button>. SVG elements have no .click()
// method, so calling it on the svg throws - we click the wrapping element
// with real mouse events instead.
async function closeDialog() {
  if (!getListDialog()) return true;
  if (getListDialog().matches('main, [role="main"]')) {
    if (openedListPath !== location.pathname) return false;
    openedListPath = null;
    history.back();
    return waitForDialogGone(4000);
  }

  const strategies = [
    () => {
      const dialog = getListDialog();
      const icon = dialog?.querySelector(
        'svg[aria-label="Close"], button[aria-label="Close"], [role="button"][aria-label="Close"]'
      );
      if (!icon) return;
      const target =
        icon.closest('button, [role="button"]') || icon.parentElement || icon;
      dispatchFullClick(target);
    },
    () => pressEscape(),
    () => {
      // Click the dimmed backdrop outside the dialog.
      const backdrop = document.elementFromPoint(5, 5);
      if (backdrop && !backdrop.closest('[role="dialog"]')) {
        dispatchFullClick(backdrop);
      }
    }
  ];

  for (const strategy of strategies) {
    try {
      strategy();
    } catch (err) {
      console.warn("[unfollowed.exe] close strategy failed:", err);
    }
    if (await waitForDialogGone(1500)) return true;
  }

  return !getListDialog();
}

function pressEscape() {
  const target = document.activeElement || document.body;
  ["keydown", "keyup"].forEach((type) => {
    const evt = new KeyboardEvent(type, {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true
    });
    target.dispatchEvent(evt);
    document.dispatchEvent(evt);
  });
}

function waitForDialogGone(timeout) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = setInterval(() => {
      if (!getListDialog()) {
        clearInterval(check);
        resolve(true);
      } else if (Date.now() - start > timeout) {
        clearInterval(check);
        resolve(false);
      }
    }, 100);
  });
}

function waitForDialog(timeout) {
  return new Promise((resolve) => {
    const start = Date.now();

    const check = setInterval(() => {
      const dialog = getListDialog();

      if (dialog) {
        clearInterval(check);
        resolve(dialog);
        return;
      }

      if (Date.now() - start > timeout) {
        clearInterval(check);
        resolve(null);
      }
    }, 200);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dispatchFullClick(el) {
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;

  const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };

  ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach((type) => {
    const EventClass = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    el.dispatchEvent(new EventClass(type, opts));
  });

  // The synthetic click above already activates toggle controls.
}

// ---------------------------------------------------------------------
// Scrolling + collecting usernames 
// ---------------------------------------------------------------------

function getListDialog() {
  const dialogs = Array.from(document.querySelectorAll(MODAL)).filter(visible);
  if (dialogs.length) {
    const links = node => node.querySelectorAll("a[href]").length;
    return dialogs.sort((a, b) => links(b) - links(a))[0];
  }
  if (!/^\/[\w.]+\/(followers|following)\/?$/.test(location.pathname)) return null;
  // A previous, now hidden profile can remain mounted in compact layouts.
  return Array.from(document.querySelectorAll('main, [role="main"]')).find(node =>
    visible(node) && !Array.from(node.querySelectorAll(
      'header a[href$="/following/"], header a[href$="/followers/"]'
    )).some(visible)) || null;
}

// Inspect the ancestors of actual rows. A clipped list can have overflow:hidden
// and still scroll programmatically. Never move the profile behind a modal.
function listTargets(dialog) {
  const candidates = new Map();
  const seen = new Set();
  function inspect(node) {
    if (!node || seen.has(node) || node === document.body || node === document.documentElement) return;
    seen.add(node);
    if (node.clientHeight < 2 || node.scrollHeight <= node.clientHeight + 1) return;
    const overflow = getComputedStyle(node).overflowY;
    if (!/^(auto|scroll|overlay|hidden)$/.test(overflow)) return;
    const links = (dialog.contains(node) ? node : dialog).querySelectorAll('a[href]').length;
    candidates.set(node, {node, links, overflow});
  }
  for (const link of dialog.querySelectorAll("a[href]")) {
    for (let n = link.parentElement; n && !seen.has(n); n = n.parentElement) {
      inspect(n);
      if (n === dialog) break;
    }
  }
  if (!candidates.size) dialog.querySelectorAll('div, section, ul, ol, [role="list"]').forEach(inspect);
  for (let n = dialog; n; n = n.parentElement) inspect(n);
  const targets = [...candidates.values()].sort((a,b) =>
    b.links - a.links || Number(a.overflow === "hidden") - Number(b.overflow === "hidden"));
  if (dialog.matches('main, [role="main"]') && document.scrollingElement) {
    targets.push({node:document.scrollingElement, overflow:"page"});
  }
  return targets;
}

function scrollList(dialog) {
  diagnostics.steps++;
  diagnostics.hidden = document.hidden;
  diagnostics.width = window.innerWidth;
  diagnostics.layout = !dialog ? "missing" : dialog.matches(MODAL) ? "dialog" : "page";
  const targets = dialog ? listTargets(dialog) : [];
  diagnostics.state = targets.length ? "End of list" : "No scroll range";
  let blocked = false;
  for (const {node, overflow} of targets) {
    const before = node.scrollTop;
    const range = node.scrollHeight - node.clientHeight;
    if (before >= range - 1) continue;
    const distance = Math.min(500, Math.ceil(node.clientHeight * 0.85));
    node.scrollBy({top: distance, behavior: "instant"});
    if (node.scrollTop <= before) node.scrollTop = before + distance;
    diagnostics.position = Math.round(node.scrollTop);
    diagnostics.range = range;
    diagnostics.overflow = overflow;
    if (node.scrollTop > before) {
      diagnostics.moved++;
      diagnostics.state = "Scrolling";
      return false;
    }
    blocked = true;
  }
  if (blocked) diagnostics.state = "Scroll blocked";
  return !!dialog && !blocked;
}

// A hidden page can have its timers batched for a minute. Request one
// wake-up at a time from the extension worker while backgrounded.
async function nextStep() {
  if (document.hidden) {
    try {
      await Promise.race([chrome.runtime.sendMessage({ command: "scanTick" }), sleep(1500)]);
      return;
    } catch {} // Worker restarted. Fall back to the page timer.
  }
  await sleep(700);
}


async function runScan(generation) {
  while (scanning && generation === scanGeneration) {
    const scope = getListDialog();
    if (scope) collectUsernames(scope);
    const count = currentMode === "followers" ? followers.size : following.size;
    const expected = getExpectedTotal(currentMode);
    // Stop at the reported count before scrolling into suggested accounts.
    if (expected > 0 && count >= expected) {
      diagnostics.state = "Reached count";
      return finishScan(true);
    }
    const atEnd = scrollList(scope);
    if (count !== lastScannedCount) {
      lastScannedCount = count;
      lastGrowthAt = Date.now();
      stuckCount = 0;
    } else {
      stuckCount++;
    }

    // A suspended tab or a single delayed callback is never proof of EOF.
    if (stuckCount >= 3 && Date.now() - lastGrowthAt >= STALL_TIMEOUT_MS) {
      const approximate = !!atEnd && expected > 0 && count / expected >= MIN_COMPLETENESS;
      return finishScan(approximate, approximate);
    }
    updateProgressTracking();
    await nextStep();
  }
}

function collectUsernames(scope = getListDialog()) {
  try {
    if (!scope) return;
    const target = currentMode === "followers" ? followers : following;


    scope.querySelectorAll('a[href]').forEach((link) => {
      if (link.origin !== location.origin) return;
      const href = link.pathname;
      const match = href && href.match(/^\/([A-Za-z0-9_.]{1,30})\/?$/);
      if (!match) return;

      const username = match[1].toLowerCase();
      if (RESERVED_PATHS.has(username)) return;
      if (ownUsername && username === ownUsername) return;

      target.add("@" + username);
    });

  } catch (error) {
    console.error("Error in collectUsernames:", error);
  }
}

function updateProgressTracking() {
  scannedCount = currentMode === "followers" ? followers.size : following.size;

  if (totalMode !== currentMode) {
    totalCount = 0;
    totalMode = currentMode;
  }

  const detectedTotal = getExpectedTotal(currentMode);

  if (detectedTotal > 0) {
    totalCount = detectedTotal;
  }

  chrome.runtime.sendMessage({
    command: "progressUpdate",
    diagnostics,
    scanned: scannedCount,
    total: totalCount,
    mode: currentMode
  });
}

// Prefer the total captured from the profile header before the list opened.
function getExpectedTotal(mode) {
  return expectedTotals[mode] || getTotalCountFromDialog(mode);
}

// Reads "945 followers" / "1.2M followers" off the element we're about to
// click. Instagram puts the exact number in a title attribute for big
// counts ("12,345" shown as "12.3K"), so prefer that.
function readTotalFromTrigger(trigger) {
  const titled = trigger.matches?.("[title]")
    ? trigger
    : trigger.querySelector?.("[title]");
  const sources = [titled?.getAttribute("title"), trigger.textContent];

  for (const raw of sources) {
    const match = (raw || "").match(/\d[\d.,]*\s*[kKmM]?/);
    if (match) {
      const n = parseCountText(match[0]);
      if (n > 0) return n;
    }
  }
  return 0;
}

// Fallback only: Instagram doesn't reliably expose a count inside the dialog.
function getTotalCountFromDialog(mode) {
  const selector =
    mode === "followers"
      ? `a[href$="/followers/"] span span`
      : `a[href$="/following/"] span span`;

  const candidates = [
    document.querySelector(selector)?.textContent,
    document.querySelector('[role="dialog"] h1, [role="dialog"] header')
      ?.textContent
  ];

  for (const text of candidates) {
    // Require a digit so words like "Mutual" can't match the k/m suffix.
    const match = (text || "").match(/\d[\d.,]*\s*[kKmM]?/);
    if (match) {
      const total = parseCountText(match[0]);
      if (total > 0) return total;
    }
  }

  return 0;
}

// "945" -> 945, "1,234" -> 1234, "1.234" (EU) -> 1234, "12.3K" -> 12300,
// "1.2M" -> 1200000. Always returns a finite number (0 if unparseable).
function parseCountText(text) {
  const t = String(text).trim().toLowerCase().replace(/\s/g, "");
  const suffix = (t.match(/[km]$/) || [])[0];

  let n;
  if (suffix) {
    // "1,2k" (decimal comma) and "1.2k" both mean 1.2 thousand
    n = Math.round(
      parseFloat(t.slice(0, -1).replace(",", ".")) * (suffix === "k" ? 1e3 : 1e6)
    );
  } else {
    // Without a suffix every "." or "," is a thousands separator.
    n = parseInt(t.replace(/[.,]/g, ""), 10);
  }

  return Number.isFinite(n) ? n : 0;
}

function finishScan(verified = false, approximate = false) {
  scanning = false;

  collectUsernames();

  console.log(`${currentMode} scan complete`);

  chrome.runtime.sendMessage({
    command: "usernamesCollected",
    data: {
      followers: Array.from(followers),
      following: Array.from(following)
    },
    mode: currentMode,
    verified,
    diagnostics,
    approximate,
    expectedTotal: getExpectedTotal(currentMode)
  });
}