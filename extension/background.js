const ENDPOINT = 'ws://127.0.0.1:19333/extension';
let socket;
let enabled = false;
let status = 'Disconnected';
let heartbeat;
let reconnectTimer;
let handshakeTimer;
let retryDelay = 1000;
let browserId;
let browser;
let generation = 0;
let activeGeneration = 0;
let commandQueue = Promise.resolve();
const attached = new Set();
const initializing = new Map();
const managedGroups = new Map();
let groupQueue = Promise.resolve();
const idleTabs = new Map();
const busyTabs = new Map();
const commands = new Map();
const pendingCdp = new Map();
const CDP_TIMEOUT_MS = 20000;
const TAB_CLOSE_TIMEOUT_MS = 20000;
const SCREENSHOT_TIMEOUT_MS = 7000;
const SCREENSHOT_ATTEMPTS = 3;
let tabIdleMinutes = 15;
let nextElementRef = 1;
const saveIdleTabs = () => chrome.storage.session.set({ idleTabs: [...idleTabs] });
async function touchIdleTab(tabId, create = false) {
  if (!Number.isInteger(tabId) || (!create && !idleTabs.has(tabId))) return;
  idleTabs.set(tabId, Date.now());
  await saveIdleTabs();
}
async function closeIdleTabs() {
  for (const [id, lastUsed] of idleTabs) {
    if (busyTabs.has(id) || Date.now() - lastUsed < tabIdleMinutes * 60000) continue;
    try {
      const tab = await chrome.tabs.get(id);
      if (!idleTabs.has(id) || busyTabs.has(id) || Date.now() - idleTabs.get(id) < tabIdleMinutes * 60000) continue;
      // Pinned tabs belong to the person; audible media is still in use.
      if (tab.pinned || tab.audible) { await touchIdleTab(id); continue; }
      await chrome.tabs.remove(id);
    } catch (error) {
      // Chrome can temporarily refuse tab edits, for example while a tab is
      // being dragged. Keep the timer and retry on the next sweep.
      if (!/^No tab(?: with id|$)/i.test(error.message)) {
        console.warn('Agent Browser could not close idle tab', id, error.message);
        continue;
      }
    }
    idleTabs.delete(id);
    pointers.delete(id);
  }
  await saveIdleTabs();
}
// Every source file this extension loads. The worker hashes them at startup and
// reports the hash in its hello, so the bridge can prove which code is live and
// warn when the loaded extension differs from the bridge's extension directory.
const CODE_FILES = ['manifest.json', 'background.js', 'popup.html', 'popup.js', 'popup.css', 'teach.js', 'teach-content.js'];
let code = null;
async function hashCode() {
  // Line endings are normalized so Windows (CRLF) and POSIX checkouts agree.
  const texts = await Promise.all(CODE_FILES.map(async file => (await (await fetch(chrome.runtime.getURL(file))).text()).replace(/\r\n/g, '\n')));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(CODE_FILES.map((file, index) => `${file}\0${texts[index]}`).join('\0')));
  return { sha256: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join(''), files: CODE_FILES };
}
const startup = chrome.storage.local.get(['enabled', 'paused', 'connectionError', 'browserId', 'tabIdleMinutes']).then(async config => {
  code = await hashCode().catch(() => null);
  browserId = config.browserId || crypto.randomUUID();
  if (!config.browserId) await chrome.storage.local.set({ browserId });
  browser = { id: browserId, connected: false };
  if (Number.isFinite(config.tabIdleMinutes) && config.tabIdleMinutes >= 1 && config.tabIdleMinutes <= 1440) tabIdleMinutes = config.tabIdleMinutes;
  const session = await chrome.storage.session.get(['managedGroups', 'idleTabs', 'nextElementRef']);
  if (Number.isSafeInteger(session.nextElementRef) && session.nextElementRef > 0) nextElementRef = session.nextElementRef;
  for (const group of session.managedGroups || []) if (group.ownerId === browserId) managedGroups.set(group.windowId, group);
  for (const [id, lastUsed] of session.idleTabs || []) if (Number.isInteger(id) && Number.isFinite(lastUsed)) idleTabs.set(id, lastUsed);
  await chrome.storage.local.remove('token');
  enabled = config.paused !== true && (config.enabled !== false || !!config.connectionError);
  if (enabled && config.connectionError) {
    await chrome.storage.local.set({ enabled: true });
    await chrome.storage.local.remove('connectionError');
  }
  if (!enabled) status = 'Paused';
  if (enabled) connect();
  // Recreating an existing alarm pushes its deadline back. A worker woken
  // regularly by the shorter reconnect alarm must keep the idle deadline.
  for (const [name, periodInMinutes] of [['reconnect', 0.5], ['idle-tabs', 1]]) {
    if (!await chrome.alarms.get(name)) await chrome.alarms.create(name, { periodInMinutes });
  }
});

async function attach(tabId) {
  if (!attached.has(tabId)) {
    if (!initializing.has(tabId)) initializing.set(tabId, (async () => {
      const requestedGeneration = activeGeneration;
      await manageTab(tabId);
      if (!enabled || requestedGeneration !== generation) throw new Error('Browser access was disconnected');
      await chrome.debugger.attach({ tabId }, '1.3');
      if (!enabled || requestedGeneration !== generation) {
        chrome.debugger.detach({ tabId }).catch(() => {});
        throw new Error('Browser access was disconnected');
      }
      // Chromium's page handler only records a pending JavaScript dialog while
      // the Page domain is enabled; without this, Page.handleJavaScriptDialog
      // answers "No dialog is showing" for a real native confirm. Enabling it
      // is passive (no focus change, no permission change) and best effort.
      try {
        await Promise.race([
          chrome.debugger.sendCommand({ tabId }, 'Page.enable'),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Page.enable timed out')), 5000))
        ]);
      } catch {}
      attached.add(tabId);
    })().finally(() => initializing.delete(tabId)));
    await initializing.get(tabId);
  }
}
const FORBIDDEN_CDP_METHODS = new Set(['Page.bringToFront', 'Target.activateTarget']);
async function cdp(tabId, method, params = {}, { timeoutMs = CDP_TIMEOUT_MS, cancelOnTimeout = true } = {}) {
  if (FORBIDDEN_CDP_METHODS.has(method)) {
    throw new Error(`CDP method ${method} is disabled to preserve background-only operation`);
  }
  const requestedGeneration = activeGeneration;
  if (!enabled || activeGeneration !== generation) throw new Error('Browser access was disconnected');
  const id = crypto.randomUUID();
  let timer;
  pendingCdp.set(id, { tabId, method, startedAt: Date.now() });
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // A client HTTP timeout cannot cancel Chrome work. Reject this await so
      // multi-step actions stop, and invalidate work already queued behind it.
      // Idempotent reads (screenshots) opt out so the caller can retry in place.
      if (cancelOnTimeout) {
        if (requestedGeneration === generation) generation++;
        attached.delete(tabId);
        chrome.debugger.detach({ tabId }).catch(() => {});
      }
      const error = new Error(`CDP ${method} timed out after ${timeoutMs}ms${cancelOnTimeout ? '; action may have executed; queued work cancelled' : ''}`);
      error.cdpTimeout = true;
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([(async () => {
      await attach(tabId);
      if (!enabled || requestedGeneration !== generation) throw new Error('Browser access was disconnected');
      return chrome.debugger.sendCommand({ tabId }, method, params);
    })(), deadline]);
  } finally {
    clearTimeout(timer);
    pendingCdp.delete(id);
  }
}
async function evaluate(tabId, expression) {
  const response = await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  return response.result.value;
}
async function pageCall(tabId, fn, params) {
  return evaluate(tabId, `(${fn.toString()})(${JSON.stringify(params)})`);
}

