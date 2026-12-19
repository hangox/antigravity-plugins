/**
 * HTML 令牌注入与多文件相对资源桥接模块
 * - 严格保留外链、data/blob URI 与 # 锚点（含 SVG url(#...)），仅对相对路径资源追加 ?token=
 * - 完整跳过 <script> 代码体与 HTML 注释，避免误改模板字符串或脚本逻辑
 * - 注入运行时桥接脚本，使动态赋值的图片、脚本、样式与 fetch/XHR 同样携带鉴权凭据
 */

/** 不应追加 token 的 URI 协议或前缀模式 */
const SKIP_URL_PATTERN = /^(?:#|\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/;

/**
 * 为相对或同源路径 URL 追加 token 查询参数；
 * 对空串、# 锚点（含 SVG url(#id)）、http(s)://、//、data:、blob:、mailto:、tel:、javascript:、about: 严格原样返回。
 */
export function appendTokenToRelativeUrl(rawUrl: string, token: string): string {
  if (!token || typeof rawUrl !== 'string') {
    return rawUrl;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || SKIP_URL_PATTERN.test(trimmed)) {
    return rawUrl;
  }

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';

  if (!beforeHash) {
    return rawUrl;
  }

  const queryIdx = beforeHash.indexOf('?');
  const queryPart = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : '';
  if (/(?:^|&)token=/.test(queryPart)) {
    return rawUrl;
  }

  const separator = queryIdx >= 0 ? (queryPart.length > 0 && !beforeHash.endsWith('?') && !beforeHash.endsWith('&') ? '&' : '') : '?';
  const encodedToken = encodeURIComponent(token);
  return `${beforeHash}${separator}token=${encodedToken}${hashPart}`;
}

/** 重写 CSS 文本中的 url(...) 相对路径 */
function rewriteCssUrls(cssText: string, token: string): string {
  return cssText.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi,
    (full, dbl: string | undefined, sgl: string | undefined, bare: string | undefined) => {
      const quote = dbl !== undefined ? '"' : sgl !== undefined ? "'" : '';
      const raw = dbl ?? sgl ?? bare ?? '';
      const rewritten = appendTokenToRelativeUrl(raw, token);
      if (rewritten === raw) {
        return full;
      }
      return `url(${quote}${rewritten}${quote})`;
    }
  );
}

