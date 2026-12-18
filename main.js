/**
 * 小红书笔记下载器 - MAIN world 脚本(运行在页面自身 JS 环境,document_start 注入)
 *
 * 职责:
 *  1. 被动监听小红书前端自身发出的 /api/sns/web/v1/feed 详情接口响应,缓存完整多图笔记数据
 *     (避免在弹窗刚打开时抢跑到仅有 1 张 640px 预览封面的占位骨架数据)
 *  2. 读取 window.__INITIAL_STATE__ 中的博主笔记列表(含 xsec_token)与完整笔记详情
 *  3. 通过 CustomEvent 回传给隔离环境的 content script
 */
(() => {
  'use strict';

  if (window.__xhsDlMainLoaded) return;
  window.__xhsDlMainLoaded = true;

  // 缓存从官方 /api/sns/web/v1/feed 接口捕获到的完整笔记详情(noteId -> note_card)
  const feedCache = new Map();
  const FEED_CACHE_LIMIT = 400;

  function cacheFeedResponse(json) {
    try {
      const items = json?.data?.items;
      if (!Array.isArray(items)) return;
      for (const it of items) {
        const card = it?.note_card || it?.noteCard;
        const id = String(it?.id || card?.note_id || card?.noteId || '');
        if (!id || !card || typeof card !== 'object') continue;
        const imgList = card.image_list || card.imageList;
        if (!Array.isArray(imgList) && !card.video) continue;
        if (feedCache.size >= FEED_CACHE_LIMIT) {
          feedCache.delete(feedCache.keys().next().value);
        }
        feedCache.set(id, card);
      }
    } catch (_) {
      // 忽略异常响应结构
    }
  }

  // 被动监听 fetch (仅克隆读取 /api/sns/web/v1/feed 响应,绝不修改原请求与返回值)
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (...args) {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
        const p = origFetch.apply(this, args);
        if (url.includes('/api/sns/web/v1/feed')) {
          p.then((resp) => {
            try {
              resp.clone().json().then(cacheFeedResponse).catch(() => {});
            } catch (_) {
              // ignore
            }
          }).catch(() => {});
        }
        return p;
      };
    }
  } catch (_) {
    // ignore
  }

  // 被动监听 XMLHttpRequest (小红书部分版本使用 axios/XHR 请求 /api/sns/web/v1/feed)
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__xhsDlUrl = typeof url === 'string' ? url : String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (this.__xhsDlUrl && this.__xhsDlUrl.includes('/api/sns/web/v1/feed')) {
        this.addEventListener('load', () => {
          try {
            if (this.status >= 200 && this.status < 300 && this.responseText) {
              cacheFeedResponse(JSON.parse(this.responseText));
            }
          } catch (_) {
            // ignore
          }
        });
      }
      return origSend.apply(this, args);
    };
  } catch (_) {
    // ignore
  }

  /** 递归解包 Vue ref(形如 {value: xxx} 的包装对象) */
  function unwrap(x, depth = 0) {
    if (x === null || x === undefined || depth > 6) return x;
    if (typeof x === 'object') {
      if (Array.isArray(x)) return x.map((i) => unwrap(i, depth + 1));
      if ('value' in x && Object.keys(x).length <= 5) return unwrap(x.value, depth + 1);
    }
    return x;
  }

  /** 深度解包 Vue 响应式对象/ref 为纯可序列化 JSON 对象 */
  function deepUnwrap(x, depth = 0) {
    if (x === null || x === undefined || depth > 12) return x;
    if (typeof x !== 'object') return x;
    if (Array.isArray(x)) return x.map((i) => deepUnwrap(i, depth + 1));
    if (
      'value' in x &&
      Object.keys(x).length <= 5 &&
      ('_rawValue' in x || '__v_isRef' in x || Object.keys(x).length === 1)
    ) {
      return deepUnwrap(x.value, depth + 1);
    }
    const out = {};
    for (const k of Object.keys(x)) {
      if (k.startsWith('__v_')) continue;
      try {
        out[k] = deepUnwrap(x[k], depth + 1);
      } catch (_) {
        // 忽略不可读 getter
      }
    }
    return out;
  }

  /** 判断一条笔记对象是否为完整详情(而不是刚点开弹窗时的 1 张缩略封面占位骨架) */
  function isCompleteNote(note) {
    if (!note || typeof note !== 'object') return false;
    const imgs = note.imageList || note.image_list;
    const hasMedia = (Array.isArray(imgs) && imgs.length > 0) || Boolean(note.video);
    if (!hasMedia) return false;
    // 完整详情一定带有发布时间戳 time > 0,或者有多张图/完整正文/互动数据/ip属地
    if (Number(note.time || 0) > 0) return true;
    if (Array.isArray(imgs) && imgs.length > 1) return true;
    if (note.ipLocation || note.ip_location || note.lastUpdateTime || note.last_update_time) return true;
    return false;
  }

  /**
   * 读取博主主页已加载的笔记列表(滚动加载会持续追加)。
   * 结构为「数组的数组」(按批次分页),每项形如 {id, xsecToken, noteCard: {...}}。
   */
  function readProfileNotes() {
    const batches = unwrap(window.__INITIAL_STATE__?.user?.notes);
    if (!Array.isArray(batches)) return [];
    const flat = [];
    for (const b of batches) {
      if (Array.isArray(b)) flat.push(...b);
      else if (b && typeof b === 'object') flat.push(b);
    }
    const items = [];
    for (const it of flat) {
      if (!it || typeof it !== 'object') continue;
      try {
        const card = it.noteCard && typeof it.noteCard === 'object' ? it.noteCard : {};
        items.push({
          noteId: String(it.id ?? it.noteId ?? it.note_id ?? card.noteId ?? ''),
          xsecToken: String(it.xsecToken ?? it.xsec_token ?? card.xsecToken ?? ''),
          title: String(card.displayTitle ?? card.title ?? it.displayTitle ?? it.title ?? ''),
        });
      } catch (_) {
        // 单条损坏直接跳过,不影响整体
      }
    }
    return items.filter((it) => it.noteId && it.xsecToken);
  }

  /**
   * 读取笔记完整详情:
   *  1. 优先从 /api/sns/web/v1/feed 拦截缓存读取(100% 完整多图 + 真实发布时间)
   *  2. 其次读取 window.__INITIAL_STATE__.note.noteDetailMap(但要求完整详情,不抢跑占位骨架)
   */
  function readCurrentNote(noteId, strict = false, allowPartial = false) {
    if (noteId && feedCache.has(noteId)) {
      return feedCache.get(noteId);
    }

    const noteState = window.__INITIAL_STATE__?.note;
    if (!noteState) return null;
    const rawMap = unwrap(noteState.noteDetailMap) || unwrap(noteState.noteDataMap);
    if (!rawMap || typeof rawMap !== 'object') return null;
    const keys = Object.keys(rawMap);
    if (!keys.length) return null;

    let entry = noteId && rawMap[noteId] ? rawMap[noteId] : null;
    if ((!entry || !unwrap(entry.note)) && !strict) {
      for (const k of keys) {
        const candidate = rawMap[k];
        if (candidate && unwrap(candidate.note)) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return null;
    const note = deepUnwrap(unwrap(entry.note));
    if (!note) return null;

    const imgs = note.imageList || note.image_list;
    if (!imgs && !note.video) return null;
    if (strict && noteId) {
      const actualId = String(note.noteId ?? note.note_id ?? '');
      if (actualId && actualId !== noteId) return null;
    }
    if (!allowPartial && !isCompleteNote(note)) {
      return null;
    }
    return note;
  }

  document.addEventListener('xhs-dl-request', (event) => {
    let req = null;
    try {
      req = JSON.parse(event.detail);
    } catch (_) {
      return;
    }
    let payload = { reqId: req.reqId, ok: false, data: null };
    if (req.kind === 'profile-notes') {
      try {
        payload = { reqId: req.reqId, ok: true, data: readProfileNotes() };
      } catch (_) {
        // 保持失败默认值
      }
    } else if (req.kind === 'current-note') {
      try {
        const note = readCurrentNote(req.noteId || '', Boolean(req.strict), Boolean(req.allowPartial));
        payload = { reqId: req.reqId, ok: Boolean(note), data: note };
      } catch (_) {
        // 保持失败默认值
      }
    }
    document.dispatchEvent(new CustomEvent('xhs-dl-response', { detail: JSON.stringify(payload) }));
  });
})();