async function upload(tabId, { selector, files }) {
  if (typeof selector !== 'string' || !selector) throw new Error('selector is required');
  if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== 'string' || !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(file))) throw new Error('files must contain absolute paths on the browser machine');
  const { root } = await cdp(tabId, 'DOM.getDocument', { depth: 0 });
  const { nodeId } = await cdp(tabId, 'DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`No element matches ${selector}`);
  const { node } = await cdp(tabId, 'DOM.describeNode', { nodeId });
  const attributes = {};
  for (let index = 0; index < (node.attributes || []).length; index += 2) attributes[node.attributes[index]] = node.attributes[index + 1];
  if (node.localName !== 'input' || attributes.type?.toLowerCase() !== 'file') throw new Error('Upload target must be an input[type=file]');
  if (files.length > 1 && !Object.hasOwn(attributes, 'multiple')) throw new Error('Upload target does not accept multiple files');
  await cdp(tabId, 'DOM.setFileInputFiles', { nodeId, files });
  const { object } = await cdp(tabId, 'DOM.resolveNode', { nodeId });
  const result = await cdp(tabId, 'Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: `function () {
      return { files: Array.from(this.files, file => ({ name: file.name, size: file.size, type: file.type })) };
    }`, returnByValue: true
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}

function downloadMetadata(item) {
  return { id: item.id, url: item.url, filename: item.filename, state: item.state, exists: item.exists,
    bytesReceived: item.bytesReceived, totalBytes: item.totalBytes, mime: item.mime, error: item.error || null };
}
async function downloadInfo(id) {
  if (!Number.isInteger(id) || id < 0) throw new Error('Download id must be a non-negative integer');
  const [item] = await chrome.downloads.search({ id });
  if (!item) throw new Error(`No download with id ${id}`);
  return downloadMetadata(item);
}
async function waitForDownload({ id, timeoutMs = 20000 }, requestedGeneration) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 25000) throw new Error('timeoutMs must be between 1 and 25000');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (!enabled || requestedGeneration !== generation) throw new Error('Browser access was disconnected');
    const item = await downloadInfo(id);
    if (item.state === 'complete') return item;
    if (item.state === 'interrupted') throw new Error(`Download interrupted: ${item.error || 'unknown reason'}${item.filename ? ` (${item.filename})` : ''}`);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Download ${id} did not complete within ${timeoutMs}ms${item.filename ? ` (${item.filename})` : ''}`);
    await new Promise(resolve => setTimeout(resolve, Math.min(200, remaining)));
  }
}

const groupTitle = () => `🤖 Agent · ${browser?.name || 'browser'}`;
const saveGroups = () => chrome.storage.session.set({ managedGroups: [...managedGroups.values()] });
function groupOperation(fn) {
  const work = groupQueue.then(fn);
  groupQueue = work.catch(() => {});
  return work;
}
async function existingGroup(windowId) {
  const known = managedGroups.get(windowId);
  if (!known) return;
  try {
    const group = await chrome.tabGroups.get(known.id);
    if (group.windowId === windowId) return { ...group, managed: true };
  } catch {}
  managedGroups.delete(windowId);
  await saveGroups();
}
function manageTab(tabId, { title, color } = {}) {
  const requestedGeneration = generation;
  return groupOperation(async () => {
    if (!enabled || requestedGeneration !== generation) throw new Error('Browser access was disconnected');
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 80)) throw new Error('Group title must contain 1 to 80 characters');
    if (color !== undefined && !['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'].includes(color)) throw new Error('Unknown tab group color');
    const tab = await chrome.tabs.get(tabId);
    const window = await chrome.windows.get(tab.windowId);
    if (!enabled || requestedGeneration !== generation) throw new Error('Browser access was disconnected');
    // Auth dialogs are real tabs in popup windows. Chrome versions may reject
    // grouping there, and moving an OAuth window can break its opener flow.
    // Debugger access and the visible pointer work without a tab group.
    if (window.type !== 'normal') return { windowId: tab.windowId, windowType: window.type, managed: false };
    let group = await existingGroup(tab.windowId);
    if (!enabled || requestedGeneration !== generation) throw new Error('Browser access was disconnected');
    if (!group) {
      const id = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
      const known = { id, windowId: tab.windowId, ownerId: browserId, autoLabel: title === undefined };
      managedGroups.set(tab.windowId, known);
      await saveGroups();
      group = await chrome.tabGroups.update(id, { title: title ?? groupTitle(), color: color ?? 'blue', collapsed: false });
    } else {
      if (tab.groupId !== group.id) await chrome.tabs.group({ tabIds: [tabId], groupId: group.id });
      if (title !== undefined || color !== undefined) {
        group = await chrome.tabGroups.update(group.id, { ...(title === undefined ? {} : { title }), ...(color === undefined ? {} : { color }) });
        if (title !== undefined) { managedGroups.get(tab.windowId).autoLabel = false; await saveGroups(); }
      }
    }
    return { ...group, managed: true };
  });
}
function renameManagedGroups() {
  return groupOperation(async () => {
    for (const known of [...managedGroups.values()]) {
      if (!known.autoLabel) continue;
      const group = await existingGroup(known.windowId);
      if (group) await chrome.tabGroups.update(group.id, { title: groupTitle() }).catch(() => {});
    }
  });
}

