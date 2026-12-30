/**
 * CloakWP block preview — editor-side bridge to the frontend iframe.
 *
 * In the Gutenberg editor, each CloakWP ACF block shows a live preview of the
 * real frontend UI inside an iframe (see block-preview.php). When you edit a
 * field, ACF normally re-fetches the whole preview HTML via AJAX (~2–3s) and
 * replaces the markup — which would remount the iframe and feel slow.
 *
 * This script prevents that and makes previews feel instant:
 *
 * 1. Keep the iframe alive
 *    When ACF tries to swap in new preview HTML, we return the previous HTML
 *    instead (once the iframe is live). The iframe stays mounted; only the
 *    data inside it changes.
 *
 * 2. Push data with postMessage (not inline <script>)
 *    ACF's block render path often strips or skips inline scripts, so we don't
 *    rely on them. The decoupled frontend iframe announces itself with
 *    { type: "cloakwp-preview-ready", previewKey }. We remember that window and
 *    postMessage updated block JSON to it whenever fields change.
 *
 * 3. Optimistic updates
 *    On typing / changing fields, we patch the last-known block data locally
 *    and postMessage immediately — no waiting for ACF's AJAX. Nesting is
 *    resolved by walking the ACF parent chain into a single JSON path
 *    (groups, clones, repeater row indices, flexible layouts) so any depth
 *    works without per-shape special cases. Fields whose editor value is only
 *    an ID or row count (gallery, image, file, relationship, and similar)
 *    are not patched locally. Those edits mark the block so the next
 *    fetch-block JSON is applied even if an earlier keystroke would have
 *    made that response look stale. Repeater row *removals* splice the
 *    pending array immediately; *additions* wait for fetch-block.
 *
 * 4. Ignore stale AJAX responses
 *    ACF still runs fetch-block in the background. Each request is stamped
 *    with an "epoch" at send time. If you typed again before that request
 *    finished, we drop its result so an older server payload can't overwrite
 *    a newer optimistic edit (e.g. add a letter, delete it, then see the
 *    letter flash back).
 *
 * Pending payloads are kept after send so iframe remounts / double-mounts
 * can re-handshake with another "ready" and still get the latest data.
 *
 * Important: once an iframe shell is cached for a previewKey, we always return
 * that same HTML string from `blocks/preview/render` — including before the
 * ready handshake completes. ACF setHtml no-ops on identical strings, which is
 * what keeps the iframe alive across fetch-block. Returning a newer/stub HTML
 * while the iframe is still loading tears it down and leaves new blocks blank
 * until a full editor reload.
 */