/** 仅对 HTML 标签开始部分的 src / href / poster 属性重写相对 URL */
function rewriteHtmlTagAttributes(tagSource: string, token: string): string {
  return tagSource.replace(
    /(\s(?:src|href|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
    (full, prefix: string, dbl: string | undefined, sgl: string | undefined) => {
      const quote = dbl !== undefined ? '"' : "'";
      const raw = dbl ?? sgl ?? '';
      const rewritten = appendTokenToRelativeUrl(raw, token);
      if (rewritten === raw) {
        return full;
      }
      return `${prefix}${quote}${rewritten}${quote}`;
    }
  );
}

/** 构造注入到预览页面 <head> 的轻量运行时鉴权桥接脚本 */
function buildBridgeScript(token: string): string {
  const safeTokenJson = JSON.stringify(token);
  return `<script data-lhp-bridge="1">
(function(){
  var T = ${safeTokenJson};
  if (!T) return;
  function shouldSign(raw) {
    if (typeof raw !== 'string') return false;
    var s = raw.trim();
    if (!s || s.charAt(0) === '#') return false;
    if (/^(?:data:|blob:|mailto:|tel:|javascript:|about:)/i.test(s)) return false;
    try {
      var u = new URL(s, window.location.href);
      return u.origin === window.location.origin;
    } catch (e) {
      return false;
    }
  }
  function signUrl(raw) {
    if (!shouldSign(raw)) return raw;
    try {
      var s = raw.trim();
      var u = new URL(s, window.location.href);
      if (!u.searchParams.has('token')) {
        u.searchParams.set('token', T);
      }
      return u.pathname + u.search + u.hash;
    } catch (e) {
      return raw;
    }
  }
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) {
          var rawUrl = String(input);
          if (shouldSign(rawUrl)) {
            var nextInit = Object.assign({}, init || {});
            var h = new Headers(nextInit.headers || {});
            h.set('X-Sidecar-Token', T);
            nextInit.headers = h;
            return origFetch(signUrl(rawUrl), nextInit);
          }
        } else if (input && typeof input === 'object' && typeof input.url === 'string') {
          if (shouldSign(input.url)) {
            var reqHeaders = new Headers(input.headers || {});
            reqHeaders.set('X-Sidecar-Token', T);
            var signedReq = new Request(signUrl(input.url), {
              method: input.method,
              headers: reqHeaders,
              body: input.body,
              mode: input.mode,
              credentials: input.credentials,
              cache: input.cache,
              redirect: input.redirect,
              referrer: input.referrer,
              integrity: input.integrity
            });
            return origFetch(signedReq, init);
          }
        }
      } catch (e) {}
      return origFetch(input, init);
    };
  }
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string' && shouldSign(url)) {
        args[1] = signUrl(url);
        this.__lhpSameOrigin = true;
      } else {
        this.__lhpSameOrigin = false;
      }
      return origOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.send = function() {
      if (this.__lhpSameOrigin) {
        try { this.setRequestHeader('X-Sidecar-Token', T); } catch (e) {}
      }
      return origSend.apply(this, arguments);
    };
  }
  if (typeof Element !== 'undefined' && Element.prototype && Element.prototype.setAttribute) {
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      if (typeof name === 'string') {
        var lower = name.toLowerCase();
        if ((lower === 'src' || lower === 'href' || lower === 'poster') && typeof value === 'string') {
          return origSetAttr.call(this, name, signUrl(value));
        }
      }
      return origSetAttr.apply(this, arguments);
    };
  }
  function wrapUrlProp(Proto, prop) {
    if (!Proto) return;
    try {
      var desc = Object.getOwnPropertyDescriptor(Proto, prop);
      if (!desc || !desc.set || !desc.configurable) return;
      Object.defineProperty(Proto, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function(val) {
          return desc.set.call(this, typeof val === 'string' ? signUrl(val) : val);
        }
      });
    } catch (e) {}
  }
  wrapUrlProp(typeof HTMLImageElement !== 'undefined' && HTMLImageElement.prototype, 'src');
  wrapUrlProp(typeof HTMLScriptElement !== 'undefined' && HTMLScriptElement.prototype, 'src');
  wrapUrlProp(typeof HTMLLinkElement !== 'undefined' && HTMLLinkElement.prototype, 'href');
  wrapUrlProp(typeof HTMLSourceElement !== 'undefined' && HTMLSourceElement.prototype, 'src');
  wrapUrlProp(typeof HTMLIFrameElement !== 'undefined' && HTMLIFrameElement.prototype, 'src');
})();
</script>`;
}

/** 构造注入到预览页面 <head> 的轻量运行时窄屏抽屉布局保护脚本 */
function buildLayoutGuardScript(): string {
  return `<script data-lhp-layout-guard="1">
(function(){
  if (window.__lhpLayoutGuardInstalled) return;
  window.__lhpLayoutGuardInstalled = true;

  function getTranslateX(transformStr) {
    if (!transformStr || transformStr === 'none') return 0;
    var m2 = transformStr.match(/^matrix\\(([^)]+)\\)$/);
    if (m2) {
      var parts = m2[1].split(',');
      var tx = parseFloat(parts[4]);
      return isFinite(tx) ? tx : 0;
    }
    var m3 = transformStr.match(/^matrix3d\\(([^)]+)\\)$/);
    if (m3) {
      var parts3 = m3[1].split(',');
      var tx3 = parseFloat(parts3[12]);
      return isFinite(tx3) ? tx3 : 0;
    }
    return 0;
  }

  function findOverflowChild(el, elRect) {
    var best = null;
    var bestWidth = 0;
    var nodes = el.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var child = nodes[i];
      var cs = window.getComputedStyle(child);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (parseFloat(cs.opacity) <= 0.05) continue;
      var rect = child.getBoundingClientRect();
      if (rect.right > 8 && rect.width > elRect.width + 8 && rect.width > bestWidth) {
        best = { el: child, rect: rect };
        bestWidth = rect.width;
      }
    }
    return best;
  }

  function clearDrawerFix(el) {
    el.style.removeProperty('width');
    el.style.removeProperty('max-width');
    delete el.dataset.lhpDrawerFixed;
    delete el.dataset.lhpDrawerOrigWidth;
    var inners = el.querySelectorAll('[data-lhp-drawer-inner="1"]');
    for (var i = 0; i < inners.length; i++) {
      inners[i].style.removeProperty('width');
      delete inners[i].dataset.lhpDrawerInner;
    }
  }

  function syncFixedDrawers() {
    var fixedEls = document.querySelectorAll('[data-lhp-drawer-fixed="1"]');
    for (var i = 0; i < fixedEls.length; i++) {
      var el = fixedEls[i];
      var cs = window.getComputedStyle(el);
      if (cs.position !== 'fixed') {
        clearDrawerFix(el);
        continue;
      }
      var origW = parseFloat(el.dataset.lhpDrawerOrigWidth || '0');
      if (origW > 0) {
        var targetW = Math.min(origW, Math.max(220, Math.floor(window.innerWidth * 0.85)));
        el.style.width = targetW + 'px';
        el.style.maxWidth = '85vw';
      }
    }
  }

  function scanAndFixDrawers() {
    syncFixedDrawers();
    var candidates = document.querySelectorAll(
      'aside, nav, [class*="toc"], [class*="drawer"], [class*="sidebar"], [id*="toc"], [id*="drawer"], [id*="sidebar"]'
    );
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (el.dataset.lhpDrawerFixed === '1') continue;
      var cs = window.getComputedStyle(el);
      if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (getTranslateX(cs.transform) >= -4) continue;
      var elRect = el.getBoundingClientRect();
      if (elRect.left >= -1) continue;

      var overflow = findOverflowChild(el, elRect);
      if (!overflow) continue;

      var origW = Math.ceil(overflow.rect.width);
      var targetW = Math.min(origW, Math.max(220, Math.floor(window.innerWidth * 0.85)));
      el.dataset.lhpDrawerOrigWidth = String(origW);
      el.dataset.lhpDrawerFixed = '1';
      el.style.width = targetW + 'px';
      el.style.maxWidth = '85vw';

      var cur = overflow.el.parentElement;
      while (cur && cur !== el) {
        var curRect = cur.getBoundingClientRect();
        if (curRect.width < targetW - 4) {
          cur.dataset.lhpDrawerInner = '1';
          cur.style.width = '100%';
        }
        cur = cur.parentElement;
      }
    }
  }

  var rafId = 0;
  var settleTimer = 0;
  function scheduleScan() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(function() {
      rafId = 0;
      scanAndFixDrawers();
    });
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(function() {
      settleTimer = 0;
      scanAndFixDrawers();
    }, 260);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleScan);
  } else {
    scheduleScan();
  }
  window.addEventListener('load', scheduleScan);
  window.addEventListener('resize', scheduleScan);
  setTimeout(scanAndFixDrawers, 100);
  setTimeout(scanAndFixDrawers, 400);
})();
</script>`;
}

/** 构造注入到预览页面 <head> 的轻量运行时单向标注桥接脚本 */
function buildAnnotationBridgeScript(): string {
  return `<script data-lhp-annotate="1">
(function(){
  if (window.__lhpAnnotateInstalled) return;
  window.__lhpAnnotateInstalled = true;

  var OVERLAY_ATTR = 'data-lhp-annotate-layer';
  var pickMode = false;
  var pendingItems = [];
  var hoverEl = null;
  var hoverImageEl = null;
  var hoverImageRaf = 0;
  var copyFeedbackTarget = null;
  var copyFeedbackText = '';
  var copyFeedbackTimer = 0;
  var latestCopyRequestId = '';
  var copyRequestMap = {};
  var copyRequestSeq = 0;
  var imageTargetSeq = 0;
  var imageTargetMap = {};
  var imageTargetOrder = [];
  var lightboxTargets = [];
  var lightboxTargetMap = {};
  var lightboxTargetSeq = 0;
  var hoverRaf = 0;
  var layoutRaf = 0;
  var selectionTimer = 0;
  var pulseTimer = 0;
  var pulseTarget = null;
  var FIND_MAX_MATCHES = 5000;
  var FIND_STYLE_ATTR = 'data-lhp-find-style';
  var findQuery = '';
  var findMatchCase = false;
  var findUseRegex = false;
  var findMatches = [];
  var findCurrentIndex = -1;

  function supportsCssHighlights() {
    return (
      typeof CSS !== 'undefined' &&
      Boolean(CSS) &&
      Boolean(CSS.highlights) &&
      typeof Highlight === 'function'
    );
  }

  function ensureFindHighlightStyle() {
    if (!supportsCssHighlights()) return;
    if (document.querySelector('style[' + FIND_STYLE_ATTR + '="1"]')) return;
    var parent = document.head || document.documentElement;
    if (!parent) return;
    var styleEl = document.createElement('style');
    styleEl.setAttribute(FIND_STYLE_ATTR, '1');
    styleEl.textContent =
      '::highlight(lhp-find-match){background-color:rgba(250,204,21,0.45);color:inherit;}' +
      '::highlight(lhp-find-current){background-color:rgba(249,115,22,0.82);color:#111827;}';
    parent.appendChild(styleEl);
  }

  function applyFindHighlights() {
    if (supportsCssHighlights()) {
      ensureFindHighlightStyle();
      try {
        if (findMatches.length === 0) {
          CSS.highlights.delete('lhp-find-match');
          CSS.highlights.delete('lhp-find-current');
        } else {
          var matchRanges = [];
          var currentRanges = [];
          for (var hi = 0; hi < findMatches.length; hi++) {
            if (hi === findCurrentIndex) {
              currentRanges.push(findMatches[hi].range);
            } else {
              matchRanges.push(findMatches[hi].range);
            }
          }
          if (matchRanges.length > 0) {
            var matchHl = new Highlight();
            for (var mri = 0; mri < matchRanges.length; mri++) {
              matchHl.add(matchRanges[mri]);
            }
            CSS.highlights.set('lhp-find-match', matchHl);
          } else {
            CSS.highlights.delete('lhp-find-match');
          }
          if (currentRanges.length > 0) {
            var curHl = new Highlight();
            for (var cri = 0; cri < currentRanges.length; cri++) {
              curHl.add(currentRanges[cri]);
            }
            CSS.highlights.set('lhp-find-current', curHl);
          } else {
            CSS.highlights.delete('lhp-find-current');
          }
        }
      } catch (e) {}
    }
    scheduleRenderOverlay();
  }

  var FIND_SKIP_TAGS = {
    SCRIPT: 1,
    STYLE: 1,
    NOSCRIPT: 1,
    TEMPLATE: 1,
    HEAD: 1,
    TITLE: 1,
    IFRAME: 1,
    OBJECT: 1,
    EMBED: 1,
    AUDIO: 1,
    VIDEO: 1,
    CANVAS: 1,
    TEXTAREA: 1,
    SELECT: 1,
    OPTION: 1,
    META: 1,
    LINK: 1,
    DEFS: 1,
    CLIPPATH: 1,
    MASK: 1,
    SYMBOL: 1,
    MARKER: 1,
    METADATA: 1,
    DESC: 1
  };

  var FIND_BLOCK_TAGS = {
    ADDRESS: 1, ARTICLE: 1, ASIDE: 1, BLOCKQUOTE: 1, DD: 1, DETAILS: 1,
    DIALOG: 1, DIV: 1, DL: 1, DT: 1, FIELDSET: 1, FIGCAPTION: 1, FIGURE: 1,
    FOOTER: 1, FORM: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, HEADER: 1,
    HGROUP: 1, HR: 1, LI: 1, MAIN: 1, NAV: 1, OL: 1, P: 1, PRE: 1, SECTION: 1,
    SUMMARY: 1, TABLE: 1, TBODY: 1, TD: 1, TFOOT: 1, TH: 1, THEAD: 1, TR: 1,
    UL: 1, TEXT: 1
  };

  function isHiddenInClosedDetails(el) {
    var cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      var parent = cur.parentElement;
      if (parent && parent.tagName && parent.tagName.toUpperCase() === 'DETAILS' && !parent.hasAttribute('open')) {
        if (!cur.tagName || cur.tagName.toUpperCase() !== 'SUMMARY') {
          return true;
        }
      }
      cur = parent;
    }
    return false;
  }

  function findNearestBlockAncestor(el) {
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
      var tag = cur.tagName ? cur.tagName.toUpperCase() : '';
      if (FIND_BLOCK_TAGS[tag]) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return document.body || document.documentElement;
  }

  function collectSearchSegments() {
    var root = document.body || document.documentElement;
    if (!root || typeof document.createTreeWalker !== 'function') return [];
    var segments = [];
    var curSegment = null;
    var lastBlock = null;
    var styleCache = typeof WeakMap === 'function' ? new WeakMap() : null;

    function getCachedStyle(el) {
      if (!el || el.nodeType !== 1) return null;
      if (styleCache && styleCache.has(el)) return styleCache.get(el);
      var cs = null;
      try {
        cs = window.getComputedStyle(el);
      } catch (e) {}
      if (styleCache && cs) styleCache.set(el, cs);
      return cs;
    }

    var walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode: function(node) {
          if (node.nodeType === 1) {
            if (isOwnOverlayNode(node)) return NodeFilter.FILTER_REJECT;
            var tag = node.tagName ? node.tagName.toUpperCase() : '';
            if (tag === 'BR') return NodeFilter.FILTER_ACCEPT;
            if (FIND_SKIP_TAGS[tag]) return NodeFilter.FILTER_REJECT;
            if (node.hasAttribute && node.hasAttribute('hidden')) return NodeFilter.FILTER_REJECT;
            if (isHiddenInClosedDetails(node)) return NodeFilter.FILTER_REJECT;
            var cs = getCachedStyle(node);
            if (cs && cs.display === 'none') return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_SKIP;
          }
          if (node.nodeType === 3) {
            var val = node.nodeValue || '';
            if (!val) return NodeFilter.FILTER_REJECT;
            var parentEl = node.parentElement;
            if (!parentEl || isOwnOverlayNode(parentEl)) return NodeFilter.FILTER_REJECT;
            var pcs = getCachedStyle(parentEl);
            if (pcs && pcs.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_SKIP;
        }
      }
    );

    var current = walker.nextNode();
    while (current) {
      if (current.nodeType === 1) {
        // 遇到 <br> 断开当前文本段
        curSegment = null;
        lastBlock = null;
      } else if (current.nodeType === 3) {
        var text = current.nodeValue || '';
        var block = findNearestBlockAncestor(current.parentElement);
        if (!curSegment || block !== lastBlock) {
          curSegment = { text: '', nodes: [] };
          segments.push(curSegment);
          lastBlock = block;
        }
        var startOffset = curSegment.text.length;
        curSegment.text += text;
        curSegment.nodes.push({
          node: current,
          start: startOffset,
          end: startOffset + text.length
        });
      }
      current = walker.nextNode();
    }
    return segments;
  }

  function buildSearchRegex(query, matchCase, useRegex) {
    if (!query) return { regex: null, invalid: false };
    var flags = matchCase ? 'g' : 'gi';
    if (useRegex) {
      try {
        return { regex: new RegExp(query, flags), invalid: false };
      } catch (e) {
        return { regex: null, invalid: true };
      }
    }
    var escaped = query.replace(/[.*+?^\\$\\{\\}()|[\\]\\\\]/g, '\\\\$&');
    return { regex: new RegExp(escaped, flags), invalid: false };
  }

  function resolveRangeFromSegment(segNodes, startIdx, endIdx) {
    var startNode = null;
    var startOffset = 0;
    var endNode = null;
    var endOffset = 0;
    for (var i = 0; i < segNodes.length; i++) {
      var entry = segNodes[i];
      if (!startNode && startIdx >= entry.start && startIdx < entry.end) {
        startNode = entry.node;
        startOffset = startIdx - entry.start;
      }
      if (endIdx > entry.start && endIdx <= entry.end) {
        endNode = entry.node;
        endOffset = endIdx - entry.start;
        break;
      }
    }
    if (!startNode || !endNode) return null;
    try {
      var range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      return range;
    } catch (e) {
      return null;
    }
  }

  function hasVisibleRect(range) {
    if (!range || !range.getClientRects) return false;
    var rects = range.getClientRects();
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.width > 0 || r.height > 0) return true;
    }
    return false;
  }

  function scrollToFindMatch(index) {
    if (index < 0 || index >= findMatches.length) return;
    var entry = findMatches[index];
    if (!entry || !entry.range) return;
    var range = entry.range;
    var anchorEl = range.startContainer && range.startContainer.nodeType === 1
      ? range.startContainer
      : (range.startContainer ? range.startContainer.parentElement : null);

    // 1. 先检查并滚动可滚动祖先容器
    var cur = anchorEl;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      var cs = null;
      try {
        cs = window.getComputedStyle(cur);
      } catch (e) {}
      if (cs) {
        var oy = cs.overflowY;
        var ox = cs.overflowX;
        var canScrollY = (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && cur.scrollHeight > cur.clientHeight + 2;
        var canScrollX = (ox === 'auto' || ox === 'scroll' || ox === 'overlay') && cur.scrollWidth > cur.clientWidth + 2;
        if (canScrollY || canScrollX) {
          var mr = range.getBoundingClientRect();
          var cr = cur.getBoundingClientRect();
          if (canScrollY) {
            if (mr.top < cr.top + 24 || mr.bottom > cr.bottom - 24) {
              cur.scrollTop += (mr.top - cr.top) - (cr.height - mr.height) / 2;
            }
          }
          if (canScrollX) {
            if (mr.left < cr.left + 16 || mr.right > cr.right - 16) {
              cur.scrollLeft += (mr.left - cr.left) - (cr.width - mr.width) / 2;
            }
          }
        }
      }
      cur = cur.parentElement;
    }

    // 2. 再检查并滚动窗口视口
    var rect = range.getBoundingClientRect();
    var targetY = window.scrollY || 0;
    var targetX = window.scrollX || 0;
    var needWindowScroll = false;
    if (rect.top < 56 || rect.bottom > window.innerHeight - 40) {
      targetY = Math.max(0, (window.scrollY || 0) + rect.top - Math.max(80, (window.innerHeight - rect.height) / 2));
      needWindowScroll = true;
    }
    if (rect.left < 16 || rect.right > window.innerWidth - 16) {
      targetX = Math.max(0, (window.scrollX || 0) + rect.left - Math.max(40, (window.innerWidth - rect.width) / 2));
      needWindowScroll = true;
    }
    if (needWindowScroll) {
      try {
        window.scrollTo({ left: targetX, top: targetY, behavior: 'auto' });
      } catch (e) {
        try {
          window.scrollTo(targetX, targetY);
        } catch (e2) {}
      }
    }
    scheduleRenderOverlay();
  }

  function postFindResult(invalidRegex) {
    postToParent('lhp:find-result', {
      query: findQuery,
      total: findMatches.length,
      current: findMatches.length > 0 && findCurrentIndex >= 0 ? findCurrentIndex + 1 : 0,
      invalidRegex: Boolean(invalidRegex)
    });
  }

  function executeFind(query, matchCase, useRegex, preferIndex, shouldScroll) {
    findQuery = typeof query === 'string' ? query : '';
    findMatchCase = Boolean(matchCase);
    findUseRegex = Boolean(useRegex);
    findMatches = [];
    findCurrentIndex = -1;

    if (!findQuery) {
      applyFindHighlights();
      postFindResult(false);
      return;
    }

    var built = buildSearchRegex(findQuery, findMatchCase, findUseRegex);
    if (built.invalid || !built.regex) {
      applyFindHighlights();
      postFindResult(built.invalid);
      return;
    }

    var regex = built.regex;
    var segments = collectSearchSegments();
    for (var si = 0; si < segments.length && findMatches.length < FIND_MAX_MATCHES; si++) {
      var seg = segments[si];
      if (!seg.text) continue;
      regex.lastIndex = 0;
      var m;
      while ((m = regex.exec(seg.text)) !== null) {
        if (m[0].length === 0) {
          regex.lastIndex += 1;
          if (regex.lastIndex > seg.text.length) break;
          continue;
        }
        var range = resolveRangeFromSegment(seg.nodes, m.index, m.index + m[0].length);
        if (range && hasVisibleRect(range)) {
          findMatches.push({ range: range });
          if (findMatches.length >= FIND_MAX_MATCHES) break;
        }
      }
    }

    if (findMatches.length > 0) {
      var idx = typeof preferIndex === 'number' && isFinite(preferIndex) ? Math.floor(preferIndex) : 0;
      findCurrentIndex = Math.max(0, Math.min(findMatches.length - 1, idx));
    } else {
      findCurrentIndex = -1;
    }

    applyFindHighlights();
    if (shouldScroll && findCurrentIndex >= 0) {
      scrollToFindMatch(findCurrentIndex);
    }
    postFindResult(false);
  }

  function stepFind(delta) {
    if (findMatches.length === 0) return;
    var step = delta < 0 ? -1 : 1;
    findCurrentIndex = (findCurrentIndex + step + findMatches.length) % findMatches.length;
    applyFindHighlights();
    scrollToFindMatch(findCurrentIndex);
    postFindResult(false);
  }

  function clearFindState() {
    findQuery = '';
    findMatches = [];
    findCurrentIndex = -1;
    applyFindHighlights();
  }

  function isOwnOverlayNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(node.closest && node.closest('[' + OVERLAY_ATTR + '="1"]'));
  }

  function ensureLayer() {
    var existing = document.querySelector('[' + OVERLAY_ATTR + '="1"]');
    if (existing) return existing;
    var root = document.documentElement || document.body;
    if (!root) return null;
    var layer = document.createElement('div');
    layer.setAttribute(OVERLAY_ATTR, '1');
    layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483640;overflow:hidden;';
    root.appendChild(layer);
    return layer;
  }

  function escapeCssIdent(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return String(str).replace(/([ !"#$%&'()*+,.\\/:;<=>?@[\\\\\\]^\\x60{|}~])/g, '\\\\$1');
  }

  function isUniqueSelector(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (e) {
      return false;
    }
  }

  function buildCssSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (isOwnOverlayNode(el)) return '';
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4) {
      if (cur === document.documentElement || cur === document.body) {
        parts.unshift(cur.tagName.toLowerCase());
        break;
      }
      if (cur.id) {
        var idSel = '#' + escapeCssIdent(cur.id);
        if (isUniqueSelector(idSel)) {
          parts.unshift(idSel);
          break;
        }
      }
      var tag = cur.tagName.toLowerCase();
      var seg = tag;
      var clsList = [];
      if (cur.classList && cur.classList.length > 0) {
        for (var i = 0; i < cur.classList.length && clsList.length < 2; i++) {
          var cls = cur.classList[i];
          if (cls && cls.indexOf('lhp-') !== 0) {
            clsList.push('.' + escapeCssIdent(cls));
          }
        }
      }
      if (clsList.length > 0) {
        seg += clsList.join('');
      }
      var parent = cur.parentElement;
      if (parent) {
        var sameTagCount = 0;
        var nthIndex = 0;
        var children = parent.children;
        for (var j = 0; j < children.length; j++) {
          if (children[j].tagName === cur.tagName) {
            sameTagCount++;
            if (children[j] === cur) {
              nthIndex = sameTagCount;
            }
          }
        }
        if (sameTagCount > 1 && nthIndex > 0) {
          seg += ':nth-of-type(' + nthIndex + ')';
        }
      }
      parts.unshift(seg);
      var candidate = parts.join(' > ');
      if (isUniqueSelector(candidate)) {
        return candidate;
      }
      cur = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function normalizeText(raw, maxLen) {
    var s = String(raw || '').replace(/\\s+/g, ' ').trim();
    if (maxLen && s.length > maxLen) {
      return s.slice(0, maxLen - 1) + '…';
    }
    return s;
  }

  function findNearestHeading(el) {
    if (!el || el.nodeType !== 1) return '';
    var headings = document.querySelectorAll('h1, h2, h3, h4');
    if (!headings || headings.length === 0) return '';
    var best = '';
    for (var i = 0; i < headings.length; i++) {
      var h = headings[i];
      if (isOwnOverlayNode(h)) continue;
      if (h === el || (h.contains && h.contains(el))) {
        var txt = normalizeText(h.innerText || h.textContent, 60);
        if (txt) best = txt;
        continue;
      }
      var pos = h.compareDocumentPosition(el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
        var txt2 = normalizeText(h.innerText || h.textContent, 60);
        if (txt2) best = txt2;
      } else {
        break;
      }
    }
    return best;
  }

  function postToParent(type, payload) {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage({ type: type, payload: payload || {} }, '*');
  }

  function toPlainRect(rect) {
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    };
  }

  function renderOverlay() {
    var layer = ensureLayer();
    if (!layer) return;
    layer.innerHTML = '';

    // 1. 渲染待发送批注覆盖框与编号徽章
    for (var i = 0; i < pendingItems.length; i++) {
      var item = pendingItems[i];
      if (!item || !item.selector) continue;
      var target = null;
      try {
        target = document.querySelector(item.selector);
      } catch (e) {
        target = null;
      }
      if (!target || isOwnOverlayNode(target)) continue;
      var rect = target.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;

      var box = document.createElement('div');
      box.style.cssText =
        'position:fixed;pointer-events:none;border-radius:4px;' +
        'border:1.5px solid rgba(217,119,6,0.88);' +
        'background:rgba(245,158,11,0.10);' +
        'box-sizing:border-box;';
      box.style.left = rect.left + 'px';
      box.style.top = rect.top + 'px';
      box.style.width = Math.max(8, rect.width) + 'px';
      box.style.height = Math.max(8, rect.height) + 'px';

      var badge = document.createElement('button');
      badge.type = 'button';
      badge.textContent = '#' + String(item.index || i + 1);
      badge.title = normalizeText(item.comment || item.quote || '查看批注', 80);
      badge.style.cssText =
        'position:absolute;top:-10px;right:-6px;pointer-events:auto;cursor:pointer;' +
        'border:1px solid #b45309;background:#f59e0b;color:#ffffff;' +
        'font:700 10px/14px -apple-system,BlinkMacSystemFont,sans-serif;' +
        'padding:0 5px;border-radius:999px;box-shadow:0 1px 4px rgba(0,0,0,0.22);';
      (function(capturedId) {
        badge.addEventListener('click', function(ev) {
          ev.preventDefault();
          ev.stopPropagation();
          postToParent('lhp:focus-annotation', { id: capturedId });
        });
      })(item.id);

      box.appendChild(badge);
      layer.appendChild(box);
    }

    // 2. 渲染定位脉冲高亮框
    if (pulseTarget && document.contains(pulseTarget)) {
      var pr = pulseTarget.getBoundingClientRect();
      if (pr.width > 0 || pr.height > 0) {
        var pulseBox = document.createElement('div');
        pulseBox.style.cssText =
          'position:fixed;pointer-events:none;border-radius:6px;' +
          'border:2px solid #0284c7;background:rgba(2,132,199,0.16);' +
          'box-shadow:0 0 0 4px rgba(2,132,199,0.22);box-sizing:border-box;';
        pulseBox.style.left = (pr.left - 2) + 'px';
        pulseBox.style.top = (pr.top - 2) + 'px';
        pulseBox.style.width = (Math.max(12, pr.width) + 4) + 'px';
        pulseBox.style.height = (Math.max(12, pr.height) + 4) + 'px';
        layer.appendChild(pulseBox);
      }
    }

    // 3. 渲染元素点选 hover 轮廓
    if (pickMode && hoverEl && document.contains(hoverEl) && !isOwnOverlayNode(hoverEl)) {
      var hr = hoverEl.getBoundingClientRect();
      if (hr.width > 0 || hr.height > 0) {
        var hoverBox = document.createElement('div');
        hoverBox.style.cssText =
          'position:fixed;pointer-events:none;border-radius:4px;' +
          'border:2px dashed #0284c7;background:rgba(2,132,199,0.08);box-sizing:border-box;';
        hoverBox.style.left = hr.left + 'px';
        hoverBox.style.top = hr.top + 'px';
        hoverBox.style.width = Math.max(8, hr.width) + 'px';
        hoverBox.style.height = Math.max(8, hr.height) + 'px';

        var tag = hoverEl.tagName.toLowerCase();
        var clsPart = '';
        if (hoverEl.classList && hoverEl.classList.length > 0) {
          clsPart = '.' + hoverEl.classList[0];
        }
        var label = document.createElement('div');
        label.textContent = tag + clsPart + ' · ' + Math.round(hr.width) + '×' + Math.round(hr.height);
        label.style.cssText =
          'position:absolute;left:-1px;top:-20px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
          'background:#0284c7;color:#ffffff;padding:1px 6px;border-radius:4px;' +
          'font:600 10px/15px ui-monospace,SFMono-Regular,Menlo,monospace;box-shadow:0 2px 6px rgba(0,0,0,0.2);';
        if (hr.top < 24) {
          label.style.top = '2px';
          label.style.left = '2px';
        }
        hoverBox.appendChild(label);
        layer.appendChild(hoverBox);
      }
    }

    // 4. 渲染大图悬停「放大 + 复制图片」双操作胶囊条
    if (!pickMode && hoverImageEl && document.contains(hoverImageEl) && !isOwnOverlayNode(hoverImageEl)) {
      var imgRect = hoverImageEl.getBoundingClientRect();
      var inViewport =
        imgRect.bottom > 0 &&
        imgRect.right > 0 &&
        imgRect.top < window.innerHeight &&
        imgRect.left < window.innerWidth;
      if (inViewport && imgRect.width >= 80 && imgRect.height >= 60) {
        var toolbar = document.createElement('div');
        toolbar.setAttribute('data-lhp-image-toolbar', '1');
        var rightOffset = Math.max(8, window.innerWidth - imgRect.right + 8);
        if (window.innerWidth - rightOffset < 138) {
          rightOffset = Math.max(8, window.innerWidth - 150);
        }
        var topOffset = Math.max(8, Math.min(window.innerHeight - 32, imgRect.top + 8));
        toolbar.style.cssText =
          'position:fixed;pointer-events:auto;z-index:2147483641;display:inline-flex;align-items:center;' +
          'height:24px;border-radius:999px;border:1px solid rgba(255,255,255,0.22);' +
          'background:rgba(15,23,42,0.80);color:#ffffff;backdrop-filter:blur(6px);' +
          'box-shadow:0 3px 10px rgba(0,0,0,0.26);overflow:hidden;';
        toolbar.style.top = topOffset + 'px';
        toolbar.style.right = rightOffset + 'px';

        var btnBaseCss =
          'appearance:none;border:none;background:transparent;color:#ffffff;cursor:pointer;' +
          'height:24px;padding:0 9px;white-space:nowrap;' +
          'font:600 11px/24px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;';

        var zoomBtn = document.createElement('button');
        zoomBtn.type = 'button';
        zoomBtn.setAttribute('data-lhp-zoom-btn', '1');
        zoomBtn.textContent = '放大';
        zoomBtn.title = '点击放大查看图片';
        zoomBtn.style.cssText = btnBaseCss;

        var divider = document.createElement('span');
        divider.style.cssText = 'width:1px;height:12px;background:rgba(255,255,255,0.24);flex-shrink:0;';

        var copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.setAttribute('data-lhp-copy-btn', '1');
        var showingFeedback = copyFeedbackTarget === hoverImageEl && copyFeedbackText;
        copyBtn.textContent = showingFeedback ? copyFeedbackText : '复制图片';
        copyBtn.title = '复制图片到剪贴板 (悬停按 ⌘C / Ctrl+C)';
        copyBtn.style.cssText = btnBaseCss;

        (function(capturedImg) {
          toolbar.addEventListener('mousedown', function(ev) {
            ev.stopPropagation();
          });
          zoomBtn.addEventListener('click', function(ev) {
            ev.preventDefault();
            ev.stopPropagation();
            triggerImageLightbox(capturedImg);
          });
          copyBtn.addEventListener('click', function(ev) {
            ev.preventDefault();
            ev.stopPropagation();
            triggerImageCopy(capturedImg, '');
          });
        })(hoverImageEl);

        toolbar.appendChild(zoomBtn);
        toolbar.appendChild(divider);
        toolbar.appendChild(copyBtn);
        layer.appendChild(toolbar);
      }
    }

    // 5. 渲染页内搜索匹配高亮（CSS Highlight API 不可用时回退绘制全部视口矩形；聚焦框始终绘制）
    if (findMatches.length > 0) {
      var useOverlayAll = !supportsCssHighlights();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      if (useOverlayAll) {
        for (var fi = 0; fi < findMatches.length; fi++) {
          if (fi === findCurrentIndex) continue;
          var mEntry = findMatches[fi];
          if (!mEntry || !mEntry.range || !mEntry.range.getClientRects) continue;
          var mRects = mEntry.range.getClientRects();
          for (var mri = 0; mri < mRects.length; mri++) {
            var mr = mRects[mri];
            if (mr.width <= 0 || mr.height <= 0) continue;
            if (mr.bottom < 0 || mr.top > vh || mr.right < 0 || mr.left > vw) continue;
            var matchBox = document.createElement('div');
            matchBox.style.cssText =
              'position:fixed;pointer-events:none;border-radius:2px;' +
              'background:rgba(250,204,21,0.42);box-sizing:border-box;';
            matchBox.style.left = mr.left + 'px';
            matchBox.style.top = mr.top + 'px';
            matchBox.style.width = Math.max(2, mr.width) + 'px';
            matchBox.style.height = Math.max(2, mr.height) + 'px';
            layer.appendChild(matchBox);
          }
        }
      }
      if (findCurrentIndex >= 0 && findCurrentIndex < findMatches.length) {
        var curEntry = findMatches[findCurrentIndex];
        if (curEntry && curEntry.range && curEntry.range.getClientRects) {
          var cRects = curEntry.range.getClientRects();
          for (var cri = 0; cri < cRects.length; cri++) {
            var cr = cRects[cri];
            if (cr.width <= 0 || cr.height <= 0) continue;
            if (cr.bottom < 0 || cr.top > vh || cr.right < 0 || cr.left > vw) continue;
            var curBox = document.createElement('div');
            curBox.style.cssText =
              'position:fixed;pointer-events:none;border-radius:3px;box-sizing:border-box;' +
              'border:1.5px solid rgba(234,88,12,0.92);' +
              'box-shadow:0 0 0 2px rgba(249,115,22,0.25);' +
              (useOverlayAll ? 'background:rgba(249,115,22,0.45);' : 'background:rgba(249,115,22,0.24);');
            curBox.style.left = (cr.left - 1) + 'px';
            curBox.style.top = (cr.top - 1) + 'px';
            curBox.style.width = (Math.max(2, cr.width) + 2) + 'px';
            curBox.style.height = (Math.max(2, cr.height) + 2) + 'px';
            layer.appendChild(curBox);
          }
        }
      }
    }
  }

  function registerImageTarget(el) {
    for (var k in imageTargetMap) {
      if (Object.prototype.hasOwnProperty.call(imageTargetMap, k) && imageTargetMap[k] === el) {
        return k;
      }
    }
    imageTargetSeq += 1;
    var id = 'img-' + imageTargetSeq;
    imageTargetMap[id] = el;
    imageTargetOrder.push(id);
    while (imageTargetOrder.length > 8) {
      var oldest = imageTargetOrder.shift();
      if (oldest) delete imageTargetMap[oldest];
    }
    return id;
  }

  function findImageTarget(node) {
    if (!node) return null;
    var cur = node.nodeType === 1 ? node : node.parentElement;
    while (cur && cur !== document.documentElement && cur !== document.body) {
      if (isOwnOverlayNode(cur)) return null;
      var tag = cur.tagName ? cur.tagName.toUpperCase() : '';
      if (tag === 'IMG') {
        if (cur.complete && cur.naturalWidth > 0 && cur.naturalHeight > 0) {
          return cur;
        }
        return null;
      }
      if (tag === 'CANVAS') {
        if (cur.width > 0 && cur.height > 0) {
          return cur;
        }
        return null;
      }
      if (tag === 'SVG') {
        var topSvg = cur;
        var parentSvg = cur.parentElement ? cur.parentElement.closest('svg') : null;
        while (parentSvg && !isOwnOverlayNode(parentSvg)) {
          topSvg = parentSvg;
          parentSvg = parentSvg.parentElement ? parentSvg.parentElement.closest('svg') : null;
        }
        var sr = topSvg.getBoundingClientRect();
        if (sr.width > 0 && sr.height > 0) {
          return topSvg;
        }
        return null;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function isSameOriginSiteRasterUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return '';
    try {
      var u = new URL(rawUrl, window.location.href);
      if (u.origin === window.location.origin && u.pathname.indexOf('/site/') === 0) {
        if (!/\\.svg$/i.test(u.pathname)) {
          return u.pathname;
        }
      }
    } catch (e) {}
    return '';
  }

  function rasterizeImgElement(imgEl, scale) {
    var rect = imgEl.getBoundingClientRect();
    var baseW = imgEl.naturalWidth || Math.max(1, Math.round(rect.width));
    var baseH = imgEl.naturalHeight || Math.max(1, Math.round(rect.height));
    var factor = scale && scale > 1 ? scale : 1;
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(baseW * factor));
    canvas.height = Math.max(1, Math.round(baseH * factor));
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('无法创建离屏画布上下文');
    }
    ctx.drawImage(imgEl, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }

  function rasterizeInlineSvg(svgEl, callback) {
    try {
      var rect = svgEl.getBoundingClientRect();
      var vb = svgEl.viewBox && svgEl.viewBox.baseVal ? svgEl.viewBox.baseVal : null;
      var w = 0;
      var h = 0;
      if (vb && vb.width > 0 && vb.height > 0) {
        w = Math.max(Math.round(rect.width) || 0, Math.round(vb.width));
        h = Math.max(1, Math.round(w * (vb.height / vb.width)));
      } else {
        w = Math.round(rect.width) || 300;
        h = Math.round(rect.height) || 150;
      }
      if (w <= 0) w = 300;
      if (h <= 0) h = 150;

      var clone = svgEl.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
      clone.setAttribute('width', String(w));
      clone.setAttribute('height', String(h));
      if (!clone.getAttribute('viewBox')) {
        clone.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      }

      var rootCs = null;
      try {
        rootCs = window.getComputedStyle(svgEl);
      } catch (e) {}

      // 1. 收集并解析所有 CSS 自定义属性（--var）以保留页面当前主题色值
      var varNames = {};
      var varRe = /--[a-zA-Z0-9_-]+/g;
      function collectVarsFromText(txt) {
        if (!txt || typeof txt !== 'string') return;
        var m = txt.match(varRe);
        if (!m) return;
        for (var vi = 0; vi < m.length; vi++) {
          varNames[m[vi]] = true;
        }
      }

      var scanAttrs = ['style', 'fill', 'stroke', 'stop-color', 'color', 'flood-color', 'lighting-color', 'background'];
      var allForVars = [svgEl];
      var svgDesc = svgEl.querySelectorAll('*');
      for (var di = 0; di < svgDesc.length; di++) {
        allForVars.push(svgDesc[di]);
      }
      for (var si = 0; si < allForVars.length; si++) {
        var nodeForVar = allForVars[si];
        if (!nodeForVar || !nodeForVar.getAttribute) continue;
        for (var ai = 0; ai < scanAttrs.length; ai++) {
          collectVarsFromText(nodeForVar.getAttribute(scanAttrs[ai]));
        }
        if (nodeForVar.tagName && nodeForVar.tagName.toLowerCase() === 'style') {
          collectVarsFromText(nodeForVar.textContent || '');
        }
      }

      var resolvedVars = {};
      if (rootCs) {
        for (var round = 0; round < 4; round++) {
          var added = false;
          for (var vKey in varNames) {
            if (!Object.prototype.hasOwnProperty.call(varNames, vKey)) continue;
            if (Object.prototype.hasOwnProperty.call(resolvedVars, vKey)) continue;
            var vVal = '';
            try {
              vVal = rootCs.getPropertyValue(vKey).trim();
            } catch (e) {}
            if (vVal) {
              resolvedVars[vKey] = vVal;
              collectVarsFromText(vVal);
              added = true;
            }
          }
          if (!added) break;
        }
      }

      var varDecls = [];
      for (var rKey in resolvedVars) {
        if (Object.prototype.hasOwnProperty.call(resolvedVars, rKey) && resolvedVars[rKey]) {
          varDecls.push(rKey + ':' + resolvedVars[rKey] + ';');
        }
      }
      if (varDecls.length > 0) {
        var varStyle = document.createElementNS('http://www.w3.org/2000/svg', 'style');
        varStyle.setAttribute('data-lhp-svg-vars', '1');
        varStyle.textContent = ':root, svg {' + varDecls.join('') + '}';
        if (clone.firstChild) {
          clone.insertBefore(varStyle, clone.firstChild);
        } else {
          clone.appendChild(varStyle);
        }
      }

      // 2. 成对内联外部 CSS 样式与碎片 url(#id) 引用
      function normalizeSvgCssValue(prop, val) {
        if (!val || typeof val !== 'string') return '';
        if (val.indexOf('url(') !== -1 && val.indexOf('#') !== -1) {
          return val.replace(/url\\(\\s*["']?[^)"']*#([^)"']+)["']?\\s*\\)/g, 'url(#$1)');
        }
        return val;
      }

      function resolveVarRefsInAttr(rawVal) {
        if (!rawVal || rawVal.indexOf('var(') === -1) return rawVal;
        return rawVal.replace(/var\\(\\s*(--[a-zA-Z0-9_-]+)\\s*(?:,\\s*([^)]+))?\\)/g, function(full, vName, fallback) {
          if (Object.prototype.hasOwnProperty.call(resolvedVars, vName) && resolvedVars[vName]) {
            return resolvedVars[vName];
          }
          return fallback ? fallback.trim() : full;
        });
      }

      var skipContainerTags = {
        defs: 1, style: 1, script: 1, title: 1, desc: 1, metadata: 1,
        lineargradient: 1, radialgradient: 1, pattern: 1, clippath: 1,
        mask: 1, filter: 1, symbol: 1, marker: 1
      };
      var shapeProps = [
        'fill', 'fill-opacity', 'fill-rule',
        'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin',
        'opacity', 'visibility', 'display', 'color',
        'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'letter-spacing',
        'marker-start', 'marker-mid', 'marker-end', 'filter', 'clip-path', 'mask'
      ];
      var stopProps = ['stop-color', 'stop-opacity'];

      function copyComputedStyles(origNode, cloneNode) {
        if (!origNode || !cloneNode || origNode.nodeType !== 1 || cloneNode.nodeType !== 1) return;
        var tagLower = origNode.tagName ? origNode.tagName.toLowerCase() : '';
        // 先替换属性里直接引用的 var(--...) 作为双保险（含 <marker>/<stop> 内部节点）
        for (var ca = 0; ca < scanAttrs.length; ca++) {
          var attrName = scanAttrs[ca];
          var rawAttr = cloneNode.getAttribute(attrName);
          if (rawAttr && rawAttr.indexOf('var(') !== -1) {
            cloneNode.setAttribute(attrName, resolveVarRefsInAttr(rawAttr));
          }
        }
        if (skipContainerTags[tagLower]) return;
        var props = tagLower === 'stop' ? stopProps : shapeProps;
        var cs = null;
        try {
          cs = window.getComputedStyle(origNode);
        } catch (e) {}
        if (!cs) return;
        for (var pi = 0; pi < props.length; pi++) {
          var prop = props[pi];
          var pVal = '';
          try {
            pVal = cs.getPropertyValue(prop);
          } catch (e) {}
          if (!pVal) continue;
          var normVal = normalizeSvgCssValue(prop, pVal);
          if (!normVal) continue;
          if ((prop === 'marker-start' || prop === 'marker-mid' || prop === 'marker-end' || prop === 'filter' || prop === 'clip-path' || prop === 'mask') && normVal === 'none') {
            continue;
          }
          try {
            cloneNode.style.setProperty(prop, normVal);
          } catch (e) {}
        }
      }

      var origChildren = svgEl.querySelectorAll('*');
      // 注意 varStyle 刚插到 clone，需在遍历 clone 子节点时排除它
      var cloneChildrenRaw = clone.querySelectorAll('*');
      var cloneChildren = [];
      for (var ci = 0; ci < cloneChildrenRaw.length; ci++) {
        if (cloneChildrenRaw[ci].getAttribute('data-lhp-svg-vars') === '1') continue;
        cloneChildren.push(cloneChildrenRaw[ci]);
      }

      copyComputedStyles(svgEl, clone);
      if (origChildren.length === cloneChildren.length) {
        for (var ni = 0; ni < origChildren.length; ni++) {
          copyComputedStyles(origChildren[ni], cloneChildren[ni]);
        }
      }

      var xml = new XMLSerializer().serializeToString(clone);
      var blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
      var blobUrl = URL.createObjectURL(blob);
      var tmpImg = new Image();
      tmpImg.onload = function() {
        try {
          var scale = Math.max(window.devicePixelRatio || 1, 2);
          var maxDim = Math.max(w, h);
          if (maxDim * scale > 4096) {
            scale = 4096 / maxDim;
          }
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          var ctx = canvas.getContext('2d');
          if (!ctx) {
            URL.revokeObjectURL(blobUrl);
            callback('无法创建离屏画布上下文', '');
            return;
          }
          ctx.drawImage(tmpImg, 0, 0, canvas.width, canvas.height);
          var pngDataUrl = canvas.toDataURL('image/png');
          URL.revokeObjectURL(blobUrl);
          callback('', pngDataUrl);
        } catch (err) {
          URL.revokeObjectURL(blobUrl);
          callback(err && err.message ? err.message : 'SVG 栅格化失败', '');
        }
      };
      tmpImg.onerror = function() {
        URL.revokeObjectURL(blobUrl);
        callback('SVG 图像解析失败，无法复制', '');
      };
      tmpImg.src = blobUrl;
    } catch (err) {
      callback(err && err.message ? err.message : 'SVG 序列化失败', '');
    }
  }

  function emitCopyFeedback(targetEl, ok) {
    if (!targetEl || !document.contains(targetEl)) return;
    copyFeedbackTarget = targetEl;
    copyFeedbackText = ok ? '已复制 ✓' : '复制失败';
    if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = setTimeout(function() {
      copyFeedbackTarget = null;
      copyFeedbackText = '';
      scheduleRenderOverlay();
    }, 1500);
    scheduleRenderOverlay();
  }

  function triggerImageCopy(el, customRequestId) {
    copyRequestSeq += 1;
    var requestId = customRequestId || ('cp-' + Date.now() + '-' + copyRequestSeq);
    latestCopyRequestId = requestId;
    if (!el || !document.contains(el)) {
      postToParent('lhp:copy-image', { requestId: requestId, error: '目标图片已不存在，请重新选择' });
      return;
    }
    copyRequestMap[requestId] = el;

    var tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'IMG') {
      var src = el.currentSrc || el.getAttribute('src') || '';
      if (!el.complete || el.naturalWidth <= 0) {
        postToParent('lhp:copy-image', { requestId: requestId, error: '图片尚未加载完成，无法复制' });
        return;
      }
      var sitePath = src ? isSameOriginSiteRasterUrl(src) : '';
      if (sitePath) {
        postToParent('lhp:copy-image', { requestId: requestId, sitePath: sitePath });
        return;
      }
      if (/^data:image\\/(png|jpeg|jpg|webp|gif|bmp|tiff|x-icon|vnd\\.microsoft\\.icon);base64,/i.test(src)) {
        postToParent('lhp:copy-image', { requestId: requestId, dataBase64: src });
        return;
      }
      var isSvgSrc = /^data:image\\/svg\\+xml/i.test(src) || /\\.svg(?:$|[?#])/i.test(src);
      var scale = isSvgSrc ? Math.max(window.devicePixelRatio || 1, 2) : 1;
      try {
        var pngUrl = rasterizeImgElement(el, scale);
        postToParent('lhp:copy-image', { requestId: requestId, dataBase64: pngUrl });
      } catch (err) {
        if (/^https?:\\/\\//i.test(src)) {
          var corsImg = new Image();
          corsImg.crossOrigin = 'anonymous';
          corsImg.onload = function() {
            try {
              var corsPng = rasterizeImgElement(corsImg, scale);
              postToParent('lhp:copy-image', { requestId: requestId, dataBase64: corsPng });
            } catch (err2) {
              postToParent('lhp:copy-image', {
                requestId: requestId,
                error: '该外链图片受跨域限制，请点击「浏览器打开」后复制'
              });
            }
          };
          corsImg.onerror = function() {
            postToParent('lhp:copy-image', {
              requestId: requestId,
              error: '该外链图片受跨域限制，请点击「浏览器打开」后复制'
            });
          };
          corsImg.src = src;
        } else {
          postToParent('lhp:copy-image', {
            requestId: requestId,
            error: '该图片无法导出为位图，请点击「浏览器打开」后复制'
          });
        }
      }
      return;
    }

    if (tag === 'CANVAS') {
      try {
        var canvasDataUrl = el.toDataURL('image/png');
        postToParent('lhp:copy-image', { requestId: requestId, dataBase64: canvasDataUrl });
      } catch (err) {
        postToParent('lhp:copy-image', {
          requestId: requestId,
          error: '该画布包含受跨域限制的资源，请点击「浏览器打开」后复制'
        });
      }
      return;
    }

    if (tag === 'SVG') {
      rasterizeInlineSvg(el, function(errMsg, pngDataUrl) {
        if (errMsg || !pngDataUrl) {
          postToParent('lhp:copy-image', { requestId: requestId, error: errMsg || 'SVG 导出失败' });
          return;
        }
        postToParent('lhp:copy-image', { requestId: requestId, dataBase64: pngDataUrl });
      });
      return;
    }

    postToParent('lhp:copy-image', { requestId: requestId, error: '当前元素不是可复制的图片' });
  }

  function isZoomableImageElement(el) {
    if (!el || el.nodeType !== 1 || isOwnOverlayNode(el)) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    var tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'SVG') {
      return rect.width >= 80 && rect.height >= 60;
    }
    if (tag === 'IMG') {
      if (!el.complete || el.naturalWidth <= 0 || el.naturalHeight <= 0) return false;
      if (rect.width >= 64 && rect.height >= 48) return true;
      return el.naturalWidth >= 120 && el.naturalHeight >= 80 && rect.width >= 40 && rect.height >= 40;
    }
    if (tag === 'CANVAS') {
      return el.width > 0 && el.height > 0 && rect.width >= 64 && rect.height >= 48;
    }
    return false;
  }

  function isInsideInteractiveAncestor(imgEl) {
    if (!imgEl || imgEl.nodeType !== 1) return false;
    if (imgEl.hasAttribute && imgEl.hasAttribute('onclick')) return true;
    var cur = imgEl.parentElement;
    while (cur && cur !== document.documentElement && cur !== document.body) {
      var tag = cur.tagName ? cur.tagName.toUpperCase() : '';
      if (tag === 'A' && cur.hasAttribute('href')) return true;
      if (tag === 'BUTTON' || tag === 'LABEL' || tag === 'SUMMARY') return true;
      if (cur.getAttribute && cur.getAttribute('role') === 'button') return true;
      if (cur.hasAttribute && cur.hasAttribute('onclick')) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function resolveImageTitle(el) {
    if (!el || el.nodeType !== 1) return '图片';
    var alt = normalizeText(el.getAttribute('alt'), 80);
    if (alt) return alt;
    var ariaLabel = normalizeText(el.getAttribute('aria-label'), 80);
    if (ariaLabel) return ariaLabel;
    var titleAttr = normalizeText(el.getAttribute('title'), 80);
    if (titleAttr) return titleAttr;
    var figure = el.closest ? el.closest('figure') : null;
    if (figure) {
      var caption = figure.querySelector('figcaption');
      if (caption) {
        var capText = normalizeText(caption.innerText || caption.textContent, 80);
        if (capText) return capText;
      }
    }
    var tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'IMG') {
      var src = el.currentSrc || el.getAttribute('src') || '';
      if (src && src.indexOf('data:') !== 0) {
        try {
          var u = new URL(src, window.location.href);
          var segs = u.pathname.split('/');
          var last = segs[segs.length - 1];
          if (last) return decodeURIComponent(last);
        } catch (e) {}
      }
      return '图片';
    }
    if (tag === 'SVG') return 'SVG 图表';
    if (tag === 'CANVAS') return '画布图像';
    return '图片';
  }

  function collectLightboxTargets(anchorEl) {
    var nodes = document.querySelectorAll('img, canvas, svg');
    var list = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!node || !document.contains(node) || isOwnOverlayNode(node)) continue;
      if (node.tagName && node.tagName.toUpperCase() === 'SVG') {
        var pSvg = node.parentElement ? node.parentElement.closest('svg') : null;
        if (pSvg && !isOwnOverlayNode(pSvg)) continue;
      }
      if (isZoomableImageElement(node)) {
        list.push(node);
      }
    }
    if (anchorEl && document.contains(anchorEl) && list.indexOf(anchorEl) === -1) {
      list.push(anchorEl);
    }
    lightboxTargets = [];
    lightboxTargetMap = {};
    for (var j = 0; j < list.length; j++) {
      lightboxTargetSeq += 1;
      var lbId = 'lb-' + lightboxTargetSeq;
      lightboxTargets.push({ id: lbId, el: list[j] });
      lightboxTargetMap[lbId] = j;
    }
    return list;
  }

  function extractAndSendLightboxImage(el, index, total, targetId, forceDataUrl) {
    if (!el || !document.contains(el)) return;
    var tag = el.tagName ? el.tagName.toUpperCase() : '';
    var rect = el.getBoundingClientRect();
    var natW = tag === 'IMG'
      ? (el.naturalWidth || Math.round(rect.width))
      : (tag === 'CANVAS' ? el.width : Math.round(rect.width));
    var natH = tag === 'IMG'
      ? (el.naturalHeight || Math.round(rect.height))
      : (tag === 'CANVAS' ? el.height : Math.round(rect.height));

    var basePayload = {
      targetId: targetId,
      index: index,
      total: total,
      title: resolveImageTitle(el),
      tagName: tag.toLowerCase(),
      naturalWidth: natW,
      naturalHeight: natH,
      previewSrc: '',
      sitePath: '',
      dataBase64: '',
      externalUrl: '',
      error: ''
    };

    if (tag === 'IMG') {
      var src = el.currentSrc || el.getAttribute('src') || '';
      if (!el.complete || el.naturalWidth <= 0) {
        basePayload.error = '图片尚未加载完成';
        postToParent('lhp:lightbox-open', basePayload);
        return;
      }
      var sitePath = src ? isSameOriginSiteRasterUrl(src) : '';
      if (sitePath) {
        basePayload.sitePath = sitePath;
        if (!forceDataUrl) {
          basePayload.previewSrc = src;
          postToParent('lhp:lightbox-open', basePayload);
          return;
        }
        try {
          var fallbackPng = rasterizeImgElement(el, 1);
          basePayload.previewSrc = fallbackPng;
          basePayload.dataBase64 = fallbackPng;
        } catch (err) {
          basePayload.previewSrc = src;
        }
        postToParent('lhp:lightbox-open', basePayload);
        return;
      }
      if (/^data:image\\/(png|jpeg|jpg|webp|gif|bmp|tiff|x-icon|vnd\\.microsoft\\.icon);base64,/i.test(src)) {
        basePayload.previewSrc = src;
        basePayload.dataBase64 = src;
        postToParent('lhp:lightbox-open', basePayload);
        return;
      }
      var isSvgSrc = /^data:image\\/svg\\+xml/i.test(src) || /\\.svg(?:$|[?#])/i.test(src);
      var scale = isSvgSrc ? Math.max(window.devicePixelRatio || 1, 2) : 1;
      try {
        var pngUrl = rasterizeImgElement(el, scale);
        basePayload.previewSrc = pngUrl;
        basePayload.dataBase64 = pngUrl;
        postToParent('lhp:lightbox-open', basePayload);
      } catch (err) {
        if (/^https?:\\/\\//i.test(src)) {
          var corsImg = new Image();
          corsImg.crossOrigin = 'anonymous';
          corsImg.onload = function() {
            try {
              var corsPng = rasterizeImgElement(corsImg, scale);
              basePayload.previewSrc = corsPng;
              basePayload.dataBase64 = corsPng;
            } catch (err2) {
              basePayload.previewSrc = src;
              basePayload.externalUrl = src;
            }
            postToParent('lhp:lightbox-open', basePayload);
          };
          corsImg.onerror = function() {
            basePayload.previewSrc = src;
            basePayload.externalUrl = src;
            postToParent('lhp:lightbox-open', basePayload);
          };
          corsImg.src = src;
        } else {
          basePayload.previewSrc = src;
          postToParent('lhp:lightbox-open', basePayload);
        }
      }
      return;
    }

    if (tag === 'CANVAS') {
      try {
        var canvasDataUrl = el.toDataURL('image/png');
        basePayload.previewSrc = canvasDataUrl;
        basePayload.dataBase64 = canvasDataUrl;
      } catch (err) {
        basePayload.error = '该画布包含受跨域限制的资源，无法放大导出';
      }
      postToParent('lhp:lightbox-open', basePayload);
      return;
    }

    if (tag === 'SVG') {
      rasterizeInlineSvg(el, function(errMsg, pngDataUrl) {
        if (errMsg || !pngDataUrl) {
          basePayload.error = errMsg || 'SVG 渲染失败';
        } else {
          basePayload.previewSrc = pngDataUrl;
          basePayload.dataBase64 = pngDataUrl;
        }
        postToParent('lhp:lightbox-open', basePayload);
      });
      return;
    }
  }

  function triggerImageLightbox(el) {
    if (!el || !document.contains(el) || isOwnOverlayNode(el)) return;
    var list = collectLightboxTargets(el);
    var idx = list.indexOf(el);
    if (idx < 0) idx = 0;
    var entry = lightboxTargets[idx];
    if (!entry) return;
    extractAndSendLightboxImage(entry.el, idx, lightboxTargets.length, entry.id, false);
  }

  function scheduleRenderOverlay() {
    if (layoutRaf) return;
    layoutRaf = requestAnimationFrame(function() {
      layoutRaf = 0;
      renderOverlay();
    });
  }

  function inspectTextSelection() {
    if (pickMode) return;
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      postToParent('lhp:selection-clear', {});
      return;
    }
    var text = normalizeText(sel.toString(), 400);
    if (!text) {
      postToParent('lhp:selection-clear', {});
      return;
    }
    var range = sel.getRangeAt(0);
    var rect = range.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      var clientRects = range.getClientRects ? range.getClientRects() : null;
      if (!clientRects || clientRects.length === 0) {
        postToParent('lhp:selection-clear', {});
        return;
      }
      rect = clientRects[0];
    }
    var container = range.commonAncestorContainer;
    var anchorEl = container && container.nodeType === 1 ? container : (container ? container.parentElement : null);
    if (anchorEl && isOwnOverlayNode(anchorEl)) return;
    postToParent('lhp:selection', {
      text: text,
      selector: anchorEl ? buildCssSelector(anchorEl) : '',
      heading: anchorEl ? findNearestHeading(anchorEl) : '',
      rect: toPlainRect(rect)
    });
  }

  function scheduleInspectSelection() {
    if (selectionTimer) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(inspectTextSelection, 20);
  }

  function setPickMode(enabled) {
    pickMode = Boolean(enabled);
    if (!pickMode) {
      hoverEl = null;
      if (document.documentElement) {
        document.documentElement.style.removeProperty('cursor');
      }
    } else {
      hoverImageEl = null;
      if (document.documentElement) {
        document.documentElement.style.cursor = 'crosshair';
      }
      postToParent('lhp:selection-clear', {});
    }
    scheduleRenderOverlay();
  }

  document.addEventListener('mouseup', scheduleInspectSelection, true);
  document.addEventListener('keyup', scheduleInspectSelection, true);

  document.addEventListener('mousemove', function(ev) {
    if (!pickMode) {
      if (ev.target && ev.target.closest && ev.target.closest('[data-lhp-image-toolbar="1"]')) {
        return;
      }
      var nextImg = findImageTarget(ev.target);
      if (nextImg !== hoverImageEl) {
        hoverImageEl = nextImg;
        if (!hoverImageRaf) {
          hoverImageRaf = requestAnimationFrame(function() {
            hoverImageRaf = 0;
            renderOverlay();
          });
        }
      }
      return;
    }
    var target = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!target || isOwnOverlayNode(target) || target === document.documentElement) {
      target = ev.target;
    }
    if (target && isOwnOverlayNode(target)) return;
    if (target !== hoverEl) {
      hoverEl = target;
      if (!hoverRaf) {
        hoverRaf = requestAnimationFrame(function() {
          hoverRaf = 0;
          renderOverlay();
        });
      }
    }
  }, true);

  document.addEventListener('mouseleave', function() {
    if (hoverImageEl) {
      hoverImageEl = null;
      scheduleRenderOverlay();
    }
  });

  document.addEventListener('mousedown', function() {
    postToParent('lhp:dismiss-menus', {});
  }, true);

  document.addEventListener('contextmenu', function(ev) {
    if (pickMode) return;
    if (isOwnOverlayNode(ev.target)) return;
    var imgEl = findImageTarget(ev.target);
    if (!imgEl) return;
    var tag = imgEl.tagName ? imgEl.tagName.toUpperCase() : '';
    if (tag === 'SVG' && hasNonEmptySelection()) return;
    ev.preventDefault();
    ev.stopPropagation();
    var targetId = registerImageTarget(imgEl);
    var rect = imgEl.getBoundingClientRect();
    postToParent('lhp:image-contextmenu', {
      targetId: targetId,
      tagName: tag.toLowerCase(),
      size: Math.round(rect.width) + '×' + Math.round(rect.height),
      src: imgEl.currentSrc || imgEl.getAttribute('src') || '',
      clientX: ev.clientX,
      clientY: ev.clientY
    });
  }, true);

  document.addEventListener('click', function(ev) {
    if (!pickMode) return;
    if (isOwnOverlayNode(ev.target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    var target = ev.target && ev.target.nodeType === 1 ? ev.target : hoverEl;
    if (!target || target.nodeType !== 1 || isOwnOverlayNode(target)) return;
    var rect = target.getBoundingClientRect();
    postToParent('lhp:element-picked', {
      selector: buildCssSelector(target),
      tagName: target.tagName.toLowerCase(),
      textSummary: normalizeText(target.innerText || target.textContent, 120),
      heading: findNearestHeading(target),
      size: Math.round(rect.width) + '×' + Math.round(rect.height),
      rect: toPlainRect(rect)
    });
  }, true);

  document.addEventListener('click', function(ev) {
    if (ev.defaultPrevented || pickMode || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) {
      return;
    }
    if (isOwnOverlayNode(ev.target) || hasNonEmptySelection()) return;
    var imgEl = findImageTarget(ev.target);
    if (!imgEl || !isZoomableImageElement(imgEl) || isInsideInteractiveAncestor(imgEl)) return;
    ev.preventDefault();
    ev.stopPropagation();
    triggerImageLightbox(imgEl);
  }, false);

  function isEditableFocus() {
    var active = document.activeElement;
    if (!active) return false;
    var tag = active.tagName ? active.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (active.isContentEditable) return true;
    return false;
  }

  function hasNonEmptySelection() {
    var sel = window.getSelection ? window.getSelection() : null;
    return Boolean(sel && !sel.isCollapsed && normalizeText(sel.toString(), 10));
  }

  document.addEventListener('keydown', function(ev) {
    if (ev.key === 'Escape') {
      if (pickMode) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      postToParent('lhp:escape', {});
      return;
    }
    var kLower = typeof ev.key === 'string' ? ev.key.toLowerCase() : '';
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && kLower === 'f') {
      ev.preventDefault();
      ev.stopPropagation();
      var initSel = '';
      var selObj = window.getSelection ? window.getSelection() : null;
      if (selObj && !selObj.isCollapsed) {
        var rawSel = String(selObj.toString() || '');
        if (rawSel.indexOf('\\n') === -1 && rawSel.trim() && rawSel.trim().length <= 120) {
          initSel = rawSel.trim();
        }
      }
      postToParent('lhp:find-open', { selection: initSel });
      return;
    }
    if ((((ev.metaKey || ev.ctrlKey) && !ev.altKey && kLower === 'g') || ev.key === 'F3') && (findMatches.length > 0 || findQuery)) {
      ev.preventDefault();
      ev.stopPropagation();
      postToParent('lhp:find-nav', { delta: ev.shiftKey ? -1 : 1 });
      return;
    }
    if (ev.defaultPrevented || ev.isComposing || isEditableFocus()) return;
    if (!pickMode && !ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key === '/') {
      ev.preventDefault();
      ev.stopPropagation();
      var slashSel = '';
      var slashSelObj = window.getSelection ? window.getSelection() : null;
      if (slashSelObj && !slashSelObj.isCollapsed) {
        var rawSlashSel = String(slashSelObj.toString() || '');
        if (rawSlashSel.indexOf('\\n') === -1 && rawSlashSel.trim() && rawSlashSel.trim().length <= 120) {
          slashSel = rawSlashSel.trim();
        }
      }
      postToParent('lhp:find-open', { selection: slashSel });
      return;
    }
    var k = kLower;
    if (!pickMode && hasNonEmptySelection()) {
      if (!ev.metaKey && !ev.ctrlKey && !ev.altKey && k === 'c') {
        ev.preventDefault();
        ev.stopPropagation();
        postToParent('lhp:shortcut', { action: 'comment' });
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && k === 'l') {
        ev.preventDefault();
        ev.stopPropagation();
        postToParent('lhp:shortcut', { action: 'quote' });
        return;
      }
    }
    if (!pickMode && !hasNonEmptySelection() && hoverImageEl && document.contains(hoverImageEl)) {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && k === 'c') {
        ev.preventDefault();
        ev.stopPropagation();
        triggerImageCopy(hoverImageEl, '');
        return;
      }
    }
  }, true);

  window.addEventListener('scroll', function() {
    postToParent('lhp:dismiss-menus', {});
    scheduleRenderOverlay();
  }, true);
  window.addEventListener('resize', scheduleRenderOverlay);

  window.addEventListener('message', function(ev) {
    if (ev.source !== window.parent) return;
    var data = ev.data;
    if (!data || typeof data.type !== 'string') return;
    if (data.type === 'lhp:set-pick-mode') {
      setPickMode(Boolean(data.payload && data.payload.enabled));
    } else if (data.type === 'lhp:sync-annotations') {
      var list = data.payload && Array.isArray(data.payload.items) ? data.payload.items : [];
      pendingItems = list;
      scheduleRenderOverlay();
    } else if (data.type === 'lhp:get-scroll') {
      postToParent('lhp:scroll-state', {
        requestId: data.payload && data.payload.requestId ? data.payload.requestId : '',
        x: window.scrollX || 0,
        y: window.scrollY || 0
      });
    } else if (data.type === 'lhp:scroll-to') {
      var sx = Number(data.payload && data.payload.x) || 0;
      var sy = Number(data.payload && data.payload.y) || 0;
      try {
        window.scrollTo(sx, sy);
      } catch (e) {}
    } else if (data.type === 'lhp:highlight-annotation') {
      var sel = data.payload && data.payload.selector;
      if (!sel) return;
      var el = null;
      try {
        el = document.querySelector(sel);
      } catch (e) {
        el = null;
      }
      if (!el || isOwnOverlayNode(el)) return;
      try {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch (e) {}
      pulseTarget = el;
      renderOverlay();
      if (pulseTimer) clearTimeout(pulseTimer);
      pulseTimer = setTimeout(function() {
        pulseTarget = null;
        scheduleRenderOverlay();
      }, 1200);
    } else if (data.type === 'lhp:extract-image') {
      var targetId = data.payload && data.payload.targetId;
      var targetImg = targetId ? imageTargetMap[targetId] : null;
      triggerImageCopy(targetImg, '');
    } else if (data.type === 'lhp:pick-image-element') {
      var pickId = data.payload && data.payload.targetId;
      var pickImg = pickId ? imageTargetMap[pickId] : null;
      if (pickImg && document.contains(pickImg) && !isOwnOverlayNode(pickImg)) {
        var pr2 = pickImg.getBoundingClientRect();
        postToParent('lhp:element-picked', {
          selector: buildCssSelector(pickImg),
          tagName: pickImg.tagName.toLowerCase(),
          textSummary: normalizeText(pickImg.getAttribute('alt') || pickImg.innerText || pickImg.textContent, 120),
          heading: findNearestHeading(pickImg),
          size: Math.round(pr2.width) + '×' + Math.round(pr2.height),
          rect: toPlainRect(pr2)
        });
      }
    } else if (data.type === 'lhp:copy-image-result') {
      var resId = data.payload && data.payload.requestId;
      var resTarget = resId ? copyRequestMap[resId] : null;
      if (resId) delete copyRequestMap[resId];
      if (resTarget && resId === latestCopyRequestId) {
        emitCopyFeedback(resTarget, Boolean(data.payload && data.payload.ok));
      }
    } else if (data.type === 'lhp:open-image-lightbox') {
      var zoomId = data.payload && data.payload.targetId;
      var zoomImg = zoomId ? imageTargetMap[zoomId] : null;
      if (zoomImg) {
        triggerImageLightbox(zoomImg);
      }
    } else if (data.type === 'lhp:lightbox-navigate') {
      if (!lightboxTargets || lightboxTargets.length === 0) return;
      var navIndex = typeof (data.payload && data.payload.index) === 'number' ? data.payload.index : -1;
      var navId = data.payload && data.payload.targetId;
      if (navIndex < 0 && navId && Object.prototype.hasOwnProperty.call(lightboxTargetMap, navId)) {
        navIndex = lightboxTargetMap[navId];
      }
      if (navIndex >= 0 && navIndex < lightboxTargets.length) {
        var navEntry = lightboxTargets[navIndex];
        if (navEntry && document.contains(navEntry.el)) {
          extractAndSendLightboxImage(
            navEntry.el,
            navIndex,
            lightboxTargets.length,
            navEntry.id,
            Boolean(data.payload && data.payload.forceDataUrl)
          );
        }
      }
    } else if (data.type === 'lhp:find-query') {
      var fp = data.payload || {};
      executeFind(
        typeof fp.query === 'string' ? fp.query : '',
        Boolean(fp.matchCase),
        Boolean(fp.useRegex),
        typeof fp.preferIndex === 'number' ? fp.preferIndex : 0,
        fp.scroll !== false
      );
    } else if (data.type === 'lhp:find-step') {
      var sp = data.payload || {};
      stepFind(Number(sp.delta) < 0 ? -1 : 1);
    } else if (data.type === 'lhp:find-clear') {
      clearFindState();
    }
  });
})();
</script>`;
}

/** 将运行时桥接脚本注入 HTML 文档头部 */
function insertHeadScript(html: string, scriptBlock: string): string {
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return `${html.slice(0, idx)}\n${scriptBlock}\n${html.slice(idx)}`;
  }

  const htmlTagMatch = /<html\b[^>]*>/i.exec(html);
  if (htmlTagMatch) {
    const idx = htmlTagMatch.index + htmlTagMatch[0].length;
    return `${html.slice(0, idx)}\n<head>${scriptBlock}</head>\n${html.slice(idx)}`;
  }

  const doctypeMatch = /<!doctype\b[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const idx = doctypeMatch.index + doctypeMatch[0].length;
    return `${html.slice(0, idx)}\n${scriptBlock}\n${html.slice(idx)}`;
  }

  return `${scriptBlock}\n${html}`;
}

/**
 * 注入运行时单向标注桥接脚本；独立于 token 重写，确保无 token 时也可生效。
 */
export function injectPreviewAnnotationBridge(html: string): string {
  if (typeof html !== 'string' || !html) {
    return html;
  }
  if (html.includes('<script data-lhp-annotate="1">')) {
    return html;
  }
  return insertHeadScript(html, buildAnnotationBridgeScript());
}

/**
 * 注入运行时窄屏半露抽屉自动修复脚本；独立于 token 重写，确保无 token 时也可生效。
 */
export function injectPreviewLayoutGuard(html: string): string {
  if (typeof html !== 'string' || !html) {
    return html;
  }
  if (html.includes('data-lhp-layout-guard="1"')) {
    return html;
  }
  return insertHeadScript(html, buildLayoutGuardScript());
}

/**
 * 在 HTML 文本中重写相对路径标签属性/CSS url()，并注入运行时鉴权桥接脚本。
 * 当 token 为空时原样返回输入 HTML。
 */
export function injectPreviewTokenAndBridge(html: string, token: string): string {
  if (!token || typeof html !== 'string') {
    return html;
  }

  // 分段识别注释、<script>...</script>、<style>...</style>，避免任何脚本体内字符被误改
  const segmentRegex =
    /(<!--[\s\S]*?-->)|(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)|(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi;

  let cursor = 0;
  const parts: string[] = [];

  for (const match of html.matchAll(segmentRegex)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > cursor) {
      parts.push(rewriteHtmlTagAttributes(html.slice(cursor, matchIndex), token));
    }

    const [
      fullMatch,
      commentBlock,
      scriptOpen,
      scriptBody,
      scriptClose,
      styleOpen,
      styleBody,
      styleClose,
    ] = match;

    if (commentBlock !== undefined) {
      parts.push(commentBlock);
    } else if (scriptOpen !== undefined) {
      // 只重写 <script ...> 开始标签上的 src 属性，脚本正文完整原样保留
      parts.push(`${rewriteHtmlTagAttributes(scriptOpen, token)}${scriptBody ?? ''}${scriptClose ?? ''}`);
    } else if (styleOpen !== undefined) {
      // 重写 <style> 内的 url(...) 相对路径
      parts.push(`${styleOpen}${rewriteCssUrls(styleBody ?? '', token)}${styleClose ?? ''}`);
    } else {
      parts.push(fullMatch);
    }

    cursor = matchIndex + fullMatch.length;
  }

  if (cursor < html.length) {
    parts.push(rewriteHtmlTagAttributes(html.slice(cursor), token));
  }

  const rewrittenHtml = parts.join('');
  return insertHeadScript(rewrittenHtml, buildBridgeScript(token));
}