// Runs in the page, with no access to extension secrets or privileges.
function snapshot({ refs = false, maxLength = refs ? 12000 : 50000, maxElements = 500, refStart } = {}) {
  const textLimit = Math.max(0, Math.min(Number.isFinite(maxLength) ? maxLength : (refs ? 12000 : 50000), 200000));
  const elemLimit = Math.max(0, Math.min(Number.isInteger(maxElements) ? maxElements : 500, 500));
  const maxScan = Math.max(elemLimit * 10, 5000);
  const selector = element => {
    if (element.id) return '#' + CSS.escape(element.id);
    const path = [];
    let depth = 0;
    while (element && element !== document.documentElement && element.parentElement && depth < 32) {
      const tag = element.localName;
      let sameTag = 0, index = 0;
      for (let child = element.parentElement.firstElementChild; child; child = child.nextElementSibling) {
        if (child.localName === tag) {
          sameTag++;
          if (child === element) index = sameTag;
        }
      }
      path.unshift(tag + (sameTag > 1 ? `:nth-of-type(${index})` : ''));
      element = element.parentElement;
      depth++;
    }
    return ('html > ' + path.join(' > ')).slice(0, 500);
  };
  const readBoundedText = (root, limit) => {
    if (!root || limit <= 0) return '';
    const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
    const chunks = [];
    let total = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || skip.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        if (parent.hidden || parent.closest?.('[hidden],[aria-hidden="true"],script,style,noscript,template,svg')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    let visited = 0;
    while ((node = walker.nextNode()) && total < limit && visited < 20000) {
      visited++;
      const raw = node.nodeValue;
      if (!raw) continue;
      const trimmed = raw.replace(/\s+/g, ' ').trim();
      if (!trimmed) continue;
      const remaining = limit - total;
      const piece = trimmed.length > remaining ? trimmed.slice(0, remaining) : trimmed;
      chunks.push(piece);
      total += piece.length + 1;
    }
    return chunks.join('\n').slice(0, limit);
  };
  const nodes = [];
  let scanned = 0;
  for (const element of document.querySelectorAll('a,button,input,textarea,select,[role="button"],[contenteditable="true"]')) {
    if (nodes.length >= elemLimit || scanned >= maxScan) break;
    scanned++;
    if (element.getClientRects().length) nodes.push(element);
  }
  const references = new Map();
  const elements = nodes.map((element, index) => {
    const ref = `e${refStart + index}`;
    if (refs) references.set(ref, element);
    const rawText = readBoundedText(element, 300) || element.getAttribute('aria-label') || element.getAttribute('placeholder') || '';
    const rawHref = element.getAttribute('href');
    const href = rawHref ? (rawHref.length > 500 ? rawHref.slice(0, 500) + '…' : rawHref) : null;
    return { ...(refs ? { ref } : { selector: selector(element) }), tag: element.localName,
      text: rawText.slice(0, 300),
      type: element.getAttribute('type'), href };
  });
  if (refs) {
    const previous = window.__agentBrowserRefs;
    for (const type of ['hashchange', 'popstate', 'pagehide']) {
      if (previous?.invalidate) window.removeEventListener(type, previous.invalidate);
    }
    const record = { document, url: location.href, nodes: references, invalidate: () => references.clear() };
    window.__agentBrowserRefs = record;
    // Back/forward restores can bring the same document and URL back later.
    // Once navigated away, its old references must still stay invalid.
    for (const type of ['hashchange', 'popstate', 'pagehide']) window.addEventListener(type, record.invalidate);
  }
  // Context such as verification codes and article text isn't interactive.
  // Keep it readable alongside the compact element list without allocating an unbounded DOM string.
  const text = readBoundedText(document.body, textLimit);
  return { title: (document.title || '').slice(0, 500), url: (location.href || '').slice(0, 2000), text, elements };
}
function targetAction({ selector, ref, action, text, clear = true, match }) {
  // `match` filters the selector's matches by visible text, so a re-rendered
  // list is re-resolved by what the row says rather than by its position.
  const refs = window.__agentBrowserRefs;
  const referenced = ref && refs?.document === document && refs.url === location.href && refs.nodes.get(ref);
  if (ref && (!referenced || !referenced.isConnected || referenced.ownerDocument !== document)) throw new Error(`Stale or unknown element reference ${ref}; take a new snapshot`);
  const element = ref ? referenced : match === undefined ? document.querySelector(selector)
    : [...document.querySelectorAll(selector)].find(item => item.getClientRects().length && (item.innerText || item.textContent || '').includes(match));
  if (!element) throw new Error(match === undefined ? `No element matches ${selector}` : `No element matches ${selector} containing text ${JSON.stringify(match)}`);
  // 'instant' matters: pages with `scroll-behavior: smooth` (Google Drive's
  // warning page) would otherwise animate the scroll, and the box read below
  // would be mid-scroll, so the click landed on empty space and "succeeded".
  element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (action === 'point' || action === 'click') {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) throw new Error(`${selector} has an empty box (hidden or zero size)`);
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    const describe = node => node.localName + (node.id ? `#${node.id}` : '');
    const hit = document.elementFromPoint(x, y);
    if (action === 'click' && (!hit || !(element.contains(hit) || hit.contains(element)))) {
      throw new Error(`${selector} is not clickable at its center (${Math.round(x)},${Math.round(y)}): ${hit ? describe(hit) : 'nothing'} is on top or the point is outside the viewport`);
    }
    return { x, y, target: describe(element) };
  }
  element.focus();
  if (clear) {
    if (element.isContentEditable) element.textContent = '';
    else {
      const setter = Object.getOwnPropertyDescriptor(element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')?.set;
      if (!setter) throw new Error('Target is not a text input');
      setter.call(element, '');
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
}


// Atomic click support. Page-side, one evaluate per step, each re-resolving the
// target so a list that re-renders between steps cannot send the press to a
// stale position.
function clickStep({ selector, ref, match, x, y, action, expectHit, clickCount }) {
  const state = window.__agentBrowserClick;
  const describe = node => node ? node.localName + (node.id ? `#${node.id}` : '') : 'nothing';
  const resolve = () => {
    if (selector || ref) {
      const refs = window.__agentBrowserRefs;
      const referenced = ref && refs?.document === document && refs.url === location.href && refs.nodes.get(ref);
      if (ref && (!referenced || !referenced.isConnected || referenced.ownerDocument !== document)) throw new Error(`Stale or unknown element reference ${ref}; take a new snapshot`);
      const element = ref ? referenced : match === undefined ? document.querySelector(selector)
        : [...document.querySelectorAll(selector)].find(item => item.getClientRects().length && (item.innerText || item.textContent || '').includes(match));
      if (!element) throw new Error(match === undefined ? `No element matches ${selector}` : `No element matches ${selector} containing text ${JSON.stringify(match)}`);
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) throw new Error(`${selector} has an empty box (hidden or zero size)`);
      const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || !(element.contains(hit) || hit.contains(element) || (element.getRootNode() !== document && element.getRootNode().host?.contains(hit)))) {
        throw new Error(`${selector} is not clickable at its center (${Math.round(cx)},${Math.round(cy)}): ${describe(hit)} is on top or the point is outside the viewport`);
      }
      return { x: cx, y: cy, element, hit };
    }
    return { x, y, element: document.elementFromPoint(x, y), hit: document.elementFromPoint(x, y) };
  };
  if (action === 'arm') {
    const target = resolve();
    for (const type of state?.types || []) window.removeEventListener(type, state.listener, true);
    const record = { x: target.x, y: target.y, hit: target.hit, landed: false };
    // Any trusted press/release/click at the point counts: widgets that select on
    // mousedown remove their row, so no mouse events follows a click that worked.
    record.listener = event => { if (event.isTrusted && Math.abs(event.clientX - record.x) <= 3 && Math.abs(event.clientY - record.y) <= 3) record.landed = true; };
    record.types = ['pointerdown', 'mousedown', 'mouseup', 'click'];
    for (const type of record.types) window.addEventListener(type, record.listener, true);
    window.__agentBrowserClick = record;
    return { x: target.x, y: target.y, target: describe(target.element), frame: target.hit?.localName === 'iframe' };
  }
  if (action === 'confirm') {
    // Called right before the press: the target must still be what was armed, where it was armed.
    if (!state) return { ok: false, reason: 'not armed' };
    let target;
    try { target = resolve(); } catch (error) { return { ok: false, reason: error.message }; }
    const moved = Math.abs(target.x - state.x) > 1 || Math.abs(target.y - state.y) > 1;
    const replaced = target.hit !== state.hit;
    if (!moved && !replaced) return { ok: true, x: state.x, y: state.y };
    return { ok: false, reason: moved ? 'target moved (page re-rendered)' : 'element at the point was replaced (page re-rendered)', x: target.x, y: target.y };
  }
  if (action === 'landing') {
    for (const type of state?.types || []) window.removeEventListener(type, state.listener, true);
    delete window.__agentBrowserClick;
    return { landed: !!state?.landed };
  }
  if (action === 'synthetic') {
    const target = resolve();
    const element = target.element;
    if (!element) throw new Error('No element at the requested point');
    const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: target.x, clientY: target.y, screenX: target.x + screenX, screenY: target.y + screenY, button: 0 };
    const mouse = (type, extra = {}) => element.dispatchEvent(new MouseEvent(type, { ...base, ...extra }));
    const pointer = (type, extra = {}) => element.dispatchEvent(new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra }));
    pointer('pointerover'); mouse('mouseover'); pointer('pointermove'); mouse('mousemove');
    for (let count = 1; count <= (clickCount || 1); count++) {
      pointer('pointerdown', { buttons: 1, detail: count }); mouse('mousedown', { buttons: 1, detail: count });
      if (count === 1 && typeof element.focus === 'function') element.focus({ preventScroll: true });
      pointer('pointerup', { detail: count }); mouse('mouseup', { detail: count });
      mouse('click', { detail: count });
    }
    if (clickCount === 2) mouse('dblclick', { detail: 2 });
    return { x: target.x, y: target.y, target: describe(element) };
  }
  throw new Error(`Unknown click step ${action}`);
}