(function () {
  "use strict";

  /** @type {Map<string, string>} previewKey -> last HTML accepted by setHtml */
  const htmlCache = new Map();

  /** @type {Set<string>} */
  const readyKeys = new Set();

  /**
   * @typedef {{ blockData: unknown, isPageDark: boolean }} PendingPayload
   * @type {Map<string, PendingPayload>}
   */
  const pendingByKey = new Map();

  /** @type {Map<string, Window>} */
  const readySourcesByKey = new Map();

  /** @type {Map<string, string>} previewKey -> origin from the iframe's ready message */
  const readyOriginsByKey = new Map();

  /**
   * ACF replaces its temporary server-rendered block ID with Gutenberg's
   * client ID in returned HTML. It cannot replace that ID inside the signed
   * token, so the editor-facing key and iframe protocol key can differ.
   * @type {Map<string, string>} editor key -> signed protocol key
   */
  const protocolKeysByEditorKey = new Map();

  /** @type {Map<string, string>} signed protocol key -> editor key */
  const editorKeysByProtocolKey = new Map();

  /** @type {Map<string, number>} previewKey -> optimistic epoch (monotonic) */
  const lastOptimisticEpochByKey = new Map();

  /**
   * Preview keys waiting on fetch-block because the edit can't be represented
   * from field.val() (attachment IDs, new repeater rows, etc.).
   * Value is the optimistic epoch at the time of that edit; a later response
   * is accepted when its fetch epoch is at least this value.
   * @type {Map<string, number>}
   */
  const serverRenderEpochByKey = new Map();

  /** @type {Map<string, Record<string, unknown>>} */
  const previewAttributesByKey = new Map();
  /** @type {Map<string, JQuery.jqXHR>} */
  const refreshRequestsByKey = new Map();
  /** @type {Map<string, number>} Ignore requests older than a successful refresh. */
  const refreshSequenceByKey = new Map();
  let fetchBlockSequence = 0;

  /**
   * Global optimistic epoch. Bumped on every accepted optimistic edit.
   * Each fetch-block captures the epoch at send; on completion we compare
   * against the latest optimistic epoch for that preview key.
   * (FIFO start-times break when responses finish out of order.)
   */
  let optimisticEpoch = 0;

  /**
   * Meta for completed fetch-block XHRs, pushed in onreadystatechange(4)
   * immediately before ACF's handler so blocks/preview/render can shift the
   * matching request (not a start-time FIFO).
   * @type {{ epoch: number, sequence: number }[]}
   */
  const fetchBlockCompletedMeta = [];

  let initialized = false;

  if (typeof XMLHttpRequest !== "undefined") {
    const xhrOpen = XMLHttpRequest.prototype.open;
    const xhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__cloakwpUrl = typeof url === "string" ? url : String(url);
      return xhrOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (body) {
      const url = this.__cloakwpUrl || "";
      const bodyStr = typeof body === "string" ? body : "";
      const isFetchBlock =
        url.indexOf("fetch-block") !== -1 ||
        bodyStr.indexOf("fetch-block") !== -1 ||
        bodyStr.indexOf("acf%2Fajax%2Ffetch-block") !== -1;
      if (isFetchBlock) {
        // Capture epoch/time on THIS xhr; push onto completed queue when RS=4
        // (before ACF processes the body) so out-of-order completions stay matched.
        const meta = {
          epoch: optimisticEpoch,
          sequence: ++fetchBlockSequence,
        };
        const xhr = this;
        const prevRsc = xhr.onreadystatechange;
        xhr.onreadystatechange = function () {
          if (
            xhr.readyState === 4 &&
            bodyStr.indexOf("cloakwp_preview_refresh") === -1
          ) {
            fetchBlockCompletedMeta.push(meta);
          }
          if (typeof prevRsc === "function") {
            return prevRsc.apply(this, arguments);
          }
        };
      }
      return xhrSend.apply(this, arguments);
    };
  }

  /** @type {Map<string, HTMLIFrameElement>} previewKey -> iframe element when found via contentWindow */
  const readyIframesByKey = new Map();

  /** @type {Map<string, ReturnType<typeof setTimeout>[]>} */
  const heightRequestTimersByKey = new Map();

  /**
   * @returns {Document[]}
   */
  function collectEditorDocuments() {
    /** @type {Document[]} */
    const docs = [];
    /** @type {Set<Document>} */
    const seen = new Set();

    /**
     * @param {Document | null | undefined} doc
     */
    function add(doc) {
      if (!doc || seen.has(doc)) return;
      seen.add(doc);
      docs.push(doc);
      const iframes = doc.querySelectorAll("iframe");
      for (let i = 0; i < iframes.length; i++) {
        try {
          add(iframes[i].contentDocument);
        } catch {
          /* cross-origin */
        }
      }
    }

    add(document);
    return docs;
  }

  /**
   * Gutenberg's canvas is an iframe. `enqueue_block_editor_assets` CSS often
   * stays on the parent admin document, so hover/gear rules never apply to
   * preview markup. Inject the same rules into every reachable editor document.
   *
   * The click shield is a direct child of the unselected block wrapper. A
   * descendant `.wp-block:not(.is-selected)` selector stays active while any
   * ancestor group is unselected, so the shield never lifts after selection.
   */
  var CANVAS_PREVIEW_CSS =
    ".decoupled-block-preview-ctnr{position:relative}" +
    ".block-editor-block-list__block:not(.is-selected)>.decoupled-block-preview-ctnr::before{" +
    "content:'';position:absolute;inset:0;z-index:40;cursor:pointer}" +
    ".cloakwp-block-selector{display:none!important;position:absolute;width:24px;height:24px;max-width:32px;max-height:32px;padding:6px;z-index:50;color:#fff;cursor:pointer;pointer-events:auto;background-color:var(--wp-admin-theme-color,#007cba);border-bottom-right-radius:3px;box-shadow:0 1px 3px rgba(0,0,0,.3)}" +
    ".cloakwp-block-selector:hover{background-color:var(--wp-admin-theme-color-darker-10,#006ba1)}" +
    ".block-editor-block-list__block:not(.is-selected)>.decoupled-block-preview-ctnr:hover .cloakwp-block-selector{display:block!important}";

  function ensureCanvasPreviewStyles() {
    var docs = collectEditorDocuments();
    for (var i = 0; i < docs.length; i++) {
      var doc = docs[i];
      try {
        if (doc.getElementById("cloakwp-preview-canvas-css")) continue;
        var style = doc.createElement("style");
        style.id = "cloakwp-preview-canvas-css";
        style.textContent = CANVAS_PREVIEW_CSS;
        (doc.head || doc.documentElement).appendChild(style);
      } catch (e) {
        /* ignore */
      }
    }
  }

  /**
   * Match a nested iframe by Window identity. Preview iframes are cross-origin
   * (frontend) and live inside Gutenberg's same-origin canvas, so attribute
   * selectors on the parent document miss them and contentDocument throws —
   * but contentWindow === source still works.
   *
   * @param {Window} source
   * @returns {HTMLIFrameElement | null}
   */
  function findIframeByContentWindow(source) {
    if (!source) return null;
    const docs = collectEditorDocuments();
    for (let d = 0; d < docs.length; d++) {
      let list;
      try {
        list = docs[d].querySelectorAll("iframe");
      } catch {
        continue;
      }
      for (let i = 0; i < list.length; i++) {
        try {
          if (list[i].contentWindow === source) return list[i];
        } catch {
          /* ignore */
        }
      }
    }
    return null;
  }

  /**
   * @param {string} key
   * @returns {Element | null}
   */
  function findPreviewRootByKey(key) {
    if (!key) return null;
    const selector =
      '.decoupled-block-preview-ctnr[data-cloakwp-preview-key="' +
      key.replace(/"/g, '\\"') +
      '"]';
    const docs = collectEditorDocuments();
    for (let i = 0; i < docs.length; i++) {
      const el = docs[i].querySelector(selector);
      if (el) return el;
    }
    return null;
  }

  /**
   * @param {string} key
   * @returns {HTMLIFrameElement | null}
   */
  function findPreviewIframeByKey(key) {
    if (!key) return null;
    const selector =
      'iframe[data-cloakwp-preview-key="' +
      key.replace(/"/g, '\\"') +
      '"], iframe[id="' +
      key.replace(/"/g, '\\"') +
      '"]';
    const docs = collectEditorDocuments();
    for (let i = 0; i < docs.length; i++) {
      const el = docs[i].querySelector(selector);
      if (el instanceof HTMLIFrameElement) return el;
    }
    return readyIframesByKey.get(key) || null;
  }

  /**
   * @returns {HTMLIFrameElement[]}
   */
  function findAllPreviewIframes() {
    /** @type {HTMLIFrameElement[]} */
    const out = [];
    const docs = collectEditorDocuments();
    for (let i = 0; i < docs.length; i++) {
      const list = docs[i].querySelectorAll(
        "iframe[data-cloakwp-preview-key], iframe.block-preview-iframe",
      );
      for (let j = 0; j < list.length; j++) {
        if (list[j] instanceof HTMLIFrameElement) out.push(list[j]);
      }
    }
    readyIframesByKey.forEach(function (frame) {
      if (out.indexOf(frame) === -1) out.push(frame);
    });
    return out;
  }

  /**
   * @param {string} html
   * @returns {string | null}
   */
  function parseTokenPreviewKeyFromHtml(html) {
    if (!html) return null;
    const match = html.match(/token=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/);
    if (!match) return null;
    try {
      let payload = match[1].split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
      while (payload.length % 4) payload += "=";
      const parsed = JSON.parse(atob(payload));
      return typeof parsed.previewKey === "string" ? parsed.previewKey : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {string} editorKey
   * @param {string} protocolKey
   */
  function linkPreviewKeys(editorKey, protocolKey) {
    if (!editorKey || !protocolKey) return;

    const previousProtocolKey = protocolKeysByEditorKey.get(editorKey);
    if (previousProtocolKey && previousProtocolKey !== protocolKey) {
      editorKeysByProtocolKey.delete(previousProtocolKey);
    }
    const previousEditorKey = editorKeysByProtocolKey.get(protocolKey);
    if (previousEditorKey && previousEditorKey !== editorKey) {
      protocolKeysByEditorKey.delete(previousEditorKey);
    }

    // A fresh AJAX token can use the editor key itself. Drop the old preload
    // alias or updates will still target its server-generated protocol key.
    if (editorKey === protocolKey) {
      protocolKeysByEditorKey.delete(editorKey);
      editorKeysByProtocolKey.delete(protocolKey);
      return;
    }

    protocolKeysByEditorKey.set(editorKey, protocolKey);
    editorKeysByProtocolKey.set(protocolKey, editorKey);
  }

  /**
   * @param {string} key
   * @returns {PendingPayload | null}
   */
  function pendingFromHtmlCache(key) {
    if (!key) return null;
    let found = null;
    htmlCache.forEach(function (html, cacheKey) {
      if (found) return;
      const hits =
        cacheKey === key ||
        (typeof html === "string" && html.indexOf(key) !== -1);
      if (!hits) return;
      const blockData = parseBlockDataFromHtml(html);
      if (!blockData) return;
      found = {
        blockData: blockData,
        isPageDark: parseIsPageDark(html),
      };
    });
    return found;
  }

  /**
   * @param {string} a
   * @param {string} b
   * @returns {boolean}
   */
  function originsCompatible(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    try {
      const urlA = new URL(a);
      const urlB = new URL(b);
      return urlA.hostname === urlB.hostname && urlA.port === urlB.port;
    } catch {
      return false;
    }
  }

  /**
   * Prefer the iframe's actual src origin (what postMessage must target).
   * `data-cloakwp-preview-origin` can disagree after portless TLS or when
   * FRONTEND_URL doesn't match the loaded URL.
   *
   * @param {HTMLIFrameElement} iframe
   * @returns {string}
   */
  function getPreviewOrigin(iframe) {
    try {
      if (iframe && iframe.src) {
        const fromSrc = new URL(iframe.src, window.location.href).origin;
        if (fromSrc) return fromSrc;
      }
    } catch {
      /* ignore */
    }
    const root = iframe.closest(".decoupled-block-preview-ctnr");
    const configured =
      root && root.getAttribute("data-cloakwp-preview-origin");
    if (configured) return configured;
    return "";
  }

  /**
   * Resolve an exact iframe binding. A source cannot claim another preview key.
   *
   * When Gutenberg's canvas iframe is opaque to this script (common: assets
   * load on the parent, preview iframes live inside the canvas), DOM lookup
   * fails. Fall back to the Window/origin captured from cloakwp-preview-ready.
   *
   * @param {Window} source
   * @param {string} key
   * @returns {{ iframe: HTMLIFrameElement | null, origin: string, key: string, protocolKey: string } | null}
   */
  function resolvePreviewBinding(source, key) {
    if (!key) return null;

    const editorKey = editorKeysByProtocolKey.get(key) || key;
    const protocolKey = protocolKeysByEditorKey.get(editorKey) || key;

    // Identify the preview iframe by its rewritten editor key first.
    let iframe = findPreviewIframeByKey(editorKey);
    if (iframe) {
      const origin =
        getPreviewOrigin(iframe) ||
        readyOriginsByKey.get(editorKey) ||
        readyOriginsByKey.get(protocolKey);
      if (origin) {
        readyIframesByKey.set(editorKey, iframe);
        return { iframe, origin, key: editorKey, protocolKey };
      }
    }

    iframe =
      findIframeByContentWindow(source) ||
      readyIframesByKey.get(editorKey) ||
      null;
    if (iframe) {
      readyIframesByKey.set(editorKey, iframe);
      const origin =
        getPreviewOrigin(iframe) ||
        readyOriginsByKey.get(editorKey) ||
        readyOriginsByKey.get(protocolKey) ||
        "";
      if (origin) {
        return { iframe, origin, key: editorKey, protocolKey };
      }
    }

    const readyOrigin =
      readyOriginsByKey.get(editorKey) ||
      readyOriginsByKey.get(protocolKey);
    if (readyOrigin) {
      return {
        iframe: iframe || null,
        origin: readyOrigin,
        key: editorKey,
        protocolKey,
      };
    }
    return null;
  }

  /**
   * @param {string} html
   * @returns {string | null}
   */
  function parsePreviewKey(html) {
    const match = html.match(/data-cloakwp-preview-key=["']([^"']+)["']/);
    return match ? match[1] : null;
  }

  /**
   * @param {string} html
   * @param {string} className
   * @returns {unknown | null}
   */
  function parseJsonScript(html, className) {
    const re = new RegExp(
      '<script[^>]*class=["\'][^"\']*' +
        className +
        '[^"\']*["\'][^>]*>([\\s\\S]*?)<\\/script>',
      "i",
    );
    const match = html.match(re);
    if (!match) return null;
    try {
      return JSON.parse(match[1]);
    } catch {
      return null;
    }
  }

  /**
   * @param {string} html
   * @returns {unknown | null}
   */
  function parseBlockDataAttr(html) {
    const match = html.match(/data-cloakwp-block-data=["']([^"']+)["']/);
    if (!match) return null;
    try {
      return JSON.parse(atob(match[1]));
    } catch {
      return null;
    }
  }

  /**
   * @param {string} html
   * @returns {boolean}
   */
  function parseIsPageDark(html) {
    const attr = html.match(/data-cloakwp-is-page-dark=["']([01])["']/);
    if (attr) return attr[1] === "1";
    const meta = parseJsonScript(html, "cloakwp-preview-meta");
    if (meta && typeof meta === "object" && "isPageDark" in meta) {
      return !!meta.isPageDark;
    }
    return false;
  }

  /**
   * @param {string} html
   * @returns {unknown | null}
   */
  function parseBlockDataFromHtml(html) {
    return parseJsonScript(html, "cloakwp-block-data") || parseBlockDataAttr(html);
  }

  /**
   * @param {Element | null | undefined} root
   * @returns {PendingPayload | null}
   */
  function readPendingFromRoot(root) {
    if (!root || typeof root.getAttribute !== "function") return null;

    let blockData = null;
    const b64 = root.getAttribute("data-cloakwp-block-data");
    if (b64) {
      try {
        blockData = JSON.parse(atob(b64));
      } catch {
        blockData = null;
      }
    }

    if (!blockData) {
      const el = root.querySelector("script.cloakwp-block-data");
      if (el) {
        try {
          blockData = JSON.parse(el.textContent || "null");
        } catch {
          blockData = null;
        }
      }
    }

    if (!blockData || typeof blockData !== "object") return null;

    return {
      blockData,
      isPageDark: root.getAttribute("data-cloakwp-is-page-dark") === "1",
    };
  }

  /**
   * @param {string} key
   * @returns {PendingPayload | null}
   */
  function bootstrapPendingFromDom(key) {
    const root = findPreviewRootByKey(key);
    const pending = readPendingFromRoot(root);
    if (!pending) return null;
    pendingByKey.set(key, pending);
    return pending;
  }

  /**
   * Height of the editor surface that owns the preview iframe — a stable
   * external reference for viewport-tied frontend content (100vh / 100svh).
   * Prefer the canvas/owner window over the (often collapsed) preview iframe.
   *
   * @param {Window} [source]
   * @returns {number}
   */
  function getEditorPreviewViewportHeight(source) {
    let raw = 0;
    if (source) {
      const iframes = findAllPreviewIframes();
      for (let i = 0; i < iframes.length; i++) {
        if (iframes[i].contentWindow !== source) continue;
        const owner = iframes[i].ownerDocument
          ? iframes[i].ownerDocument.defaultView
          : null;
        const fromOwner = owner && owner.innerHeight ? owner.innerHeight : 0;
        if (fromOwner > 0) {
          raw = fromOwner;
          return Math.max(200, Math.round(raw - editorChromePx(owner)));
        }
      }
    }
    if (raw <= 0) raw = window.innerHeight || 0;
    return Math.max(200, Math.round(raw - editorChromePx(window)));
  }

  /** Default placeholder height for previews that do not depend on vh units. */
  const COMPACT_PREVIEW_HEIGHT_PX = 150;

  /**
   * @param {HTMLIFrameElement | null | undefined} iframe
   * @returns {boolean}
   */
  function usesViewportInitialHeight(iframe) {
    if (!iframe || typeof iframe.closest !== "function") return false;
    const root = iframe.closest(".decoupled-block-preview-ctnr");
    return (
      !!root &&
      root.getAttribute("data-cloakwp-preview-initial-height") === "viewport"
    );
  }

  /**
   * Give ordinary previews a compact placeholder while their frontend loads.
   * Viewport-dependent blocks explicitly opt into one editor screen so
   * min-height heroes do not get trapped measuring against a ~150px iframe.
   *
   * @param {HTMLIFrameElement | null | undefined} iframe
   */
  function ensureInitialPreviewIframeHeight(iframe) {
    if (!iframe) return;
    if (
      iframe.classList &&
      iframe.classList.contains("in-block-inserter")
    ) {
      return;
    }
    const key = iframe.getAttribute("data-cloakwp-preview-key");
    const stored = key ? contentHeightsByKey.get(key) : null;
    if (stored) {
      applyPreviewIframeHeight(iframe, stored);
      if (key) contentSizedPreviewKeys.add(key);
      return;
    }
    if (key && contentSizedPreviewKeys.has(key)) return;

    // A later preview render must not snap a grown iframe back to the
    // placeholder. Pattern blocks often report height before this pass can
    // match their preview key, and the browser default is also 150px.
    const current = parseFloat(iframe.style.height);
    if (
      Number.isFinite(current) &&
      current > COMPACT_PREVIEW_HEIGHT_PX
    ) {
      return;
    }

    const h = usesViewportInitialHeight(iframe)
      ? getEditorPreviewViewportHeight(iframe.contentWindow)
      : COMPACT_PREVIEW_HEIGHT_PX;
    if (h <= 0) return;

    applyPreviewIframeHeight(iframe, h);
  }

  /**
   * @param {HTMLIFrameElement} iframe
   * @param {number} heightPx
   */
  function applyPreviewIframeHeight(iframe, heightPx) {
    const height = Math.round(heightPx) + "px";
    if (iframe.style.height === height) return;
    iframe.style.height = height;
    const parent = iframe.parentNode;
    if (parent && parent.style) parent.style.height = height;
  }

  /**
   * Theme classes on Gutenberg ancestors of a preview iframe (core/group,
   * core/columns). Child iframes cannot inherit canvas `.dark` via CSS.
   *
   * @param {Element | null | undefined} el
   */
  function collectAncestorThemeClasses(el) {
    var dark = false;
    var darker = false;
    var node = el;
    while (node && node.nodeType === 1) {
      var cn = typeof node.className === "string" ? node.className : "";
      if (cn) {
        var hasStyleDark = cn.indexOf("is-style-dark") !== -1;
        if (/(^|\s)dark(\s|$)/.test(cn) || hasStyleDark) dark = true;
        if (/(^|\s)darker(\s|$)/.test(cn) || hasStyleDark) darker = true;
      }
      node = node.parentElement;
    }
    return { dark: dark, darker: darker };
  }

  /**
   * @param {{ iframe: HTMLIFrameElement | null, origin: string, key: string, protocolKey: string }} binding
   * @param {Window | null | undefined} source
   * @param {object} payload
   */
  function postToPreviewWindows(binding, source, payload) {
    if (!binding || !binding.origin) return;
    const targets = [];
    const iframeWindow =
      binding.iframe && binding.iframe.contentWindow
        ? binding.iframe.contentWindow
        : null;
    if (iframeWindow) targets.push(iframeWindow);
    if (source && targets.indexOf(source) === -1) targets.push(source);

    const origins = [binding.origin];
    try {
      const url = new URL(binding.origin);
      const isLocal =
        url.hostname === "localhost" ||
        url.hostname === "wp.localhost" ||
        url.hostname.endsWith(".localhost");
      if (isLocal) {
        const altProtocol = url.protocol === "https:" ? "http:" : "https:";
        const alt = altProtocol + "//" + url.host;
        if (alt !== binding.origin) origins.push(alt);
      }
    } catch {
      /* ignore */
    }

    for (let i = 0; i < targets.length; i++) {
      const win = targets[i];
      if (!win || typeof win.postMessage !== "function") continue;
      for (let j = 0; j < origins.length; j++) {
        try {
          win.postMessage(payload, origins[j]);
        } catch {
          /* ignore */
        }
      }
    }
  }

  /**
   * Recover if the frontend's initial observer/mutation event is missed.
   * Successful height reports cancel the remaining requests.
   *
   * @param {{ iframe: HTMLIFrameElement | null, origin: string, key: string, protocolKey: string }} binding
   * @param {Window | null | undefined} source
   */
  function scheduleHeightRequests(binding, source) {
    if (
      !binding ||
      contentSizedPreviewKeys.has(binding.key) ||
      heightRequestTimersByKey.has(binding.key)
    ) {
      return;
    }

    const timers = [250, 1000, 2500].map(function (delay) {
      return setTimeout(function () {
        postToPreviewWindows(binding, source, {
          type: "cloakwp-preview-get-height",
          previewKey: binding.protocolKey,
        });
      }, delay);
    });
    heightRequestTimersByKey.set(binding.key, timers);
  }

  /**
   * @param {string} key
   */
  function clearHeightRequests(key) {
    const timers = heightRequestTimersByKey.get(key);
    if (!timers) return;
    timers.forEach(clearTimeout);
    heightRequestTimersByKey.delete(key);
  }

  function sendUpdateToSource(source, blockData, isPageDark, key) {
    const binding = resolvePreviewBinding(source, key || "");
    var iframe =
      (binding && binding.iframe) ||
      findIframeByContentWindow(source) ||
      null;
    var ancestorTheme = collectAncestorThemeClasses(
      iframe || findPreviewRootByKey(key || "") || null,
    );
    var sentBodyClass = [];
    if (isPageDark || ancestorTheme.dark) sentBodyClass.push("dark");
    if (isPageDark || ancestorTheme.darker) sentBodyClass.push("darker");
    var sentBodyClassName = sentBodyClass.join(" ");
    if (!binding) return;

    // Always send — the frontend needs an external "one screen" reference for
    // viewport-tied content (100vh heroes), whose height is otherwise
    // self-referential inside an auto-sized iframe.
    const previewViewportHeight = getEditorPreviewViewportHeight(
      (binding.iframe && binding.iframe.contentWindow) || source,
    );
    const payload = {
      type: "cloakwp-preview-update",
      previewKey: binding.protocolKey,
      blockData: blockData || null,
      bodyClassName: sentBodyClassName,
      previewUsesViewportHeight: usesViewportInitialHeight(binding.iframe),
      previewViewportHeight:
        previewViewportHeight > 0 ? previewViewportHeight : undefined,
    };

    // Gutenberg nests the Next.js iframe in the editor canvas. event.source
    // from the ready handshake can be the canvas rather than the preview
    // window; posting to that Window with the frontend origin is dropped.
    postToPreviewWindows(binding, source, payload);
  }

  /**
   * Rebroadcast the editor viewport reference when the editor window resizes,
   * so pinned viewport-tied previews track the new "one screen" height.
   */
  let editorResizeTimer = null;
  function broadcastEditorViewportHeight() {
    if (editorResizeTimer) clearTimeout(editorResizeTimer);
    editorResizeTimer = setTimeout(function () {
      editorResizeTimer = null;
      readySourcesByKey.forEach(function (source, key) {
        const binding = resolvePreviewBinding(source, key);
        if (!binding) return;
        const h = getEditorPreviewViewportHeight(source);
        if (h > 0) {
          postToPreviewWindows(binding, source, {
            type: "cloakwp-preview-update",
            previewKey: binding.protocolKey,
            previewViewportHeight: h,
          });
        }
      });
    }, 300);
  }

  /**
   * Send pending for key to a source. Keeps pending for later ready/remounts.
   * @param {string} key
   * @param {Window} source
   * @returns {boolean}
   */
  function deliverPendingToSource(key, source) {
    let pending = pendingByKey.get(key);
    if (!pending) {
      pending = bootstrapPendingFromDom(key);
    }
    if (!pending) {
      pending = pendingFromHtmlCache(key);
      if (pending) {
        pendingByKey.set(key, pending);
      }
    }
    if (!pending) return false;
    sendUpdateToSource(source, pending.blockData, pending.isPageDark, key);
    return true;
  }

  /**
   * A cached preview can handshake before ACF stores its block JSON.
   * Deliver to whichever key the ready message was filed under.
   * @param {string} key
   */
  function flushReadyPreview(key) {
    const keys = [key];
    const protocolKey = protocolKeysByEditorKey.get(key);
    const editorKey = editorKeysByProtocolKey.get(key);
    if (protocolKey) keys.push(protocolKey);
    if (editorKey) keys.push(editorKey);
    for (let i = 0; i < keys.length; i++) {
      const source = readySourcesByKey.get(keys[i]);
      if (source) deliverPendingToSource(keys[i], source);
    }
  }

  /**
   * @param {string} key
   * @param {unknown} blockData
   * @param {boolean} isPageDark
   * @param {{ authoritative?: boolean, manual?: boolean, epoch?: number }} [opts]
   */
  function storeAndFlush(key, blockData, isPageDark, opts) {
    const authoritative = !!(opts && opts.authoritative);
    const manual = !!(opts && opts.manual);

    // Stale fetch-block: request's optimistic-epoch is older than the latest
    // local edit. Comparing per-request meta (not FIFO start times) so
    // out-of-order XHR completion can't apply an older body after a newer one.
    if (authoritative) {
      const meta =
        !manual && fetchBlockCompletedMeta.length
          ? fetchBlockCompletedMeta.shift()
          : null;
      if (meta && meta.sequence < (refreshSequenceByKey.get(key) || 0)) {
        return false;
      }
      const fetchEpoch = manual
        ? opts.epoch
        : meta && typeof meta.epoch === "number"
          ? meta.epoch
          : -1;
      const lastEpoch = lastOptimisticEpochByKey.get(key) || 0;

      // Fetch must have started at the latest optimistic epoch. Capture-phase
      // input/change bumps the epoch BEFORE ACF opens fetch-block, so the
      // matching response has fetchEpoch === lastEpoch.
      const isStale =
        lastEpoch > 0 &&
        (fetchEpoch < 0 || fetchEpoch < lastEpoch);
      const serverEpoch = serverRenderEpochByKey.get(key);
      const serverRenderDue =
        manual ||
        (serverEpoch != null &&
          (fetchEpoch < 0 || fetchEpoch >= serverEpoch));

      if (isStale && !serverRenderDue) {
        return false;
      }

      if (serverRenderDue) {
        serverRenderEpochByKey.delete(key);
      }

      if (
        isStale &&
        serverRenderDue &&
        blockData &&
        typeof blockData === "object" &&
        blockData.data &&
        typeof blockData.data === "object"
      ) {
        const prev = pendingByKey.get(key);
        const prevData =
          prev &&
          prev.blockData &&
          typeof prev.blockData === "object" &&
          prev.blockData.data &&
          typeof prev.blockData.data === "object"
            ? prev.blockData.data
            : null;
        if (prevData) {
          const mergedBlockData = Object.assign({}, blockData, {
            data: mergeStaleServerData(prevData, blockData.data),
          });
          pendingByKey.set(key, { blockData: mergedBlockData, isPageDark });
          const source = readySourcesByKey.get(key);
          if (source) {
            sendUpdateToSource(source, mergedBlockData, isPageDark, key);
            return true;
          }
          return false;
        }
      }
    }

    let nextBlockData = blockData;
    if (
      authoritative &&
      !manual &&
      blockData &&
      typeof blockData === "object" &&
      blockData.data &&
      typeof blockData.data === "object"
    ) {
      const prev = pendingByKey.get(key);
      const prevData =
        prev &&
        prev.blockData &&
        typeof prev.blockData === "object" &&
        prev.blockData.data &&
        typeof prev.blockData.data === "object"
          ? prev.blockData.data
          : null;
      if (prevData) {
        nextBlockData = Object.assign({}, blockData, {
          data: mergeAuthoritativeData(prevData, blockData.data),
        });
      }
    }

    pendingByKey.set(key, { blockData: nextBlockData, isPageDark });

    const source = readySourcesByKey.get(key);
    if (source) {
      sendUpdateToSource(source, nextBlockData, isPageDark, key);
      return true;
    }

    return false;
  }

  /**
   * Estimated WP admin chrome (toolbar / sidebar) on the top wp-admin window.
   * Do not subtract this from a Gutenberg canvas iframe — its innerHeight is
   * already the editing surface.
   */
  const EDITOR_CHROME_ESTIMATE_PX = 170;

  /**
   * Toolbar/sidebar chrome only exists on the top wp-admin window. The
   * Gutenberg canvas iframe's innerHeight is already the editing surface —
   * subtracting 170 there undersizes 100vh heroes by a large slice.
   *
   * @param {Window | null | undefined} owner
   * @returns {number}
   */
  function editorChromePx(owner) {
    if (!owner) return EDITOR_CHROME_ESTIMATE_PX;
    try {
      if (window.top && owner !== window.top) return 0;
    } catch {
      /* cross-origin top */
    }
    return EDITOR_CHROME_ESTIMATE_PX;
  }

  /**
   * Preview keys that have received a content-driven height report from the
   * iframe. Until then, {@link ensureInitialPreviewIframeHeight} keeps the
   * iframe at one editor screen so min-height heroes can bind on first measure.
   * @type {Set<string>}
   */
  const contentSizedPreviewKeys = new Set();
  /** @type {Map<string, number>} */
  const contentHeightsByKey = new Map();

  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const optimisticTimers = new Map();

  /**
   * Resolve preview key for an ACF block form wrapper.
   * @param {string} blockId
   * @returns {string | null}
   */
  function resolvePreviewKey(blockId) {
    if (!blockId) return null;
    if (readySourcesByKey.has(blockId)) return blockId;
    if (pendingByKey.has(blockId)) return blockId;
    const withPrefix = blockId.indexOf("block_") === 0 ? blockId : "block_" + blockId;
    if (readySourcesByKey.has(withPrefix) || pendingByKey.has(withPrefix)) {
      return withPrefix;
    }
    // Single live preview: use it (common while editing one block).
    if (readySourcesByKey.size === 1) {
      return readySourcesByKey.keys().next().value;
    }
    return null;
  }

  /**
   * Layout-only ACF types — present as `.acf-field` ancestors but not in
   * CloakWP block JSON. Skip them while walking the parent chain.
   * @type {Record<string, true>}
   */
  const LAYOUT_FIELD_TYPES = {
    tab: true,
    accordion: true,
    message: true,
  };

  /**
   * Nesting containers that appear in block JSON (and layout chrome we walk
   * through). Anything else means we've left the field tree.
   * @type {Record<string, true>}
   */
  const NESTING_FIELD_TYPES = {
    group: true,
    clone: true,
    repeater: true,
    flexible_content: true,
    tab: true,
    accordion: true,
    message: true,
  };

  /**
   * Walk DOM `.acf-field` ancestors from a field up to the block root, skipping
   * layout chrome. Uses the DOM (not only `field.parent()`) so group/clone
   * wrappers still appear even when ACF hasn't instantiated them as Field
   * objects yet — that gap previously flattened `cards[0].card_data.title`
   * into `cards[0].title` and broke optimistic updates inside groups.
   *
   * Returns a root→leaf chain of field-like objects (`get("type"|"name")`, `$el`).
   *
   * @param {object} field
   * @returns {object[]}
   */
  function getFieldAncestorChain(field) {
    const $ = window.jQuery;
    if (!field || !field.$el || !$) return [];

    /**
     * @param {JQuery} $el
     * @returns {object}
     */
    function asFieldLike($el) {
      const type = $el.attr("data-type") || $el.data("type") || "";
      const name = $el.attr("data-name") || $el.data("name") || "";
      let instance = null;
      if (typeof acf !== "undefined" && typeof acf.getField === "function") {
        try {
          instance = acf.getField($el);
        } catch (e) {
          instance = null;
        }
      }
      if (instance && typeof instance.get === "function") return instance;
      return {
        $el: $el,
        get: function (key) {
          if (key === "type") return type;
          if (key === "name") return name;
          return null;
        },
      };
    }

    /** @type {object[]} */
    const upward = [];
    let $el = field.$el;
    let guard = 0;
    while ($el && $el.length && guard++ < 40) {
      const type = $el.attr("data-type") || $el.data("type") || "";
      const name = $el.attr("data-name") || $el.data("name") || "";
      if (type && !LAYOUT_FIELD_TYPES[type] && name && String(name).charAt(0) !== "_") {
        upward.push(asFieldLike($el));
      }

      const $parent = $el.parent().closest(".acf-field");
      if (!$parent.length) break;
      const ptype = $parent.attr("data-type") || $parent.data("type") || "";
      if (!ptype || !NESTING_FIELD_TYPES[ptype]) break;
      $el = $parent;
    }

    upward.reverse();
    return upward;
  }

  /**
   * Index of the repeater row / flexible layout under `complexField` that
   * contains `field`. Uses the complex field's own rows (not merely the
   * closest `.acf-row`) so nested repeaters resolve correctly.
   *
   * @param {object} field
   * @param {object} complexField
   * @returns {number} row index or -1
   */
  function getRowIndexInComplex(field, complexField) {
    if (
      !field ||
      !field.$el ||
      !complexField ||
      !complexField.$el ||
      typeof acf === "undefined"
    ) {
      return -1;
    }
    const $ = window.jQuery;
    if (!$) return -1;

    const complexType =
      typeof complexField.get === "function" ? complexField.get("type") : null;
    const rowSelector =
      complexType === "flexible_content" ? ".layout" : ".acf-row";
    const complexEl = complexField.$el[0];
    if (!complexEl) return -1;

    const $rows = complexField.$el
      .find(rowSelector)
      .not(".acf-clone, .acf-deleted, .clones .layout")
      .filter(function () {
        // Only rows that belong directly to this complex field — not rows of
        // a nested repeater/flexible inside one of our rows.
        const $owner = $(this).closest(
          '.acf-field[data-type="repeater"], .acf-field[data-type="flexible_content"]',
        );
        return $owner[0] === complexEl;
      });

    const fieldEl = field.$el[0];
    for (let i = 0; i < $rows.length; i++) {
      if ($rows[i] === fieldEl || $.contains($rows[i], fieldEl)) {
        return i;
      }
    }
    return -1;
  }

  /**
   * Full path under `blockData.data` for any nested field.
   * Walks the ACF parent chain once — groups, clones, repeaters, and
   * flexible layouts all contribute segments (repeaters/flexible insert a
   * numeric row index after their name).
   *
   * Examples:
   *   title                          → ["title"]
   *   ken_burns.enable               → ["ken_burns","enable"]
   *   cards[0].is_page               → ["cards",0,"is_page"]
   *   cards[0].card_data.title       → ["cards",0,"card_data","title"]
   *   cards[0].card_data.link.enabled → ["cards",0,"card_data","link","enabled"]
   *   social_proof.stats[1].value    → ["social_proof","stats",1,"value"]
   *
   * @param {object} field
   * @returns {(string|number)[]}
   */
  function resolveFieldDataPath(field) {
    const chain = getFieldAncestorChain(field);
    if (!chain.length) return [];

    /** @type {(string|number)[]} */
    const path = [];
    for (let i = 0; i < chain.length; i++) {
      const f = chain[i];
      const type = typeof f.get === "function" ? f.get("type") : null;
      const name = typeof f.get === "function" ? f.get("name") : null;
      if (!name || name.charAt(0) === "_") continue;

      if (type === "repeater" || type === "flexible_content") {
        path.push(name);
        const child = chain[i + 1];
        if (!child) return [];
        const rowIndex = getRowIndexInComplex(child, f);
        if (rowIndex < 0) return [];
        path.push(rowIndex);
      } else {
        path.push(name);
      }
    }
    return path;
  }

  /**
   * Path to a repeater/flexible array itself (no row index) — used for row
   * splice on remove. Includes group/clone parents above the complex field.
   *
   * @param {object} complexField
   * @returns {(string|number)[]}
   */
  function resolveComplexFieldPath(complexField) {
    const chain = getFieldAncestorChain(complexField);
    if (!chain.length) return [];

    const complexEl =
      complexField && complexField.$el && complexField.$el[0]
        ? complexField.$el[0]
        : null;

    /** @type {(string|number)[]} */
    const path = [];
    for (let i = 0; i < chain.length; i++) {
      const f = chain[i];
      const type = typeof f.get === "function" ? f.get("type") : null;
      const name = typeof f.get === "function" ? f.get("name") : null;
      if (!name || name.charAt(0) === "_") continue;

      const fEl = f.$el && f.$el[0] ? f.$el[0] : null;
      const isTarget = f === complexField || (complexEl && fEl === complexEl);

      if (type === "repeater" || type === "flexible_content") {
        path.push(name);
        if (isTarget) break;
        const child = chain[i + 1];
        if (!child) return [];
        const rowIndex = getRowIndexInComplex(child, f);
        if (rowIndex < 0) return [];
        path.push(rowIndex);
      } else {
        path.push(name);
      }
    }
    return path;
  }

  /**
   * Fallback when ACF parent chain doesn't match JSON nesting: find an array
   * keyed by repeaterName anywhere under data.
   *
   * @param {Record<string, unknown>} data
   * @param {string} repeaterName
   * @returns {(string|number)[] | null}
   */
  function findArrayKeyPath(data, repeaterName) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (Array.isArray(data[repeaterName])) return [repeaterName];
    const keys = Object.keys(data);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = data[k];
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const sub = findArrayKeyPath(v, repeaterName);
      if (sub) return [k].concat(sub);
    }
    return null;
  }

  /**
   * @param {Record<string, unknown> | unknown[]} obj
   * @param {(string|number)[]} path
   * @returns {unknown}
   */
  function getAtPath(obj, path) {
    let cur = obj;
    for (let i = 0; i < path.length; i++) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[path[i]];
    }
    return cur;
  }

  /**
   * Immutable nested set. Supports object keys and numeric array indices
   * so a single path can address `cards[0].card_data.title`.
   *
   * @param {Record<string, unknown> | unknown[] | null | undefined} obj
   * @param {(string|number)[]} path
   * @param {unknown} value
   * @returns {Record<string, unknown> | unknown[]}
   */
  function setAtPath(obj, path, value) {
    if (!path.length) return /** @type {any} */ (value);

    const head = path[0];
    const rest = path.slice(1);
    const emptyChild = function () {
      return typeof rest[0] === "number" ? [] : {};
    };

    if (Array.isArray(obj)) {
      const index = typeof head === "number" ? head : parseInt(String(head), 10);
      if (isNaN(index) || index < 0) return obj.slice();
      const copy = obj.slice();
      const child = copy[index];
      copy[index] = rest.length
        ? setAtPath(
            child != null && typeof child === "object" ? child : emptyChild(),
            rest,
            value,
          )
        : value;
      return copy;
    }

    const base =
      obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
    const child = base[head];
    const next = rest.length
      ? setAtPath(
          child != null && typeof child === "object" ? child : emptyChild(),
          rest,
          value,
        )
      : value;
    const out = Object.assign({}, base);
    out[head] = next;
    return out;
  }

  /**
   * Resolve pending repeater/flexible rows array + path to that array.
   *
   * @param {object} complexField
   * @param {Record<string, unknown>} prevData
   * @returns {{ dataPath: (string|number)[], prevRows: unknown[] | undefined }}
   */
  function resolveRepeaterRowsInData(complexField, prevData) {
    let dataPath = resolveComplexFieldPath(complexField);
    let prevRows = getAtPath(prevData, dataPath);
    if (!Array.isArray(prevRows)) {
      const repeaterName =
        typeof complexField.get === "function"
          ? complexField.get("name")
          : null;
      if (repeaterName) {
        const found = findArrayKeyPath(prevData, repeaterName);
        if (found) {
          dataPath = found;
          prevRows = getAtPath(prevData, dataPath);
        }
      }
    }
    return {
      dataPath: dataPath,
      prevRows: Array.isArray(prevRows) ? prevRows : undefined,
    };
  }

  /**
   * Optimistic splice when an ACF repeater row is removed.
   * Hooked to `acf.remove`, which fires once on the row while it's still in
   * the DOM (before the collapse animation finishes).
   *
   * @param {JQuery|HTMLElement|null|undefined} el
   */
  function optimisticRemoveRepeaterRow(el) {
    const $ = window.jQuery;
    if (
      !$ ||
      typeof acf === "undefined" ||
      typeof acf.getField !== "function"
    ) {
      return;
    }
    const $el = el && el.jquery ? el : $(el);
    if (!$el || !$el.length) return;

    // Only repeater rows — not flexible layouts, not nested field wraps.
    if (!$el.hasClass("acf-row") || $el.hasClass("acf-clone")) return;

    const $fieldEl = $el.closest('.acf-field[data-type="repeater"]');
    if (!$fieldEl.length) return;

    const repeater = acf.getField($fieldEl);
    if (!repeater) return;

    // Include the row being removed (still in DOM at this point).
    const $rows = $el.parent().children(".acf-row").not(".acf-clone");
    const rowIndex = $rows.index($el);
    if (rowIndex < 0) return;

    const blockId = getBlockIdFromField(repeater);
    const key = resolvePreviewKey(blockId);
    const pending = key ? pendingByKey.get(key) : null;
    const prevData =
      pending &&
      pending.blockData &&
      pending.blockData.data &&
      typeof pending.blockData.data === "object"
        ? pending.blockData.data
        : null;
    if (!prevData) return;

    const resolved = resolveRepeaterRowsInData(repeater, prevData);
    if (!resolved.prevRows || rowIndex >= resolved.prevRows.length) return;

    const nextRows = resolved.prevRows.slice();
    nextRows.splice(rowIndex, 1);
    applyOptimisticPathUpdate(
      blockId,
      resolved.dataPath,
      nextRows,
      "acf.remove.row",
    );
  }

  /**
   * @param {object} field
   * @returns {string}
   */
  function getBlockIdFromField(field) {
    if (!field || !field.$el) return "";
    const $wrap = field.$el.closest(".acf-block-fields");
    if ($wrap && $wrap.length) {
      return $wrap.attr("data-block-id") || "";
    }
    const $block = field.$el.closest("[data-block]");
    return ($block && $block.length && $block.attr("data-block")) || "";
  }

  /**
   * Normalize true_false-ish scalars so 0/"0"/false and 1/"1"/true compare equal.
   * Prevents a second change_field from bumping the optimistic epoch after capture
   * already applied the same toggle — which would mark the in-flight fetch-block stale.
   *
   * @param {unknown} v
   * @returns {0 | 1 | undefined}
   */
  function normalizeToggleScalar(v) {
    if (v === true || v === 1 || v === "1") return 1;
    if (v === false || v === 0 || v === "0") return 0;
    return undefined;
  }

  /**
   * @param {unknown} a
   * @param {unknown} b
   * @returns {boolean}
   */
  function valuesEqual(a, b) {
    if (a === b) return true;
    if (a == null || b == null) return a === b;
    const toggleA = normalizeToggleScalar(a);
    const toggleB = normalizeToggleScalar(b);
    if (toggleA !== undefined && toggleB !== undefined) {
      return toggleA === toggleB;
    }
    if (typeof a !== "object" || typeof b !== "object") return false;
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch (e) {
      return false;
    }
  }

  /**
   * Media fields hidden by ACF conditional logic often come back empty (or as
   * bare attachment IDs) from fetch-block. Don't clobber richer pending values.
   * @param {unknown} v
   * @returns {boolean}
   */
  function isSparseMediaValue(v) {
    if (v == null || v === false || v === "") return true;
    if (Array.isArray(v)) {
      if (v.length === 0) return true;
      // Bare WP attachment IDs — not CloakWP-formatted image objects.
      if (typeof v[0] === "number") return true;
      if (typeof v[0] === "string" && /^\d+$/.test(v[0])) return true;
    }
    return false;
  }

  /**
   * @param {unknown} v
   * @returns {boolean}
   */
  function isRichMediaValue(v) {
    if (!Array.isArray(v) || !v.length) {
      return !!(v && typeof v === "object" && !Array.isArray(v) && (v.url || v.src));
    }
    const first = v[0];
    return !!(first && typeof first === "object" && (first.url || first.src));
  }

  const MEDIA_FIELD_NAMES = {
    images: true,
    image: true,
    gallery: true,
    files: true,
    video: true,
    thumbnail: true,
    poster: true,
  };

  /**
   * @param {Record<string, unknown>} pendingData
   * @param {Record<string, unknown>} incomingData
   * @returns {Record<string, unknown>}
   */
  function mergeAuthoritativeData(pendingData, incomingData) {
    const merged = Object.assign({}, incomingData);
    for (const key in MEDIA_FIELD_NAMES) {
      if (!Object.prototype.hasOwnProperty.call(pendingData, key)) continue;
      if (
        isSparseMediaValue(merged[key]) &&
        isRichMediaValue(pendingData[key])
      ) {
        merged[key] = pendingData[key];
      }
    }
    return merged;
  }

  /**
   * Fold a fetch-block payload into newer optimistic data.
   * Arrays and attachment objects come from the server (galleries, new rows).
   * Scalars and other objects keep the pending value when it differs, so a
   * keystroke made after the request started is not overwritten.
   *
   * @param {unknown} pending
   * @param {unknown} incoming
   * @returns {unknown}
   */
  function mergeStaleServerData(pending, incoming) {
    if (Array.isArray(pending) || Array.isArray(incoming)) {
      return incoming !== undefined ? incoming : pending;
    }

    const pendingIsObject = !!pending && typeof pending === "object";
    const incomingIsObject = !!incoming && typeof incoming === "object";
    if (!pendingIsObject || !incomingIsObject) {
      if (pending !== undefined && !valuesEqual(pending, incoming)) return pending;
      return incoming !== undefined ? incoming : pending;
    }

    const pendingMedia = /** @type {Record<string, unknown>} */ (pending);
    const incomingMedia = /** @type {Record<string, unknown>} */ (incoming);
    if (
      pendingMedia.url ||
      pendingMedia.src ||
      incomingMedia.url ||
      incomingMedia.src
    ) {
      return incoming;
    }

    const merged = Object.assign({}, incomingMedia);
    const keys = Object.keys(pendingMedia);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!Object.prototype.hasOwnProperty.call(incomingMedia, key)) {
        merged[key] = pendingMedia[key];
        continue;
      }
      merged[key] = mergeStaleServerData(pendingMedia[key], incomingMedia[key]);
    }
    return merged;
  }

  /**
   * Editor values that are IDs, embed URLs, or row chrome — the formatted
   * block JSON has to come from fetch-block.
   * @type {Record<string, true>}
   */
  const SERVER_VALUE_TYPES = {
    gallery: true,
    image: true,
    file: true,
    oembed: true,
    relationship: true,
    post_object: true,
    taxonomy: true,
    user: true,
    google_map: true,
  };

  /**
   * @param {string} blockId
   */
  function markServerRender(blockId) {
    const key = resolvePreviewKey(blockId);
    if (!key) return;
    const marked = serverRenderEpochByKey.get(key);
    if (marked == null || optimisticEpoch < marked) {
      serverRenderEpochByKey.set(key, optimisticEpoch);
    }
  }

  /**
   * ACF `append` fires for new repeater rows and flexible layouts.
   * @param {JQuery|HTMLElement|null|undefined} el
   */
  function markServerRenderFromAddedElement(el) {
    const $ = window.jQuery;
    if (!$ || typeof acf === "undefined" || typeof acf.getField !== "function") {
      return;
    }
    const $el = el && el.jquery ? el : $(el);
    if (!$el || !$el.length) return;
    const $fieldEl = $el.closest(
      '.acf-field[data-type="repeater"], .acf-field[data-type="flexible_content"], .acf-field[data-type="gallery"]',
    );
    if (!$fieldEl.length) return;
    const field = acf.getField($fieldEl);
    if (!field) return;
    markServerRender(getBlockIdFromField(field));
  }

  const REFRESH_BUTTON_SELECTOR = [
    ".acf-block-preview-refresh",
    ".acf-block-preview-refresh-button",
    ".acfe-block-preview-refresh",
    "[data-name='refresh-preview']",
    "[data-acf-block-preview-refresh]",
  ].join(", ");

  function ensureRefreshClickListener(doc) {
    if (!doc || doc.__cloakwpRefreshListener) return;
    try {
      doc.addEventListener("click", onRefreshButtonClick, true);
      doc.__cloakwpRefreshListener = true;
    } catch (e) {
      /* ignore */
    }
  }

  function registerPreviewInspector() {
    const wp = window.wp;
    if (!wp?.hooks || !wp.element || !wp.blockEditor || !wp.components) return;
    const { createElement: el, Fragment, useState } = wp.element;
    const { InspectorControls } = wp.blockEditor;
    const { PanelBody, Button } = wp.components;

    function PreviewRefreshControl({ clientId }) {
      const [isRefreshing, setIsRefreshing] = useState(false);
      return el(
        InspectorControls,
        null,
        el(
          PanelBody,
          { title: "Preview", initialOpen: true },
          el(
            "p",
            { style: { fontSize: "12px", marginTop: 0, marginBottom: "10px" } },
            "Frozen preview? Force a refresh:",
          ),
          el(
            Button,
            {
              variant: "secondary",
              icon: "update",
              isBusy: isRefreshing,
              disabled: isRefreshing,
              onClick: function (event) {
                const request = requestFullPreviewRender(
                  event.currentTarget,
                  clientId,
                );
                if (!request) return;
                setIsRefreshing(true);
                request.always(function () {
                  setIsRefreshing(false);
                });
              },
            },
            "Refresh preview",
          ),
        ),
      );
    }

    wp.hooks.addFilter(
      "editor.BlockEdit",
      "cloakwp/preview-refresh-inspector",
      function (BlockEdit) {
        return function BlockEditWithPreviewRefresh(props) {
          return el(
            Fragment,
            null,
            el(BlockEdit, props),
            props.isSelected && props.name?.indexOf("acf/") === 0
              ? el(PreviewRefreshControl, {
                  key: props.clientId,
                  clientId: props.clientId,
                })
              : null,
          );
        };
      },
    );
  }

  /**
   * Sidebar controls identify their block explicitly; canvas/plugin controls
   * can still resolve it from the surrounding preview markup.
   * @param {Element} fromEl
   * @param {string} [selectedClientId]
   * @returns {JQuery.jqXHR | undefined}
   */
  function requestFullPreviewRender(fromEl, selectedClientId) {
    const root = selectedClientId
      ? findPreviewRootByKey(selectedClientId) ||
        findPreviewRootByKey("block_" + selectedClientId)
      : fromEl.closest(".decoupled-block-preview-ctnr") ||
        (fromEl.closest(".acf-block-preview") &&
          fromEl
            .closest(".acf-block-preview")
            .querySelector(".decoupled-block-preview-ctnr"));
    const key = root && root.getAttribute("data-cloakwp-preview-key");
    const $ = window.jQuery;
    if (!key || !$ || typeof acf === "undefined" || !window.wp?.data) return;
    if (refreshRequestsByKey.has(key)) return;
    const host = root.closest("[data-block]");
    const clientId =
      (host && host.getAttribute("data-block")) || key.replace(/^block_/, "");
    const block = window.wp.data.select("core/block-editor").getBlock(clientId);
    if (!block) return;
    const attributes = Object.assign({}, block.attributes);
    attributes.name = block.name || attributes.name;
    const renderedAttributes = previewAttributesByKey.get(key) || {};
    const context =
      attributes._acf_context || renderedAttributes._acf_context || {};

    // Read the mounted form as well: Gutenberg attributes lag ACF's 300ms
    // change debounce. Sidebar forms live outside the block's canvas DOM.
    if (typeof acf.serialize === "function") {
      const docs = collectEditorDocuments();
      for (let i = 0; i < docs.length; i++) {
        const form = docs[i].querySelector(
          '.acf-block-fields[data-block-id="block_' + clientId + '"]',
        );
        if (!form) continue;
        const data = acf.serialize($(form), "acf-block_" + clientId);
        if (data && Object.keys(data).length) attributes.data = data;
        break;
      }
    }

    // ACF previews are React components, not DOM-attached ACF models. Send
    // fetch-block directly to bypass both its preload and response caches.
    const epoch = optimisticEpoch;
    const sequence = fetchBlockSequence + 1;
    fromEl.disabled = true;
    fromEl.title = "Refresh preview";
    fromEl.setAttribute("aria-busy", "true");
    const request = $.ajax({
      url: acf.get("ajaxurl"),
      type: "post",
      dataType: "json",
      cache: false,
      data: acf.prepareForAjax({
        action: "acf/ajax/fetch-block",
        block: JSON.stringify(attributes),
        clientId,
        context: JSON.stringify(context),
        query: { preview: true },
        cloakwp_preview_refresh: true,
      }),
    });
    refreshRequestsByKey.set(key, request);
    request.done(function (response) {
      const preview = response && response.data && response.data.preview;
      if (root.isConnected === false) return;
      if (!preview) {
        fromEl.title = "Preview refresh failed. Try again.";
        return;
      }
      const html = response.data.clientId
        ? preview.split(response.data.clientId).join(clientId)
        : preview;
      const blockData = parseBlockDataFromHtml(html);
      if (!blockData || parsePreviewKey(html) !== key) {
        fromEl.title = "Preview refresh failed. Try again.";
        return;
      }
      refreshSequenceByKey.set(key, sequence);
      storeAndFlush(key, blockData, parseIsPageDark(html), {
        authoritative: true,
        manual: true,
        epoch,
      });
      const pending = pendingByKey.get(key);
      const script = root.querySelector(".cloakwp-block-data");
      if (pending) {
        const json = JSON.stringify(pending.blockData);
        if (script) script.textContent = json; // Older PHP preview shells.
        // Match wp_json_encode: atob consumers expect ASCII JSON with Unicode escapes.
        const asciiJson = json.replace(/[\u0080-\uFFFF]/g, function (character) {
          return "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0");
        });
        root.setAttribute("data-cloakwp-block-data", btoa(asciiJson));
      }
      const iframe = root.querySelector("iframe.block-preview-iframe");
      if (iframe) {
        // Reload only the iframe so ACF's React-owned shell remains intact.
        // The new ready handshake receives the freshly rendered payload.
        clearHeightRequests(key);
        readyKeys.delete(key);
        readySourcesByKey.delete(key);
        readyIframesByKey.delete(key);
        const tokenKey = parseTokenPreviewKeyFromHtml(html);
        if (tokenKey) linkPreviewKeys(key, tokenKey);
        const src = html.match(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/i);
        iframe.src = src ? src[1].replace(/&amp;/g, "&") : iframe.src;
      }
    }).fail(function () {
      fromEl.title = "Preview refresh failed. Try again.";
    }).always(function () {
      refreshRequestsByKey.delete(key);
      fromEl.disabled = false;
      fromEl.removeAttribute("aria-busy");
    });
    return request;
  }

  /**
   * @param {Event} event
   */
  function onRefreshButtonClick(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const button = target.closest(REFRESH_BUTTON_SELECTOR);
    if (!button) {
      const icon = target.closest(".dashicons-update");
      const host =
        icon &&
        icon.closest(
          ".acf-block-preview, .block-editor-block-list__block, .acf-block-component",
        );
      if (!icon || !host) return;
      requestFullPreviewRender(icon);
      return;
    }
    requestFullPreviewRender(button);
  }

  /**
   * Push field edits to the live iframe immediately — don't wait for ACF's
   * ~2.5s admin-ajax fetch-block. Authoritative JSON still arrives later via
   * blocks/preview/render (skipped when stale vs last optimistic edit).
   *
   * @param {string} blockId
   * @param {(string|number)[]} path nested keys under blockData.data
   * @param {unknown} value
   * @param {string} [via]
   */
  function applyOptimisticPathUpdate(blockId, path, value, via) {
    const key = resolvePreviewKey(blockId);
    if (!key || !path || !path.length) {
      return;
    }

    const pending = pendingByKey.get(key);
    if (
      !pending ||
      !pending.blockData ||
      typeof pending.blockData !== "object" ||
      !pending.blockData.data ||
      typeof pending.blockData.data !== "object"
    ) {
      return;
    }

    const prevData = pending.blockData.data;
    const prevVal = getAtPath(prevData, path);
    if (valuesEqual(prevVal, value)) {
      return;
    }

    // Never clobber a real pending value with an empty group.val().
    if (value === "" && prevVal != null && prevVal !== "") {
      return;
    }

    // Repeater/flexible .val() is a row COUNT — never replace an array with it.
    if (Array.isArray(prevVal) && !Array.isArray(value)) {
      return;
    }

    // Group objects in pending JSON must not be replaced by scalars (e.g. group
    // fields expose the first sub-input via the default Field.val()).
    if (
      prevVal &&
      typeof prevVal === "object" &&
      !Array.isArray(prevVal) &&
      (value === null ||
        value === false ||
        typeof value !== "object" ||
        Array.isArray(value))
    ) {
      return;
    }

    const blockData = Object.assign({}, pending.blockData, {
      data: setAtPath(prevData, path, value),
    });
    optimisticEpoch += 1;
    lastOptimisticEpochByKey.set(key, optimisticEpoch);
    pendingByKey.set(key, {
      blockData: blockData,
      isPageDark: pending.isPageDark,
    });

    const existing = optimisticTimers.get(key);
    if (existing) clearTimeout(existing);

    optimisticTimers.set(
      key,
      setTimeout(function () {
        optimisticTimers.delete(key);
        const current = pendingByKey.get(key);
        const source = readySourcesByKey.get(key);
        if (!current || !source) return;
        sendUpdateToSource(source, current.blockData, current.isPageDark, key);
      }, 16),
    );
  }

  /**
   * @param {string} blockId
   * @param {string} fieldName
   * @param {unknown} value
   * @param {string} [via]
   */
  function applyOptimisticFieldUpdate(blockId, fieldName, value, via) {
    applyOptimisticPathUpdate(blockId, fieldName ? [fieldName] : [], value, via);
  }

  /**
   * Merge the correct field name/val into pending block data and postMessage.
   * Path is derived entirely from the ACF parent chain (see resolveFieldDataPath)
   * so group/repeater/flexible nesting of any depth is handled uniformly —
   * never call repeater/flexible .val() (those return row counts only).
   *
   * @param {object|null|undefined} field
   * @param {string} via
   */
  function optimisticFromField(field, via) {
    if (!field || typeof field.get !== "function") return;

    const leafName = field.get("name");
    if (!leafName || leafName.charAt(0) === "_") return;

    const leafType = field.get("type");

    // Attachment IDs, term IDs, and map/embed payloads are not the formatted
    // JSON the frontend renders. Let the next fetch-block supply them.
    if (SERVER_VALUE_TYPES[leafType]) {
      markServerRender(getBlockIdFromField(field));
      return;
    }

    // These types don't expose usable leaf values via .val() for our pending
    // JSON shape (counts, first-subfield scalars, layout chrome, etc.).
    if (
      leafType === "repeater" ||
      leafType === "flexible_content" ||
      leafType === "group" ||
      leafType === "clone" ||
      leafType === "tab" ||
      leafType === "accordion" ||
      leafType === "message"
    ) {
      return;
    }

    let leafVal;
    try {
      leafVal = field.val();
    } catch (e) {
      return;
    }

    const blockId = getBlockIdFromField(field);
    const dataPath = resolveFieldDataPath(field);
    if (!dataPath.length) return;

    applyOptimisticPathUpdate(blockId, dataPath, leafVal, via);
  }

  /**
   * @param {JQuery|HTMLElement|null|undefined} el
   * @param {string} via
   */
  function optimisticFromDomEvent(el, via) {
    if (!el || typeof acf === "undefined" || typeof acf.getField !== "function") {
      return;
    }
    const $ = window.jQuery;
    if (!$) return;
    const $el = el.jquery ? el : $(el);
    const $fieldEl = $el.closest(".acf-field");
    if (!$fieldEl.length) return;

    const field = acf.getField($fieldEl);
    if (!field) return;
    optimisticFromField(field, via);
  }

  /**
   * @param {MessageEvent} event
   * @returns {{ previewKey: string } | null}
   */
  function parseReadyMessage(event) {
    let parsed = event.data;
    try {
      if (typeof parsed === "string") {
        parsed = JSON.parse(parsed);
      }
    } catch {
      /* not JSON ready */
      return null;
    }
    if (parsed && parsed.type === "cloakwp-preview-ready") {
      return {
        previewKey:
          typeof parsed.previewKey === "string" ? parsed.previewKey : "",
      };
    }
    return null;
  }

  /**
   * Apply a content-height report from a preview iframe.
   * No +1 fudge — that feedback-loops with content measurement (+1px/edit).
   *
   * @param {MessageEvent} event
   * @returns {boolean}
   */
  function applyIframeHeightMessage(event) {
    let payload = event.data;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        return false;
      }
    }
    if (
      !payload ||
      payload.type !== "cloakwp-preview-height" ||
      typeof payload.previewKey !== "string" ||
      typeof payload.height !== "number"
    ) {
      return false;
    }

    const source = event.source;
    if (!source) return false;

    const binding = resolvePreviewBinding(source, payload.previewKey);
    if (!binding || !originsCompatible(event.origin, binding.origin)) return false;

    const next = Math.round(payload.height);
    if (!Number.isFinite(next) || next < 0) return false;

    let iframe = binding.iframe || findIframeByContentWindow(source);
    if (iframe) {
      readyIframesByKey.set(binding.key, iframe);
    }
    // Frontend already withholds empty-#root reports (previewHasBlockContent).
    // Skipping <48px trapped short blocks (acf/eyebrow ~20px) at the editor
    // viewport bootstrap height (~860px).
    if (next < 1) return true;

    const remember = function (key) {
      if (!key) return;
      contentHeightsByKey.set(key, next);
      contentSizedPreviewKeys.add(key);
    };
    remember(binding.key);
    remember(payload.previewKey);
    clearHeightRequests(binding.key);

    if (!iframe) return true;
    remember(iframe.getAttribute("data-cloakwp-preview-key"));
    applyPreviewIframeHeight(iframe, next);
    return true;
  }

  function onWindowMessage(event) {
    if (applyIframeHeightMessage(event)) return;

    const ready = parseReadyMessage(event);
    if (!ready) return;

    const source = event.source;
    if (!source || typeof source.postMessage !== "function") return;

    const protocolKey = ready.previewKey;
    const iframe = findIframeByContentWindow(source);
    const iframeEditorKey =
      iframe && iframe.getAttribute("data-cloakwp-preview-key");
    if (iframeEditorKey) {
      linkPreviewKeys(iframeEditorKey, protocolKey);
    }

    const editorKey =
      editorKeysByProtocolKey.get(protocolKey) ||
      iframeEditorKey ||
      protocolKey;
    if (editorKey && event.origin) {
      readyOriginsByKey.set(editorKey, event.origin);
      readySourcesByKey.set(editorKey, source);
    }
    let binding = resolvePreviewBinding(source, editorKey);
    if (!binding && editorKey && event.origin) {
      binding = {
        iframe: iframe || null,
        origin: event.origin,
        key: editorKey,
        protocolKey,
      };
    }
    if (!binding) return;
    // Trust the iframe's actual origin over data-cloakwp-preview-origin.
    if (event.origin) {
      binding = {
        iframe: binding.iframe,
        origin: event.origin,
        key: binding.key,
        protocolKey: binding.protocolKey,
      };
    }

    readyKeys.add(binding.key);
    readySourcesByKey.set(binding.key, source);
    readyOriginsByKey.set(binding.key, binding.origin);
    ensureInitialPreviewIframeHeight(binding.iframe);
    if (deliverPendingToSource(binding.key, source)) {
      scheduleHeightRequests(binding, source);
    }
  }

  function registerAcfHooks() {
    if (typeof acf === "undefined" || typeof acf.addFilter !== "function") {
      return false;
    }
    if (initialized) return true;
    initialized = true;

    ensureCanvasPreviewStyles();
    window.addEventListener("message", onWindowMessage);
    window.addEventListener("resize", broadcastEditorViewportHeight);

    // Optimistic preview: don't wait for ~2.5s fetch-block.
    // resolveFieldDataPath walks the ACF parent chain (groups/clones/repeaters/
    // flexible) into one JSON path — never repeater.val() (row count only).
    // Row remove: splice pending immediately. Row add: wait for fetch-block.
    //
    // ACF fires `change_field` (not `change`) when a field value changes — including
    // programmatic updates like Link (wpLink → jQuery .trigger). Native capture
    // below covers typing; this covers Link / other non-native updates.
    acf.addAction(
      "change_field",
      function (field) {
        try {
          optimisticFromField(field, "acf.change_field");
        } catch (e) {
          /* ignore */
        }
      },
      1,
    );

    // Fires once per removed element while it's still in the DOM (acf.remove).
    acf.addAction("remove", function ($el) {
      try {
        optimisticRemoveRepeaterRow($el);
      } catch (e) {
        /* ignore */
      }
    });

    // New repeater/flexible rows have no formatted JSON until fetch-block.
    acf.addAction("append", function ($el) {
      try {
        markServerRenderFromAddedElement($el);
      } catch (e) {
        /* ignore */
      }
    });

    // Capture phase: bump optimistic epoch BEFORE ACF starts fetch-block so
    // the XHR stamps fetchEpoch === lastEpoch (strict stale guard above).
    // Paired with change_field above — capture covers native typing; change_field
    // covers ACF/model updates (Link picker, etc.).
    function onCaptureInput(e) {
      const t = e && e.target;
      if (!t || !t.closest) return;
      if (!t.closest(".acf-field")) return;
      try {
        optimisticFromDomEvent(t, "dom.input.capture");
      } catch (err) {
        /* ignore */
      }
    }
    function onCaptureChange(e) {
      const t = e && e.target;
      if (!t || !t.closest) return;
      if (!t.closest(".acf-field")) return;
      try {
        optimisticFromDomEvent(t, "dom.change.capture");
      } catch (err) {
        /* ignore */
      }
    }
    const editorDocs = collectEditorDocuments();
    for (let i = 0; i < editorDocs.length; i++) {
      try {
        editorDocs[i].addEventListener("input", onCaptureInput, true);
        editorDocs[i].addEventListener("change", onCaptureChange, true);
        ensureRefreshClickListener(editorDocs[i]);
      } catch (err) {
        /* ignore */
      }
    }

    acf.addFilter("blocks/preview/render", function (html, isPreload) {
      if (!html) return html;

      const key = parsePreviewKey(html);
      if (!key) return html;

      const blockData = parseBlockDataFromHtml(html);
      const isPageDark = parseIsPageDark(html);
      // brand-new inserts can legitimately have null/empty JSON — still mount
      // the iframe shell; postMessage will deliver data on the first real edit.
      const hasBlockData = !!blockData && typeof blockData === "object";

      const hasIframe =
        typeof html === "string" && html.indexOf("block-preview-iframe") !== -1;

      // Seed the iframe-shell cache once. Never cache JSON-only stubs (older PHP
      // skipped the iframe on AJAX) — that would lock a block into no-preview.
      // Never overwrite an existing shell: ACF setHtml no-ops only when the
      // returned string is identical to state.html; remounting kills the handshake.
      if (hasIframe && !htmlCache.has(key)) {
        htmlCache.set(key, html);
      }

      // Preload only: seed pending so the iframe ready handshake can flush.
      // For live updates, storeAndFlush owns pending — setting it here before the
      // stale check caused pending to diverge from the preview (old hero_style
      // reappeared on the next optimistic H1 keystroke).
      if (isPreload) {
        if (hasBlockData) {
          pendingByKey.set(key, { blockData, isPageDark });
          const tokenKey = parseTokenPreviewKeyFromHtml(html);
          if (tokenKey) linkPreviewKeys(key, tokenKey);
          flushReadyPreview(key);
        }
        return htmlCache.has(key) ? htmlCache.get(key) : html;
      }

      if (hasBlockData) {
        // ACF rewrites a preloaded shell's DOM key to the client ID. The
        // mounted iframe still verifies messages against its original grant.
        const tokenKey = parseTokenPreviewKeyFromHtml(htmlCache.get(key) || html);
        if (tokenKey) linkPreviewKeys(key, tokenKey);
        storeAndFlush(key, blockData, isPageDark, { authoritative: true });
      }

      // Once we have an iframe shell (ready or still loading), always return it.
      // Waiting for readySourcesByKey caused a race: fetch-block often completes
      // before the Next.js iframe handsakes, and returning stub/new HTML tore
      // down the loading iframe — new blocks then stayed blank until reload.
      if (htmlCache.has(key)) {
        return htmlCache.get(key);
      }

      return html;
    });

    acf.addAction("render_block_preview", function ($el, attributes) {
      const root =
        ($el &&
          typeof $el.find === "function" &&
          $el.find(".decoupled-block-preview-ctnr")[0]) ||
        ($el &&
          $el[0] &&
          typeof $el[0].querySelector === "function" &&
          $el[0].querySelector(".decoupled-block-preview-ctnr")) ||
        null;

      if (root) {
        const key = root.getAttribute("data-cloakwp-preview-key");
        if (key && attributes) previewAttributesByKey.set(key, attributes);
        const fromDom = readPendingFromRoot(root);
        // Cached shell JSON can be older than optimistic or manual updates.
        // Only bootstrap from it when no live payload is already available.
        if (key && fromDom && !pendingByKey.has(key)) {
          pendingByKey.set(key, fromDom);
        }

        const pending = key ? pendingByKey.get(key) : null;

        if (key && pending) {
          storeAndFlush(key, pending.blockData, pending.isPageDark);
        }
      }

      ensureCanvasPreviewStyles();

      const visible = findAllPreviewIframes();
      if (visible.length === 0) return;

      visible.forEach(function (frame) {
        ensureInitialPreviewIframeHeight(frame);
      });

      const visibleKeys = new Set(
        visible.map(function (frame) {
          return frame.getAttribute("data-cloakwp-preview-key");
        }),
      );

      htmlCache.forEach(function (_html, key) {
        if (visibleKeys.has(key)) return;
        // Gutenberg's canvas is often not queryable from the parent admin
        // document. Do not tear down a live handshake just because the
        // iframe wasn't found this tick — that stops sidebar field updates.
        if (readySourcesByKey.has(key) || readyIframesByKey.has(key)) return;
        // A long page mounts previews one block at a time. The first one to
        // fire this hook would otherwise delete every not-yet-mounted
        // neighbour's block data, and those iframes stay blank.
        if (!readyKeys.has(key)) return;
        htmlCache.delete(key);
        previewAttributesByKey.delete(key);
        refreshSequenceByKey.delete(key);
        readyKeys.delete(key);
        pendingByKey.delete(key);
        readySourcesByKey.delete(key);
        readyOriginsByKey.delete(key);
        readyIframesByKey.delete(key);
        const protocolKey = protocolKeysByEditorKey.get(key);
        if (protocolKey) editorKeysByProtocolKey.delete(protocolKey);
        protocolKeysByEditorKey.delete(key);
        contentSizedPreviewKeys.delete(key);
        clearHeightRequests(key);
      });
    });

    return true;
  }

  registerPreviewInspector();

  if (!registerAcfHooks()) {
    const started = Date.now();
    const timer = setInterval(function () {
      if (registerAcfHooks() || Date.now() - started > 15000) {
        clearInterval(timer);
      }
    }, 50);
  }
})();