// Pointer position and held buttons per tab, so hover menus and drags see one
// continuous mouse rather than isolated events.
const pointers = new Map();
const mouseButtons = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };
// A page overlay makes synthetic CDP input visible without intercepting it.
function showAgentPointer({ x, y, pressed }) {
  let host = document.querySelector('agent-browser-pointer');
  if (!host) {
    host = document.createElement('agent-browser-pointer');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>:host,*{pointer-events:none!important}svg{position:absolute;overflow:visible;filter:drop-shadow(0 1px 2px #0008)}circle{fill:#2563eb33;stroke:#2563eb;stroke-width:3}path{fill:#2563eb;stroke:white;stroke-width:2}</style><svg width="30" height="36" aria-hidden="true"><circle cx="0" cy="0" r="16" style="display:none"/><path d="M0 0 L0 27 L7 20 L13 33 L19 30 L13 18 L24 18 Z"/></svg>';
    document.documentElement.append(host);
  }
  const svg = host.shadowRoot.querySelector('svg');
  svg.style.left = `${x}px`; svg.style.top = `${y}px`;
  const ring = svg.querySelector('circle');
  if (pressed) {
    ring.style.display = '';
    ring.getAnimations().forEach(animation => animation.cancel());
    ring.animate([{ opacity: 1, r: '12px' }, { opacity: 0, r: '30px' }], { duration: 800, fill: 'forwards' });
  }
  return true;
}
async function point(tabId, params, action = 'point') {
  const target = params.selector ? await pageCall(tabId, targetAction, { selector: params.selector, action }) : params;
  if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) throw new Error('Provide selector or x and y coordinates');
  return { x: target.x, y: target.y, ...(target.target ? { target: target.target } : {}) };
}
async function mouse(tabId, type, { x, y }, { button = 'left', clickCount = 1 } = {}) {
  if (type !== 'mouseMoved' && !Object.hasOwn(mouseButtons, button)) throw new Error('button must be left, right, middle, back, or forward');
  if (!Number.isInteger(clickCount) || clickCount < 1) throw new Error('clickCount must be a positive integer');
  const state = pointers.get(tabId) || { buttons: 0 };
  let buttons = state.buttons;
  if (type === 'mousePressed') buttons |= mouseButtons[button];
  if (type === 'mouseReleased') buttons &= ~mouseButtons[button];
  const held = Object.keys(mouseButtons).find(name => buttons & mouseButtons[name]);
  // Cosmetic failures must never turn a completed click into a retryable error.
  await pageCall(tabId, showAgentPointer, { x, y, pressed: type === 'mousePressed' }).catch(() => {});
  await cdp(tabId, 'Input.dispatchMouseEvent', { type, x, y, buttons, ...(type === 'mouseMoved' ? { button: held || 'none' } : { button, clickCount }) });
  pointers.set(tabId, { x, y, buttons });
  return { x, y };
}


const CLICK_ATTEMPTS = 4;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Resolves the target, arms a landing detector, moves, re-confirms the target
// right before pressing, then presses. A mismatch (the list re-rendered) or a
// covered target re-resolves and retries. If a real left click produced no
// trusted click event, the bridge falls back to a synthetic MouseEvent sequence.
async function click(tabId, params) {
  const clickCount = params.clickCount ?? 1;
  if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) throw new Error('clickCount must be 1, 2, or 3');
  const mode = params.mode ?? 'auto';
  if (!['auto', 'real', 'synthetic'].includes(mode)) throw new Error('mode must be auto, real, or synthetic');
  if (params.match !== undefined && (typeof params.match !== 'string' || !params.selector)) throw new Error('match is text filter for selector and requires a selector');
  if (!params.selector && !params.ref && !(Number.isFinite(params.x) && Number.isFinite(params.y))) throw new Error('Provide selector or x and y coordinates, or an element ref');
  const step = (action, extra = {}) => pageCall(tabId, clickStep, { selector: params.selector, ref: params.ref, match: params.match, x: params.x, y: params.y, clickCount, ...extra, action });
  const result = extra => ({ clicked: true, ...extra });
  if (mode === 'synthetic') {
    await assertWindowNotMinimized(tabId);
    return result({ ...await step('synthetic'), method: 'synthetic', attempts: 1 });
  }
  // Background-first: never activate a tab or raise a window. On a background
  // tab, auto clicks run synthetically first; if the target cannot be resolved
  // synthetically or mode 'real' is requested, enable CDP focus emulation and
  // dispatch CDP mouse events in place without switching tabs or stealing focus.
  const active = mode === 'auto' ? await (async () => {
    const { tab } = await assertWindowNotMinimized(tabId);
    return !!tab.active;
  })() : true;
  if (mode === 'auto' && !active) {
    try {
      return result({ ...await step('synthetic'), method: 'synthetic', background: true, attempts: 1 });
    } catch (error) {
      if (/^Provide selector|WINDOW_MINIMIZED/.test(error.message)) throw error;
    }
  }
  await assertWindowNotMinimized(tabId);
  await enableFocusEmulation(tabId);
  let lastError, pressed = false;
  for (let attempt = 1; attempt <= CLICK_ATTEMPTS; attempt++) {
    try {
      const armed = await step('arm');
      let target = { x: armed.x, y: armed.y };
      await mouse(tabId, 'mouseMoved', target);
      // The hover itself can re-render a list; confirm at press time, not before.
      const confirm = await step('confirm');
      if (!confirm.ok) {
        lastError = new Error(`click target changed before press: ${confirm.reason}`);
        await step('landing').catch(() => {});
        await sleep(60 * attempt);
        continue;
      }
      pressed = true;
      for (let count = 1; count <= clickCount; count++) {
        await mouse(tabId, 'mousePressed', target, { ...params, clickCount: count });
        await mouse(tabId, 'mouseReleased', target, { ...params, clickCount: count });
      }
      if (armed.frame || (params.button && params.button !== 'left')) return result({ ...target, target: armed.target, method: 'real', attempts: attempt });
      // A click may navigate away and destroy the page, which counts as landed.
      const landing = await step('landing').catch(() => ({ landed: true }));
      if (landing.landed) return result({ ...target, target: armed.target, method: 'real', attempts: attempt });
      if (mode === 'real' || params.fallback === false) throw new Error(`Real click at (${Math.round(target.x)},${Math.round(target.y)}) produced no mouse events; synthetic fallback disabled`);
      return result({ ...await step('synthetic'), method: 'synthetic', fallback: 'real click produced no mouse events', attempts: attempt });
    } catch (error) {
      await step('landing').catch(() => {});
      // Once the button went down, retrying could click twice.
      if (pressed || error.cdpTimeout || /disconnected|^Real click|Stale or unknown element reference/.test(error.message)) throw error;
      lastError = error;
      await sleep(60 * attempt);
    }
  }
  throw new Error(`${lastError.message} (gave up after ${CLICK_ATTEMPTS} attempts)`);
}


const keyCodes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45 };
// Standard US QWERTY layout for all 95 printable ASCII characters (0x20-0x7E).
// Mapping every printable ASCII character avoids falling back to charCodeAt(0),
// whose 32-46 range collides with Space, PageUp/Down, End, Home, arrows, Insert, Delete.
const usKeys = (() => {
  const map = { ' ': { code: 'Space', vk: 0x20, shift: false } };
  const shiftedDigits = ')!@#$%^&*(';
  for (let i = 0; i < 10; i++) {
    map[String(i)] = { code: `Digit${i}`, vk: 0x30 + i, shift: false };
    map[shiftedDigits[i]] = { code: `Digit${i}`, vk: 0x30 + i, shift: true };
  }
  for (let i = 0; i < 26; i++) {
    const upper = String.fromCharCode(0x41 + i);
    const lower = String.fromCharCode(0x61 + i);
    map[lower] = { code: `Key${upper}`, vk: 0x41 + i, shift: false };
    map[upper] = { code: `Key${upper}`, vk: 0x41 + i, shift: true };
  }
  const oem = [
    [';', ':', 'Semicolon', 0xBA],
    ['=', '+', 'Equal', 0xBB],
    [',', '<', 'Comma', 0xBC],
    ['-', '_', 'Minus', 0xBD],
    ['.', '>', 'Period', 0xBE],
    ['/', '?', 'Slash', 0xBF],
    ['`', '~', 'Backquote', 0xC0],
    ['[', '{', 'BracketLeft', 0xDB],
    ['\\', '|', 'Backslash', 0xDC],
    [']', '}', 'BracketRight', 0xDD],
    ["'", '"', 'Quote', 0xDE],
  ];
  for (const [unshifted, shifted, code, vk] of oem) {
    map[unshifted] = { code, vk, shift: false };
    map[shifted] = { code, vk, shift: true };
  }
  return map;
})();
const modifierBits = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };
// Accepts "Enter", "ArrowDown", "a", or a combo such as "Control+a" / "Shift+Tab".
async function pressKey(tabId, params) {
  const parts = params.key.length > 1 && params.key.includes('+') ? params.key.split('+') : [params.key];
  const name = parts.pop();
  let modifiers = params.modifiers || 0;
  for (const part of parts) {
    if (!Object.hasOwn(modifierBits, part)) throw new Error(`Unknown modifier ${part}; use Alt, Control, Meta, or Shift`);
    modifiers |= modifierBits[part];
  }
  const usKey = Object.hasOwn(usKeys, name) ? usKeys[name] : null;
  if (usKey?.shift) modifiers |= modifierBits.Shift;
  const printable = [...name].length === 1;
  const code = params.code || (usKey ? usKey.code : Object.hasOwn(keyCodes, name) ? name : printable ? '' : name);
  const windowsVirtualKeyCode = usKey ? usKey.vk : (keyCodes[name] || 0);
  const key = { key: name, code, windowsVirtualKeyCode, modifiers };
  // Characters typed with Control/Alt/Meta held produce shortcuts, not text.
  const text = name === 'Enter' ? '\r' : printable && !(modifiers & 7) ? name : undefined;
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...key, type: text === undefined ? 'rawKeyDown' : 'keyDown', ...(text === undefined ? {} : { text }) });
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
}


// chrome.tabs.update resolves before the page has rendered, and a hash-only
// change on a single-page app (Gmail threads) never reports a load at all. Wait
// until the tab reports the target URL, the document is complete and, where the
// page is known (Gmail thread) or the caller names it (`waitFor`), the content exists.
function navigationState({ url, waitFor }) {
  const wanted = new URL(url, location.href);
  // Gmail rewrites legacy thread ids in the hash, so for it only the path and search must match.
  const gmail = location.hostname === 'mail.google.com';
  const sameUrl = location.origin === wanted.origin && location.pathname === wanted.pathname && location.search === wanted.search && (gmail || location.hash === wanted.hash);
  let selector = waitFor;
  // Gmail thread deep links look like #inbox/<id>, #all/<id>, #search/<q>/<id>.
  if (!selector && location.hostname === 'mail.google.com' && /^#[^/]+\/(?:[^/]+\/)?[A-Za-z0-9_-]{16,}$/.test(wanted.hash)) selector = 'h2.hP';
  return { url: location.href, title: document.title, ready: document.readyState === 'complete', sameUrl, selector: selector || null, present: selector ? !!document.querySelector(selector) : true };
}
async function settleNavigation(tabId, params) {
  const timeoutMs = params.timeoutMs ?? 15000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 25000) throw new Error('timeoutMs must be an integer from 1000 to 25000');
  if (params.waitFor !== undefined && (typeof params.waitFor !== 'string' || !params.waitFor)) throw new Error('waitFor must be a CSS selector');
  const deadline = Date.now() + timeoutMs;
  let state, reloaded = false;
  while (Date.now() < deadline) {
    state = await pageCall(tabId, navigationState, { url: params.url, waitFor: params.waitFor }).catch(() => undefined);
    if (state?.ready && state.sameUrl && state.present) return { settled: true, url: state.url, title: state.title, status: 'complete', ...(reloaded ? { reloaded } : {}) };
    // A background single-page app can ignore a hash-only change; one reload renders it.
    if (!reloaded && state?.ready && state.selector && !state.present && Date.now() > deadline - timeoutMs / 2) {
      reloaded = true;
      try { await chrome.tabs.reload(tabId); } catch { /* the tab may have gone */ }
    }
    await sleep(250);
  }
  return { settled: false, url: state?.url, title: state?.title, ...(state?.selector && !state.present ? { missing: state.selector } : {}), status: 'timeout', ...(reloaded ? { reloaded } : {}) };
}

// Chrome throttles minimized windows so CDP input, focus emulation and snapshots
// hang until timeout. Fail loudly and immediately with a named error instead of
// hanging or stealing OS focus from the user.
async function assertWindowNotMinimized(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  if (win?.state === 'minimized') {
    const error = new Error(`WINDOW_MINIMIZED: Tab ${tabId} is in a minimized Chrome window (windowId ${tab.windowId}); Chrome throttles minimized windows and CDP input/snapshot will time out. Run "window background" or "window restore" to open or restore a non-minimized background window without taking focus.`);
    error.code = 'WINDOW_MINIMIZED';
    throw error;
  }
  return { tab, win };
}

// Emulate document focus in the renderer without activating the tab or raising
// Chrome's OS window.
async function enableFocusEmulation(tabId) {
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }, { timeoutMs: 3000, cancelOnTimeout: false }).catch(() => {});
}

async function dispatch(method, params = {}) {
  if (method === 'runtime.info') return {
    commands: [...commands.values()], cdp: [...pendingCdp.values()],
    generation, connected: !!socket && socket.readyState === WebSocket.OPEN
  };
  if (method === 'extension.info') return { version: chrome.runtime.getManifest().version, code };
  if (method === 'extension.reload') {
    // Reply first; the bridge then waits for the reloaded worker to reconnect.
    setTimeout(() => chrome.runtime.reload(), 100);
    return { reloading: true, version: chrome.runtime.getManifest().version, code };
  }
  if (method === 'groups.list') {
    const groups = await Promise.all([...managedGroups.keys()].map(existingGroup));
    return groups.filter(Boolean);
  }
  if (method === 'downloads.start') {
    if (typeof params.url !== 'string' || !/^(https?:|data:)/i.test(params.url)) throw new Error('Download URL must use http, https, or data');
    if (params.filename !== undefined && (typeof params.filename !== 'string' || !params.filename)) throw new Error('filename must be a non-empty path relative to the Downloads directory');
    const id = await chrome.downloads.download({ url: params.url, ...(params.filename === undefined ? {} : { filename: params.filename }), saveAs: false, conflictAction: 'uniquify' });
    return downloadInfo(id);
  }
  if (method === 'downloads.info') return downloadInfo(params.id);
  if (method === 'downloads.list') {
    const limit = params.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be an integer between 1 and 100');
    if (params.state !== undefined && !['in_progress', 'complete', 'interrupted'].includes(params.state)) throw new Error('Unknown download state');
    return (await chrome.downloads.search({ limit, orderBy: ['-startTime'], ...(params.state === undefined ? {} : { state: params.state }) })).map(downloadMetadata);
  }
  if (method.startsWith('teach.')) return teachDispatch(method, params);
  if (method === 'windows.list') {
    const allWindows = await chrome.windows.getAll({ populate: true });
    return allWindows.map(w => {
      const tabs = w.tabs || [];
      const activeTab = tabs.find(t => t.active);
      return {
        id: w.id,
        type: w.type || 'unknown',
        state: w.state || 'unknown',
        focused: !!w.focused,
        top: w.top, left: w.left, width: w.width, height: w.height,
        tabCount: tabs.length,
        activeTabId: activeTab?.id ?? null,
        activeTabTitle: activeTab?.title || ''
      };
    });
  }
  if (method === 'windows.create') {
    const url = params.url || 'about:blank';
    if (typeof url !== 'string') throw new Error('url must be a string');
    if (params.focused === true) throw new Error('windows.create with focused:true is disabled to preserve background-only operation');
    const focused = params.focused === undefined ? false : params.focused;
    if (typeof focused !== 'boolean') throw new Error('focused must be a boolean');
    const state = params.state ?? 'normal';
    if (!['normal', 'minimized', 'maximized', 'fullscreen'].includes(state)) throw new Error('Unknown window state');
    const createOpts = { url, focused, type: 'normal' };
    const hasBounds = [params.width, params.height, params.left, params.top].some(v => v !== undefined);
    if (hasBounds) {
      for (const key of ['width', 'height', 'left', 'top']) {
        if (params[key] !== undefined) {
          if (!Number.isInteger(params[key])) throw new Error(`${key} must be an integer`);
          createOpts[key] = params[key];
        }
      }
    } else {
      createOpts.state = state;
    }
    const win = await chrome.windows.create(createOpts);
    const tab = win.tabs?.[0] || (await chrome.tabs.query({ windowId: win.id }))[0];
    if (tab?.id !== undefined) {
      await touchIdleTab(tab.id, true);
      await manageTab(tab.id);
    }
    const refreshedTab = tab?.id !== undefined ? await chrome.tabs.get(tab.id).catch(() => tab) : null;
    return {
      windowId: win.id,
      tabId: refreshedTab?.id ?? null,
      state: win.state || state,
      focused: !!win.focused,
      url: refreshedTab?.url || refreshedTab?.pendingUrl || url,
      title: refreshedTab?.title || ''
    };
  }
  if (method === 'windows.restore') {
    let targetWindowId = params.windowId;
    if (targetWindowId === undefined && Number.isInteger(params.tabId)) {
      targetWindowId = (await chrome.tabs.get(params.tabId)).windowId;
    }
    const allWindows = await chrome.windows.getAll({ populate: true });
    let win = targetWindowId !== undefined
      ? allWindows.find(w => w.id === targetWindowId)
      : allWindows.find(w => w.type === 'normal' && w.state === 'minimized') || allWindows.find(w => w.type === 'normal');
    if (!win) throw new Error('No normal Chrome window available to restore');
    const activeTab = (win.tabs || []).find(t => t.active);
    if (params.checkOnly) {
      return { windowId: win.id, state: win.state || 'unknown', focused: !!win.focused, activeTabId: activeTab?.id ?? null, activeTabTitle: activeTab?.title || '' };
    }
    const updated = win.state === 'minimized'
      ? await chrome.windows.update(win.id, { state: 'normal', focused: false })
      : win;
    return { windowId: updated.id, state: updated.state || 'normal', focused: !!updated.focused, activeTabId: activeTab?.id ?? null, activeTabTitle: activeTab?.title || '' };
  }
  if (method === 'tabs.list') {
    const windows = new Map((await chrome.windows.getAll()).map(window => [window.id, window]));
    return (await chrome.tabs.query({})).map(({ id, windowId, title, url, active, status, groupId, openerTabId }) => ({
      id, windowId, windowType: windows.get(windowId)?.type || 'unknown', windowState: windows.get(windowId)?.state || 'unknown', windowFocused: windows.get(windowId)?.focused ?? false,
      title, url, active, status, groupId, ...(openerTabId === undefined ? {} : { openerTabId }),
      managed: [...managedGroups.values()].some(group => group.id === groupId),
      autoClose: idleTabs.has(id)
    }));
  }
  if (method === 'tabs.create') {
    if (params.active === true) throw new Error('tabs.create with active:true is disabled to preserve background-only operation');
    const url = params.url || 'about:blank';
    const allWindows = await chrome.windows.getAll();
    const byId = new Map(allWindows.map(w => [w.id, w]));
    let agentWin = null;
    if (params.windowId !== undefined) {
      const candidate = byId.get(params.windowId);
      if (candidate && candidate.type === 'normal' && !candidate.focused && candidate.state !== 'minimized') agentWin = candidate;
    } else {
      for (const [windowId] of managedGroups) {
        const group = await existingGroup(windowId);
        const candidate = group && byId.get(windowId);
        if (candidate && candidate.type === 'normal' && !candidate.focused && candidate.state !== 'minimized') {
          agentWin = candidate;
          break;
        }
      }
    }
    let tab;
    if (agentWin) {
      tab = await chrome.tabs.create({ url, windowId: agentWin.id, active: false });
    } else {
      const win = await chrome.windows.create({ url, focused: false, state: 'normal', type: 'normal' });
      tab = win.tabs?.[0] || (await chrome.tabs.query({ windowId: win.id }))[0];
    }
    await touchIdleTab(tab.id, true);
    await manageTab(tab.id);
    return chrome.tabs.get(tab.id);
  }
  const tabMethods = new Set(['dialogs.handle', 'tabs.close', 'groups.manage', 'groups.release', 'tabs.navigate', 'page.upload', 'page.snapshot', 'page.evaluate', 'page.click', 'page.hover', 'page.mouse', 'page.type', 'page.key', 'page.scroll', 'page.screenshot', 'cdp.send']);
  if (!tabMethods.has(method)) throw new Error(`Unknown method: ${method}`);
  const tabId = params.tabId;
  if (!Number.isInteger(tabId)) throw new Error('tabId must be an integer');
  if (method === 'dialogs.handle') {
    if (typeof params.accept !== 'boolean') throw new Error('accept must be a boolean');
    if (params.promptText !== undefined && typeof params.promptText !== 'string') throw new Error('promptText must be a string');
    return cdp(tabId, 'Page.handleJavaScriptDialog', { accept: params.accept, ...(params.promptText === undefined ? {} : { promptText: params.promptText }) });
  }
  if (method === 'tabs.close') {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`tabs.close timed out after ${TAB_CLOSE_TIMEOUT_MS}ms; Chrome may still close tab ${tabId}`)), TAB_CLOSE_TIMEOUT_MS);
    });
    try {
      await Promise.race([chrome.tabs.remove(tabId), deadline]);
    } finally {
      clearTimeout(timer);
    }
    pointers.delete(tabId);
    return { closed: true };
  }
  if (method === 'groups.manage') return manageTab(tabId, params);
  if (method === 'groups.release') {
    idleTabs.delete(tabId);
    await saveIdleTabs();
    const tab = await chrome.tabs.get(tabId);
    const group = await existingGroup(tab.windowId);
    const grouped = !!group && tab.groupId === group.id;
    if (grouped) await chrome.tabs.ungroup([tabId]);
    const detached = attached.has(tabId);
    if (detached) { await chrome.debugger.detach({ tabId }); attached.delete(tabId); }
    return { tabId, released: grouped || detached };
  }
  if (method === 'tabs.navigate') {
    await manageTab(tabId);
    const updated = await chrome.tabs.update(tabId, { url: params.url });
    if (params.wait === false) return updated;
    return { ...updated, ...await settleNavigation(tabId, params) };
  }
  if (method === 'page.upload') return upload(tabId, params);
  if (method === 'page.snapshot') {
    await assertWindowNotMinimized(tabId);
    if (!params.refs) return pageCall(tabId, snapshot, params);
    const refStart = nextElementRef;
    nextElementRef += 500;
    // Reserve before exposing references, including across service-worker restarts.
    await chrome.storage.session.set({ nextElementRef });
    return pageCall(tabId, snapshot, { ...params, refStart });
  }
  if (method === 'page.evaluate') {
    if (typeof params.expression !== 'string') throw new Error('expression must be a string');
    return evaluate(tabId, params.expression);
  }
  if ((method === 'page.click' || method === 'page.type') && params.ref !== undefined) {
    if (typeof params.ref !== 'string' || !/^e[1-9]\d*$/.test(params.ref)) throw new Error('ref must be an element reference such as e1 from a snapshot');
    if (params.selector !== undefined || params.match !== undefined || params.x !== undefined || params.y !== undefined) throw new Error('Use ref alone, without selector, match, or coordinates');
  }
  if (method === 'page.click') return click(tabId, params);
  if (method === 'page.hover') {
    await assertWindowNotMinimized(tabId);
    return { hovered: true, ...await mouse(tabId, 'mouseMoved', await point(tabId, params)) };
  }
  if (method === 'page.mouse') {
    const types = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' };
    if (!Object.hasOwn(types, params.action)) throw new Error('action must be move, down, or up');
    await assertWindowNotMinimized(tabId);
    if (params.action !== 'move') await enableFocusEmulation(tabId);
    const last = pointers.get(tabId);
    const target = params.selector || params.x !== undefined || params.y !== undefined || params.action === 'move' || !last ? await point(tabId, params) : last;
    return { action: params.action, ...await mouse(tabId, types[params.action], target, params) };
  }
  if (method === 'page.type') {
    if (typeof params.text !== 'string') throw new Error('text must be a string');
    await assertWindowNotMinimized(tabId);
    await enableFocusEmulation(tabId);
    if (params.selector || params.ref) await pageCall(tabId, targetAction, { ...params, action: 'type' });
    // `keys` sends real keydown/keypress/keyup per character, which is what
    // comboboxes and autocompletes listen to; the default inserts text in one go.
    // `keys` sends real keydown/keyup per character, which is what
    // comboboxes and autocompletes listen to; the default inserts text in one go.
    // Characters without a physical US key (such as non-ASCII letters or emoji)
    // fall back to Input.insertText so they are never silently dropped.
    if (params.keys) {
      for (const char of params.text) {
        if (char === '\n') await pressKey(tabId, { key: 'Enter' });
        else if (char === '\t') await pressKey(tabId, { key: 'Tab' });
        else if (Object.hasOwn(usKeys, char)) await pressKey(tabId, { key: char });
        else await cdp(tabId, 'Input.insertText', { text: char });
      }
      return { typed: true, keys: true };
    }
    await cdp(tabId, 'Input.insertText', { text: params.text });
    return { typed: true };
  }
  if (method === 'page.key') {
    if (typeof params.key !== 'string' || !params.key) throw new Error('key must be a string');
    const count = params.count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('count must be an integer from 1 to 100');
    await assertWindowNotMinimized(tabId);
    await enableFocusEmulation(tabId);
    for (let i = 0; i < count; i++) await pressKey(tabId, params);
    return { pressed: true, ...(count > 1 ? { count } : {}) };
  }
  if (method === 'page.scroll') return pageCall(tabId, ({ x = 0, y = 600 }) => { window.scrollBy(x, y); return { x: scrollX, y: scrollY }; }, params);
  if (method === 'page.screenshot') {
    await assertWindowNotMinimized(tabId);
    let clip;
    if (params.fullPage) {
      const layout = await cdp(tabId, 'Page.getLayoutMetrics');
      const size = layout.cssContentSize || layout.contentSize;
      clip = { x: size.x, y: size.y, width: size.width, height: size.height, scale: 1 };
    }
    const capture = { format: params.format || 'png', ...(params.quality === undefined ? {} : { quality: params.quality }), ...(clip ? { clip } : {}), captureBeyondViewport: !!params.fullPage };
    // Page.captureScreenshot hangs on a background or just-navigated tab. It is a
    // read, so retry it in place instead of failing and cancelling queued work.
    let lastError;
    for (let attempt = 1; attempt <= SCREENSHOT_ATTEMPTS; attempt++) {
      try {
        const image = await cdp(tabId, 'Page.captureScreenshot', capture, { timeoutMs: SCREENSHOT_TIMEOUT_MS, cancelOnTimeout: false });
        return attempt > 1 ? { ...image, attempts: attempt } : image;
      } catch (error) {
        if (!error.cdpTimeout) throw error;
        lastError = error;
        await enableFocusEmulation(tabId);
      }
    }
    throw new Error(`Page.captureScreenshot timed out ${SCREENSHOT_ATTEMPTS} times (${SCREENSHOT_TIMEOUT_MS}ms each); the tab may be hidden, frozen or busy. ${lastError.message}`);
  }
  if (method === 'cdp.send') {
    if (typeof params.method !== 'string') throw new Error('CDP method must be a string');
    if (FORBIDDEN_CDP_METHODS.has(params.method)) throw new Error(`CDP method ${params.method} is disabled to preserve background-only operation`);
    await assertWindowNotMinimized(tabId);
    return cdp(tabId, params.method, params.params || {});
  }
  throw new Error(`Unknown method: ${method}`);
}

function connect() {
  if (!enabled || socket) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  status = 'Connecting…';
  const ws = socket = new WebSocket(ENDPOINT);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', protocol: 1, browserId, version: chrome.runtime.getManifest().version, code }));
  ws.onmessage = async event => {
    if (socket !== ws || !enabled) return;
    let message;
    try { message = JSON.parse(event.data); } catch { ws.close(); return; }
    if (message.type === 'ready') {
      clearTimeout(handshakeTimer);
      retryDelay = 1000;
      status = 'Connected — browser control enabled';
      browser = { ...browser, ...message.browser, connected: true };
      renameManagedGroups().catch(() => {});
      if (typeof teachFlush === 'function') teachFlush();
      return;
    }
    if (message.type === 'browser') {
      browser = { ...browser, ...message.browser };
      renameManagedGroups().catch(() => {});
      return;
    }
    if (message.type === 'pong') return;
    if (!enabled || !message.id || typeof message.method !== 'string') return;
    const requestedGeneration = generation;
    commands.set(message.id, { method: message.method, ...(Number.isInteger(message.params?.tabId) ? { tabId: message.params.tabId } : {}), queuedAt: Date.now(), startedAt: null });
    try {
      const execute = async () => {
        if (!enabled || requestedGeneration !== generation) throw new Error('Browser access was disconnected');
        commands.get(message.id).startedAt = Date.now();
        activeGeneration = requestedGeneration;
        const id = message.params?.tabId;
        if (Number.isInteger(id)) busyTabs.set(id, (busyTabs.get(id) || 0) + 1);
        try {
          await touchIdleTab(id);
          return await (message.method === 'downloads.wait'
            ? waitForDownload(message.params || {}, requestedGeneration)
            : dispatch(message.method, message.params));
        } finally {
          if ((busyTabs.get(id) || 0) > 1) busyTabs.set(id, busyTabs.get(id) - 1); else busyTabs.delete(id);
          await touchIdleTab(id);
        }
      };
      // Transfers and dialog handling must not wait behind page actions; a dialog
      // can be the reason an earlier navigation or tab close is still waiting.
      // Reloading is the way out of a stuck queue, so it never waits either.
      const bypassQueue = ['downloads.wait', 'dialogs.handle', 'extension.info', 'extension.reload', 'runtime.info'].includes(message.method);
      const work = bypassQueue ? execute() : commandQueue.then(execute);
      if (!bypassQueue) commandQueue = work.catch(() => {});
      const result = await work;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: message.id, result: result ?? null }));
    } catch (error) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: message.id, error: error.message }));
    } finally {
      commands.delete(message.id);
    }
  };
  ws.onerror = () => { status = 'Bridge unavailable; retrying automatically'; };
  ws.onclose = event => {
    if (socket !== ws) return;
    socket = undefined;
    browser = { ...browser, connected: false };
    generation++;
    clearInterval(heartbeat);
    clearTimeout(handshakeTimer);
    if (!enabled) { status = 'Paused'; return; }
    if (event?.code === 1008) {
      const reason = event.reason || 'Bridge rejected the connection';
      status = `Connection rejected: ${reason}; retrying automatically`;
    } else status = 'Bridge disconnected; retrying automatically';
    reconnectTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 5000);
  };
  handshakeTimer = setTimeout(() => {
    if (socket !== ws) return;
    ws.onclose({ code: 1006 });
    ws.close();
  }, 10000);
  clearInterval(heartbeat);
  heartbeat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' })); }, 20000);
}
async function disconnect() {
  enabled = false;
  generation++;
  await chrome.storage.local.set({ enabled: false, paused: true });
  await chrome.storage.local.remove('token');
  await chrome.storage.local.remove('connectionError');
  clearInterval(heartbeat);
  clearTimeout(reconnectTimer);
  clearTimeout(handshakeTimer);
  socket?.close();
  socket = undefined;
  browser = { ...browser, connected: false };
  status = 'Paused';
  await Promise.allSettled([...initializing.values()]);
  await Promise.allSettled([...attached].map(tabId => chrome.debugger.detach({ tabId })));
  attached.clear();
}
chrome.debugger.onDetach.addListener(({ tabId }) => attached.delete(tabId));
chrome.tabs.onRemoved.addListener(id => {
  idleTabs.delete(id); pointers.delete(id); saveIdleTabs().catch(() => {});
});
chrome.tabs.onCreated.addListener(tab => {
  // Links/popups opened by agent-owned tabs inherit their lifetime and stay unfocused.
  if (idleTabs.has(tab.openerTabId)) {
    touchIdleTab(tab.id, true).catch(() => {});
    if (Number.isInteger(tab.windowId)) {
      chrome.windows.get(tab.windowId).then(win => {
        if (win?.focused && win.type === 'popup') {
          return chrome.windows.update(tab.windowId, { focused: false });
        }
      }).catch(() => {});
    }
  }
});
chrome.tabs.onActivated.addListener(({ tabId }) => touchIdleTab(tabId).catch(() => {}));
chrome.tabGroups.onRemoved.addListener(group => {
  for (const [windowId, known] of managedGroups) if (known.id === group.id) managedGroups.delete(windowId);
  saveGroups().catch(() => {});
});
// Chrome starts the worker for these events after a reload or browser launch;
// loading the script is enough to connect.
chrome.runtime.onInstalled.addListener(() => {});
chrome.runtime.onStartup.addListener(() => {});
chrome.alarms.onAlarm.addListener(async ({ name }) => {
  await startup;
  if (name === 'idle-tabs') await closeIdleTabs();
  if (name === 'reconnect' && enabled && !socket) connect();
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message?.type === 'teach-event') return;
  (async () => {
    await startup;
    if (message.type === 'disconnect') await disconnect();
    if (message.type === 'connect') {
      await disconnect();
      enabled = true;
      retryDelay = 1000;
      await chrome.storage.local.set({ enabled: true, paused: false });
      connect();
    }
    const autoCloseTabs = message.type === 'status' && idleTabs.size
      ? (await chrome.tabs.query({})).filter(tab => idleTabs.has(tab.id) && !tab.pinned)
        .map(tab => tab.title || tab.pendingUrl || tab.url || 'Untitled tab')
      : [];
    reply({ enabled, status, browser, tabIdleMinutes, autoCloseTabs });
  })().catch(error => reply({ enabled, status: error.message, browser }));
  return true;
});
// Teach recording lives in its own file; the unit tests load this file alone.
if (typeof importScripts === 'function') importScripts('teach.js');
