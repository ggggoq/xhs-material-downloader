/**
 * 小红书笔记下载器 - Content Script(隔离环境)
 *
 * 功能:
 *  - 笔记页(/explore/xxx 等):显示「下载此笔记」按钮,下载当前笔记的图片/视频 + 笔记信息
 *  - 博主主页(/user/profile/xxx):显示「下载该博主全部笔记」按钮,自动滚动收集全部笔记后逐篇下载
 *
 * 原理(不依赖需要签名的内部 API):
 *  1. 通过同源 fetch 请求笔记页 HTML(携带登录 Cookie 与 xsec_token)
 *  2. 从 HTML 中的 window.__INITIAL_STATE__ 提取笔记数据(新字段名 noteDetailMap)
 *  3. 批量下载的逐篇 xsec_token 由 main.js(MAIN world)从页面 state 读取回传
 *  4. 图片字节优先由 background 抓取(host_permissions 不受页面跨域限制),
 *     CDN 返回的 webp/avif 转码为 jpg 后与视频一起用 zip.js 打包:xiaohongshu-标题-日期.zip
 *  5. zip 的 blob URL 发给 background.js 落盘,由 onDeterminingFilename 改名到子目录
 *     (Chrome 会忽略跨上下文 blob URL 下载的 filename 参数)
 */
(() => {
  'use strict';

  if (window.__xhsDlLoaded) return;
  window.__xhsDlLoaded = true;

  // ---------- 配置常量 ----------
  const ROOT_DIR = '小红书下载';
  const NOTE_LINK_SELECTOR =
    'a[href*="/explore/"], a[href*="/discovery/item/"], a[href*="/search_result/"]';
  const URL_WATCH_INTERVAL_MS = 400; // 轮询检测 SPA 路由变化
  const SCROLL_WAIT_MS = 1200; // 每次自动滚动后等待加载的时间(实测每批约 1 秒)
  const STALE_ROUNDS_LIMIT = 6; // 连续几轮没有新笔记则认为已到底
  const NOTE_FETCH_INTERVAL_MS = 1800; // 两篇笔记之间的基础间隔,避免触发风控
  const CONSECUTIVE_FAIL_LIMIT = 3; // 连续失败次数达到上限自动中止,防止持续刷请求触发风控
  const ROW_TOP_TOLERANCE_PX = 110; // 同一排笔记卡片顶部允许的高度差(适配瀑布流)
  const MODAL_WAIT_TIMEOUT_MS = 6500; // 点击卡片后等待内存数据就绪的超时
  const MEDIA_GAP_MS = 80; // 单篇笔记内媒体文件之间的抓取间隔
  const LOG_MAX_LINES = 200;
  const MAIN_TIMEOUT_MS = 2000; // 等待 MAIN world 响应的超时

  // ---------- 运行状态 ----------
  const state = {
    running: false,
    cancelled: false,
    openId: null,
    savedDir: '',
    profilePath: '',
    selectedNotes: new Map(), // noteId -> { noteId, xsecToken, title }
    downloadedIds: new Set(),
    profileNotesMap: new Map(), // noteId -> { noteId, xsecToken, title }
    profileNotesList: [],
    lastProfileSyncAt: 0,
  };

  // ---------- UI 引用 ----------
  const ui = {
    root: null,
    fabBar: null,
    btn: null,
    clearBtn: null,
    panel: null,
    title: null,
    status: null,
    progress: null,
    bar: null,
    log: null,
    path: null,
    open: null,
    cancel: null,
  };

  // ---------- 基础工具 ----------
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const trunc = (s, n = 24) => (s && s.length > n ? `${s.slice(0, n)}…` : s || '');
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');

  /** 元素当前是否真实可见(挂在 display:none 的隐藏布局副本里时为 false) */
  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return el.offsetParent !== null && rect.width > 0 && rect.height > 0;
  }

  /** 时间戳 → 20260930 形式(本地时区) */
  function fmtYMD(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  }

  /** 时间戳 → 20260930_143025 形式(本地时区) */
  function fmtYMDHMS(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  }

  /** 在对象上依次取多个可能的键名(兼容 camelCase / snake_case) */
  function pick(obj, ...keys) {
    if (!obj) return undefined;
    for (const k of keys) {
      const v = obj[k];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  }

  function sanitizeFilename(name, fallback = '未命名') {
    let s = String(name ?? '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') // 文件系统非法字符
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '');
    if (s.length > 60) s = s.slice(0, 60);
    return s || fallback;
  }

  /** CDN 直链带签名,按原样下载最稳,只处理协议相对地址 */
  function normalizeUrl(url) {
    if (url.startsWith('//')) return `https:${url}`;
    return url;
  }

  /** 按魔数判断真实图片格式,识别不了返回 null(XHS 的 CDN 会按内容协商返回 webp,URL 里看不出来) */
  function sniffImageExt(bytes) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
      return 'png';
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && // RIFF
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50 // WEBP
    )
      return 'webp';
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif';
    if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]); // ftyp 品牌位
      if (/^avi/i.test(brand)) return 'avif';
    }
    return null;
  }

  /**
   * 把图片整理成「双击即可打开」的形态:
   * webp/avif 字节存成 .jpg 会导致系统看图软件打不开,统一用 canvas 转码为 JPEG;
   * 转码失败则保留原字节并使用真实扩展名兜底。
   * @param {Uint8Array} data
   * @param {string} contentType 响应 Content-Type
   * @returns {Promise<{ext: string, data: Uint8Array}>}
   */
  async function toOpenableImage(data, contentType) {
    let ext = sniffImageExt(data);
    if (!ext) {
      const m = /image\/(png|webp|avif|gif|jpeg)/i.exec(contentType || '');
      ext = m ? (m[1] === 'jpeg' ? 'jpg' : m[1]) : 'jpg';
    }
    if (ext !== 'webp' && ext !== 'avif') return { ext, data };
    try {
      const bitmap = await createImageBitmap(new Blob([data]));
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // JPEG 不支持透明,先铺白底避免透明区域变黑
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.98));
      if (blob && blob.size) return { ext: 'jpg', data: new Uint8Array(await blob.arrayBuffer()) };
    } catch (_) {
      // 转码失败(如动图解码异常):保留原字节,用真实扩展名兜底
    }
    return { ext, data };
  }

  // ---------- 页面类型识别 ----------
  function getPageType() {
    const p = location.pathname;
    if (/^\/user\/profile\//.test(p)) return 'profile';
    if (/^\/(explore|discovery\/item|search_result)\//.test(p)) return 'note';
    return null;
  }

  function extractNoteId(url) {
    const m = String(url).match(
      /\/(?:explore|discovery\/item|search_result|user\/profile\/[^/?#]+)\/([0-9a-zA-Z]{16,64})/
    );
    return m ? m[1] : null;
  }

  // ---------- MAIN world 桥接(读取页面 state) ----------

  const MAIN_REQUEST_EVENT = 'xhs-dl-request';
  const MAIN_RESPONSE_EVENT = 'xhs-dl-response';
  let mainReqSeq = 0;

  /**
   * 调用 main.js 提供的能力。返回 data;超时或失败返回 null。
   * @param {string} kind 请求类型
   * @param {object} [extra] 附加参数
   */
  function callMainWorld(kind, extra = {}) {
    return new Promise((resolve) => {
      const reqId = `r${Date.now()}_${(mainReqSeq += 1)}`;
      const cleanup = () => {
        clearTimeout(timer);
        document.removeEventListener(MAIN_RESPONSE_EVENT, onResponse);
      };
      const onResponse = (event) => {
        try {
          const payload = JSON.parse(event.detail);
          if (payload.reqId === reqId) {
            cleanup();
            resolve(payload.ok ? payload.data : null);
          }
        } catch (_) {
          // 忽略损坏的事件包
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, MAIN_TIMEOUT_MS);
      document.addEventListener(MAIN_RESPONSE_EVENT, onResponse);
      document.dispatchEvent(
        new CustomEvent(MAIN_REQUEST_EVENT, { detail: JSON.stringify({ reqId, kind, ...extra }) })
      );
    });
  }

  // ---------- 解析笔记页 __INITIAL_STATE__ ----------

  /**
   * 用括号配平的方式截取 window.__INITIAL_STATE__ = {...} 的 JSON 字符串。
   * 修复反斜杠连续转义(\\")导致的字符串未闭合问题,并在配平失败时回退到 </script> 截取。
   */
  function extractStateJson(html) {
    const key = 'window.__INITIAL_STATE__';
    const keyIdx = html.indexOf(key);
    if (keyIdx === -1) return { raw: null, reason: 'HTML中不含window.__INITIAL_STATE__' };
    const start = html.indexOf('{', keyIdx);
    if (start === -1) return { raw: null, reason: '未找到STATE起始花括号' };
    let depth = 0;
    let inStr = false;
    let quote = '';
    let escaped = false;
    for (let i = start; i < html.length; i += 1) {
      const c = html[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (c === '\\') {
          escaped = true;
          continue;
        }
        if (c === quote) inStr = false;
        continue;
      }
      if (c === '"' || c === "'") {
        inStr = true;
        quote = c;
        continue;
      }
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) return { raw: html.slice(start, i + 1), reason: null };
      }
    }
    // 兜底:按 </script> 截取
    const endScript = html.indexOf('</script>', start);
    if (endScript !== -1) {
      const candidate = html.slice(start, endScript).trim().replace(/;+\s*$/, '');
      if (candidate.startsWith('{') && candidate.endsWith('}')) {
        return { raw: candidate, reason: null };
      }
    }
    return { raw: null, reason: `花括号未闭合(depth=${depth}, inStr=${inStr})` };
  }

  /**
   * 词法级清洗器:将小红书 SSR 输出的 JS 对象字面量安全转为合法 JSON(无需 eval,兼容 MV3 CSP)。
   * 仅在字符串外部处理:
   *  - new Map(expr) / new Set(expr) / new Date(expr) -> 拆壳保留 expr(空参时输出 null)
   *  - new RegExp(...) -> null
   *  - undefined / NaN / Infinity / -Infinity / void 0 -> null
   * 字符串内部内容原样保留,绝不误伤笔记正文。
   */
  function sanitizeJsObjectToJson(raw) {
    const out = [];
    const len = raw.length;
    const parenStack = []; // 'unwrap' 表示需要移除配对的闭合 ')', 'drop' 表示丢弃括号内内容并输出 null, 'keep' 正常保留
    let inStr = false;
    let quote = '';
    let escaped = false;
    let dropDepth = 0;

    const isIdentChar = (ch) => /[A-Za-z0-9_$]/.test(ch || '');
    const matchWord = (idx, word) => {
      if (!raw.startsWith(word, idx)) return false;
      if (idx > 0 && isIdentChar(raw[idx - 1])) return false;
      if (idx + word.length < len && isIdentChar(raw[idx + word.length])) return false;
      return true;
    };

    for (let i = 0; i < len; ) {
      const c = raw[i];

      if (inStr) {
        if (!dropDepth) out.push(c);
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === quote) {
          inStr = false;
        }
        i += 1;
        continue;
      }

      if (c === '"' || c === "'") {
        if (!dropDepth && out.length && out[out.length - 1] === '__UNWRAP_EMPTY_MARK__') out.pop();
        inStr = true;
        quote = c;
        if (!dropDepth) out.push(c);
        i += 1;
        continue;
      }

      if (c === '(') {
        if (!dropDepth && out.length && out[out.length - 1] === '__UNWRAP_EMPTY_MARK__') out.pop();
        parenStack.push('keep');
        if (!dropDepth) out.push(c);
        i += 1;
        continue;
      }

      if (c === ')') {
        const mode = parenStack.pop();
        if (mode === 'drop') {
          dropDepth -= 1;
          if (!dropDepth) out.push('null');
        } else if (mode === 'unwrap') {
          // 如果壳内为空(例如 new Map()),补输出 null
          const prevNonWs = out.length ? out[out.length - 1] : '';
          if (prevNonWs === '__UNWRAP_EMPTY_MARK__') {
            out[out.length - 1] = 'null';
          }
        } else if (!dropDepth) {
          out.push(c);
        }
        i += 1;
        continue;
      }

      if (dropDepth > 0) {
        i += 1;
        continue;
      }

      // 只要在 unwrap 壳里遇到了非空白字符,清除空参数标记
      if (out.length && out[out.length - 1] === '__UNWRAP_EMPTY_MARK__' && !/\s/.test(c)) {
        out.pop();
      }

      // 处理 new Map(...) / new Set(...) / new Date(...) / new RegExp(...)
      if (matchWord(i, 'new')) {
        const rest = raw.slice(i);
        const m = /^new\s+(Map|Set|Date|RegExp)\s*\(/.exec(rest);
        if (m) {
          const ctor = m[1];
          i += m[0].length;
          if (ctor === 'RegExp') {
            parenStack.push('drop');
            dropDepth += 1;
          } else {
            parenStack.push('unwrap');
            out.push('__UNWRAP_EMPTY_MARK__');
          }
          continue;
        }
      }

      // 处理 void 0
      if (matchWord(i, 'void')) {
        const m = /^void\s+0\b/.exec(raw.slice(i));
        if (m) {
          out.push('null');
          i += m[0].length;
          continue;
        }
      }

      // 处理 -Infinity
      if (c === '-' && raw.startsWith('Infinity', i + 1) && !isIdentChar(raw[i + 9])) {
        out.push('null');
        i += 9;
        continue;
      }

      // 处理 undefined / NaN / Infinity
      if (matchWord(i, 'undefined')) {
        out.push('null');
        i += 9;
        continue;
      }
      if (matchWord(i, 'NaN')) {
        out.push('null');
        i += 3;
        continue;
      }
      if (matchWord(i, 'Infinity')) {
        out.push('null');
        i += 8;
        continue;
      }

      out.push(c);
      i += 1;
    }

    return out.filter((t) => t !== '__UNWRAP_EMPTY_MARK__').join('');
  }

  /**
   * 解析出 state 对象。
   * 页面序列化的 JSON 里可能出现裸 undefined/NaN/Infinity/new Map([]) 等 JS 字面量,需要清洗后再 parse。
   */
  function parseNoteState(html) {
    const { raw, reason } = extractStateJson(html);
    if (!raw) return { data: null, reason };
    const cleanSep = raw.replace(/[\u2028\u2029]/g, '');
    try {
      return { data: JSON.parse(cleanSep), reason: null };
    } catch (_) {
      // 非标准 JSON(如 undefined / new Map([])),走词法清洗器
    }
    const sanitized = sanitizeJsObjectToJson(cleanSep);
    try {
      return { data: JSON.parse(sanitized), reason: null };
    } catch (e) {
      return { data: null, reason: `JSON解析异常(${e.message})` };
    }
  }

  /** 从小红书图片 CDN URL 中提取干净的图片 token(含 spectrum/notes_pre_post 等前缀,剥离时间戳签名与 ! 压缩参数) */
  function extractTokenFromUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    try {
      const u = new URL(normalizeUrl(rawUrl));
      let p = u.pathname.replace(/^\/+/, '');
      // 剥离 sns-webpic-*.xhscdn.com/<时间戳>/<hex签名>/ 前两段
      p = p.replace(/^\d{10,16}\/[0-9a-f]{16,64}\//i, '');
      // 去掉 !nd_dft_wlteh_webp_3 等压缩样式后缀
      p = p.split('!')[0].trim();
      return p;
    } catch (_) {
      return '';
    }
  }

  /** 为单张图片生成按画质从高到低排序的候选 URL 列表(优先无水印无压缩原图) */
  function pickImageCandidates(img) {
    const infoList = pick(img, 'infoList', 'info_list');
    const urls = [];
    const pushUrl = (u) => {
      if (!u || typeof u !== 'string') return;
      const norm = normalizeUrl(u.trim());
      if (norm && !urls.includes(norm)) urls.push(norm);
    };

    // 1) 从 infoList 中优先挑 WB_DFT(默认大图),其次其他条目
    let dftUrl = '';
    let prvUrl = '';
    if (Array.isArray(infoList)) {
      for (const info of infoList) {
        const scene = String(pick(info, 'imageScene', 'image_scene') || '').toUpperCase();
        const u = info && info.url ? String(info.url) : '';
        if (!u) continue;
        if (scene === 'WB_DFT' && !dftUrl) dftUrl = u;
        else if (scene === 'WB_PRV' && !prvUrl) prvUrl = u;
      }
    }

    const urlDefault = pick(img, 'urlDefault', 'url_default') || '';
    const urlPre = pick(img, 'urlPre', 'url_pre') || '';
    const rawFallback = dftUrl || urlDefault || urlPre || prvUrl || (img && img.url) || '';

    // 2) 提取图片 token(优先从 URL 提取保留 spectrum/ 等路径前缀,其次 fileId / traceId)
    const token =
      extractTokenFromUrl(dftUrl) ||
      extractTokenFromUrl(urlDefault) ||
      extractTokenFromUrl(urlPre) ||
      extractTokenFromUrl(prvUrl) ||
      String(pick(img, 'fileId', 'file_id', 'traceId', 'trace_id') || '').trim();

    if (token) {
      // 最原始无压缩原图直链(参照 XHS-Downloader 2026 实现)
      pushUrl(`https://sns-img-bd.xhscdn.com/${token}`);
      // 官方原图直出高清 JPEG(无尺寸缩放、免二次 canvas 压缩)
      pushUrl(`https://ci.xiaohongshu.com/${token}?imageView2/format/jpeg`);
      pushUrl(`https://ci.xiaohongshu.com/${token}?imageView2/format/png`);
    }

    // 3) 兜底顺序:WB_DFT 大图 → urlDefault → 其他 infoList → urlPre
    pushUrl(dftUrl);
    pushUrl(urlDefault);
    if (Array.isArray(infoList)) {
      for (let idx = infoList.length - 1; idx >= 0; idx -= 1) {
        pushUrl(infoList[idx] && infoList[idx].url);
      }
    }
    pushUrl(urlPre);
    pushUrl(rawFallback);
    return urls;
  }

  /** 按原图优先级依次拉取最佳画质图片:原生 JPG/PNG 原字节直存,WebP/AVIF 优先换原尺寸 JPG 再兜底 0.98 质量转码 */
  async function fetchBestImage(img) {
    const candidates = Array.isArray(img.candidates) && img.candidates.length ? img.candidates : [img.url];
    let fallbackWebp = null;
    let lastErr = null;

    for (const u of candidates) {
      if (state.cancelled) throw new Error('已取消');
      try {
        const { data, contentType } = await fetchImageBytes(u);
        const ext = sniffImageExt(data);
        // 拿到原生 JPG / PNG / GIF 直接返回原字节(0 压缩损失!)
        if (ext === 'jpg' || ext === 'png' || ext === 'gif') {
          return { ext, data };
        }
        // 如果是 WebP / AVIF(例如 sns-img-bd 返回原图 webp),先暂存,再尝试后面的 ci.xiaohongshu.com/.../format/jpeg
        if (!fallbackWebp || data.length > fallbackWebp.data.length) {
          fallbackWebp = { data, contentType };
        }
      } catch (e) {
        lastErr = e;
      }
    }

    if (fallbackWebp) {
      return toOpenableImage(fallbackWebp.data, fallbackWebp.contentType);
    }
    throw lastErr || new Error('所有图片地址均下载失败');
  }

  /** 提取最高画质无水印原视频候选直链列表(优先 consumer.originVideoKey,其次按分辨率/码率降序取各清晰度流) */
  function pickVideoUrl(note) {
    const videoObj = note && note.video;
    if (!videoObj || typeof videoObj !== 'object') return null;

    const candidates = [];
    const pushUrl = (u) => {
      if (!u || typeof u !== 'string') return;
      const norm = normalizeUrl(u.trim());
      if (norm && !candidates.includes(norm)) candidates.push(norm);
    };

    // 1) 无水印原画质源视频直链(参照 XHS-Downloader)
    const originKey = pick(videoObj.consumer, 'originVideoKey', 'origin_video_key');
    if (originKey && typeof originKey === 'string') {
      const cleanKey = originKey.replace(/^\/+/, '');
      pushUrl(`https://sns-video-bd.xhscdn.com/${cleanKey}`);
      pushUrl(`https://sns-video-qc.xhscdn.com/${cleanKey}`);
    }

    // 2) 汇总所有编码流,按分辨率高度与码率从高到低排序
    const stream = (videoObj.media && videoObj.media.stream) || {};
    const allItems = [];
    const codecKeys = [...new Set(['h264', 'h265', 'av1', ...Object.keys(stream)])];
    for (const codec of codecKeys) {
      const arr = stream[codec];
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        allItems.push({ item, codec });
      }
    }
    allItems.sort((a, b) => {
      const ha = Number(pick(a.item, 'height') || 0);
      const hb = Number(pick(b.item, 'height') || 0);
      if (hb !== ha) return hb - ha;
      const ba = Number(pick(a.item, 'videoBitrate', 'video_bitrate', 'size') || 0);
      const bb = Number(pick(b.item, 'videoBitrate', 'video_bitrate', 'size') || 0);
      return bb - ba;
    });

    for (const { item } of allItems) {
      const backups = pick(item, 'backupUrls', 'backup_urls');
      if (Array.isArray(backups)) {
        backups.forEach(pushUrl);
      }
      pushUrl(pick(item, 'masterUrl', 'master_url'));
    }

    if (!candidates.length) return null;
    return {
      url: candidates[0],
      candidates,
      codec: (allItems[0] && allItems[0].codec) || 'origin',
    };
  }

  function normalizeNote(note, noteUrl) {
    const rawImageList = pick(note, 'imageList', 'image_list') || [];
    const images = [];
    for (const img of Array.isArray(rawImageList) ? rawImageList : []) {
      const candidates = pickImageCandidates(img);
      if (candidates.length) images.push({ url: candidates[0], candidates });
    }
    const video = pickVideoUrl(note);
    const tagList = pick(note, 'tagList', 'tag_list');
    const user = note.user || {};
    return {
      noteId: String(pick(note, 'noteId', 'note_id') || extractNoteId(noteUrl) || ''),
      title: note.title || '',
      desc: note.desc || '',
      type: note.type || (video ? 'video' : 'normal'),
      author: pick(user, 'nickname', 'nick_name') || '未知博主',
      authorId: pick(user, 'userId', 'user_id') || '',
      time: Number(pick(note, 'time', 'last_update_time', 'lastUpdateTime') || 0),
      tags: (Array.isArray(tagList) ? tagList : []).map((t) => t.name).filter(Boolean),
      images,
      video,
      url: noteUrl,
    };
  }

  /**
   * 获取一篇笔记的完整数据(标题/正文/图片/视频)。
   * @param {string} noteUrl 笔记页地址,必须携带 xsec_token(裸链接拿到的是空数据)
   */
  async function fetchNoteData(noteUrl) {
    const res = await fetch(noteUrl, {
      credentials: 'include',
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!res.ok) throw new Error(`请求失败 HTTP ${res.status}`);
    const finalUrl = res.url || '';
    if (/\/captcha|\/verify|website-login\/captcha/i.test(finalUrl)) {
      const err = new Error('触发小红书安全验证/滑块，请手动打开一篇笔记完成验证后再试');
      err.isRiskControl = true;
      throw err;
    }
    if (/\/login(\?|$)/i.test(finalUrl)) {
      const err = new Error('登录态失效或被跳转登录页，请重新登录小红书');
      err.isRiskControl = true;
      throw err;
    }
    const html = await res.text();
    const { data, reason } = parseNoteState(html);
    if (!data) {
      const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
      const pageTitle = titleMatch ? titleMatch[1].trim() : '无标题';
      const hint = finalUrl && finalUrl !== noteUrl ? ` 跳转:${finalUrl.slice(0, 80)}` : '';
      const err = new Error(`页面数据解析失败[${reason}; 标题:${pageTitle}; 长度:${html.length}${hint}]`);
      if (/验证|安全|captcha|风控/i.test(pageTitle + html.slice(0, 1500))) err.isRiskControl = true;
      throw err;
    }

    // 新版字段名是 noteDetailMap,旧版是 noteDataMap,兼容普通对象与 new Map([[k, v]]) 拆壳后的键值对数组
    let rawNoteMap = data?.note?.noteDetailMap || data?.note?.noteDataMap || {};
    if (Array.isArray(rawNoteMap)) {
      rawNoteMap = Object.fromEntries(rawNoteMap.filter((pair) => Array.isArray(pair) && pair.length >= 2));
    }
    const noteMap = rawNoteMap && typeof rawNoteMap === 'object' ? rawNoteMap : {};
    const keys = Object.keys(noteMap);
    if (!keys.length) {
      throw new Error('笔记数据为空(链接可能缺少 xsec_token,请从博主页或推荐流中打开)');
    }
    const noteId = extractNoteId(noteUrl);
    let entry = noteMap[noteId];
    if (!entry?.note) entry = noteMap[keys[0]];
    const note = entry?.note;
    if (!note || (!note.imageList && !note.video)) {
      throw new Error('笔记内容为空(可能已删除、仅自己可见或需要验证)');
    }
    return normalizeNote(note, noteUrl);
  }

  // ---------- 下载(zip 打包) ----------

  /**
   * 抓取媒体文件的字节(强制 https,CDN 签名直链无需 Cookie,实测允许跨域)。
   * @returns {Promise<{data: Uint8Array, contentType: string}>}
   */
  async function fetchBytes(url) {
    const u = url.startsWith('//') ? `https:${url}` : url.replace(/^http:\/\//i, 'https:');
    const resp = await fetch(u, { credentials: 'omit' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buf = await resp.arrayBuffer();
    if (!buf.byteLength) throw new Error('内容为空');
    return { data: new Uint8Array(buf), contentType: resp.headers.get('content-type') || '' };
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const STEP = 0x8000;
    for (let i = 0; i < bytes.length; i += STEP) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
    }
    return btoa(binary);
  }

  /**
   * 抓取图片字节:优先交给 background 的 Service Worker 抓取
   * (配合 host_permissions 不受页面跨域限制,参照「小红书采集助手」的实现),
   * 失败时回退为页面内直接 fetch(CDN 允许跨域)。
   * @returns {Promise<{data: Uint8Array, contentType: string}>}
   */
  async function fetchImageBytes(url) {
    const u = url.startsWith('//') ? `https:${url}` : url.replace(/^http:\/\//i, 'https:');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'fetch-image', url: u });
      if (res && res.ok && typeof res.b64 === 'string') {
        return { data: base64ToBytes(res.b64), contentType: res.contentType || '' };
      }
      throw new Error((res && res.error) || '后台抓取无响应');
    } catch (_) {
      // 回退:页面内直接抓取
      return fetchBytes(u);
    }
  }

  /**
   * 把 zip Blob 保存到指定子路径(如 小红书下载/博主/xiaohongshu-标题-日期.zip),成功返回 downloadId。
   * blob URL 在 content script 创建(SW 里没有 URL.createObjectURL);Chrome 会忽略
   * 这类跨上下文 blob URL 的 filename 参数,由 background 监听
   * downloads.onDeterminingFilename 统一改名为目标子路径。
   * 失败时降级为页面锚点下载(不支持子目录,仅保留 zip 文件名)。
   */
  async function saveZip(blob, savePath) {
    const blobUrl = URL.createObjectURL(blob);
    try {
      const res = await chrome.runtime.sendMessage({ type: 'download', url: blobUrl, filename: savePath });
      if (res && res.ok && typeof res.downloadId === 'number') return res.downloadId;
      throw new Error((res && res.error) || '下载失败');
    } catch (e) {
      // 兜底:页面锚点直接下载(zip 文件名保留,但落在默认下载目录、不支持子目录)
      try {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = savePath.split('/').pop();
        document.body.appendChild(a);
        a.click();
        a.remove();
      } catch (_) {
        // 锚点兜底也失败则抛出原始错误
      }
      throw new Error(`${e.message}(已尝试浏览器直接下载,请检查下载栏)`);
    } finally {
      // 延迟回收,确保下载器读完数据
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    }
  }

  /**
   * 生成笔记 markdown,图片/视频按实际保存路径相对引用。
   * @param {object} n fetchNoteData 的返回值
   * @param {Array<{path: string}>} imgEntries 已抓取的图片条目
   * @param {{path: string}|null} videoEntry 视频条目
   */
  function buildMarkdown(n, imgEntries, videoEntry) {
    const date = n.time ? new Date(n.time).toLocaleString('zh-CN', { hour12: false }) : '';
    const lines = [];
    lines.push(`# ${n.title || '无标题'}`, '');
    lines.push(`- 博主:${n.author}${n.authorId ? `(ID: ${n.authorId})` : ''}`);
    if (date) lines.push(`- 发布时间:${date}`);
    lines.push(`- 链接:${n.url}`);
    if (n.tags.length) lines.push(`- 标签:${n.tags.map((t) => `#${t}`).join(' ')}`);
    lines.push('', '## 正文', '', n.desc || '(无正文)', '');
    if (imgEntries.length || videoEntry) {
      lines.push('## 媒体', '');
      imgEntries.forEach((e, i) => lines.push(`![${n.video && i === 0 ? '封面' : `图片${i + 1}`}](images/${e.path})`));
      if (videoEntry) lines.push('', `[视频](video.mp4)`);
    }
    lines.push('', `> 由「小红书笔记下载器」导出于 ${new Date().toLocaleString('zh-CN', { hour12: false })}`);
    return lines.join('\n');
  }

  /** 检测本机落盘服务与共享目录是否可写 */
  async function ensureLocalSaverReady() {
    const res = await chrome.runtime.sendMessage({ type: 'check-local-saver' });
    if (!res || !res.ok) {
      throw new Error((res && res.error) || '本机保存服务未启动，请双击插件目录的 start-saver.vbs');
    }
    if (res.accessible === false) {
      throw new Error(`共享目录无法访问，请检查网络或共享权限: ${res.baseDir || ''}`);
    }
    return res;
  }

  /**
   * 抓取一篇笔记的媒体素材(不要文案 .md 和压缩包,彻底绕开 64MiB sendMessage 上限):
   *  - 先向本机服务申请组号并确保 <博主> 及 <博主>\01-视频 目录存在
   *  - 图文笔记:只传每张原图的候选 URL 给本机服务直下落盘(零 base64 膨胀);遇纯 webp/avif 时再浏览器单张转 JPG 补传
   *  - 视频笔记:视频流式写入 <博主>\01-视频\<组号>（1）.mp4,同时把封面原图写入 <博主>\<组号>（1）.jpg
   */
  async function saveNoteImagesToFolder(note) {
    const author = sanitizeFilename(note.author || '未知博主');
    const errors = [];

    const videoCandidates = note.video && Array.isArray(note.video.candidates) ? note.video.candidates : [];
    const hasVideo = videoCandidates.length > 0;
    const hasImages = Array.isArray(note.images) && note.images.length > 0;

    if (!hasVideo && !hasImages) {
      return {
        errors: [],
        isVideo: false,
        imageCount: 0,
        videoCount: 0,
        count: 0,
        totalBytes: 0,
        groupLabel: '',
        authorDir: '',
        noteDir: '',
        skipped: true,
      };
    }

    // 1) 向本机服务申请组号(如 01、02...)并自动创建博主目录及 01-视频 子目录
    const prep = await chrome.runtime.sendMessage({ type: 'prepare-note-local', author });
    if (!prep || !prep.ok) {
      throw new Error((prep && prep.error) || '本机保存服务初始化目录失败');
    }
    const { groupLabel, authorDir } = prep;

    let videoCount = 0;
    let imageCount = 0;
    let totalBytes = 0;

    // 2) 保存视频(直传 URL 流式写入 01-视频)
    if (hasVideo && !state.cancelled) {
      const vRes = await chrome.runtime.sendMessage({
        type: 'save-file-local',
        author,
        groupLabel,
        kind: 'video',
        index: 1,
        candidates: videoCandidates,
        ext: 'mp4',
      });
      if (!vRes || !vRes.ok) {
        errors.push(`视频(${(vRes && vRes.error) || '下载失败'})`);
      } else {
        videoCount += 1;
        totalBytes += vRes.bytes || 0;
      }
    }

    // 3) 逐张保存图片(优先只传 URL 由 Node 直下原图;遇 webp/avif 再单张浏览器转 JPG 补传)
    let i = 0;
    for (const img of hasImages ? note.images : []) {
      if (state.cancelled) break;
      i += 1;
      const targetIndex = imageCount + 1;
      const candidates = Array.isArray(img.candidates) && img.candidates.length ? img.candidates : [img.url];
      try {
        const directRes = await chrome.runtime.sendMessage({
          type: 'save-file-local',
          author,
          groupLabel,
          kind: 'image',
          index: targetIndex,
          candidates,
        });
        if (directRes && directRes.ok && directRes.saved) {
          imageCount += 1;
          totalBytes += directRes.bytes || 0;
        } else {
          // 仅在纯 webp/avif 需转码或 Node 直连失败时,由浏览器单张抓取并转码补传
          const file = await fetchBestImage(img);
          const upRes = await chrome.runtime.sendMessage({
            type: 'save-file-local',
            author,
            groupLabel,
            kind: 'image',
            index: targetIndex,
            b64: bytesToBase64(file.data),
            ext: file.ext,
          });
          if (!upRes || !upRes.ok || !upRes.saved) {
            throw new Error((upRes && upRes.error) || '单图补传落盘失败');
          }
          imageCount += 1;
          totalBytes += upRes.bytes || file.data.length;
        }
      } catch (e) {
        errors.push(`图${i}(${e.message})`);
      }
      await sleep(MEDIA_GAP_MS);
    }

    if (!videoCount && !imageCount && errors.length) {
      throw new Error(errors.join('; '));
    }

    return {
      errors,
      isVideo: hasVideo,
      imageCount,
      videoCount,
      count: imageCount + videoCount,
      totalBytes,
      groupLabel,
      authorDir: authorDir || '',
      noteDir: authorDir || '',
      skipped: false,
    };
  }

  /**
   * 抓取一篇笔记的全部媒体字节并组装文件条目(保留给需要时复用)。
   */
  async function collectNoteFiles(note) {
    const date = fmtYMD(note.time || Date.now()); // 发布日期,缺失时用当天
    const title = sanitizeFilename(note.title || note.noteId);
    const author = sanitizeFilename(note.author || '未知博主');
    const errors = [];

    // 1) 抓取图片字节(优先经 background 抓取;webp/avif 自动转码为 jpg,保证双击可打开)
    const imgEntries = [];
    let i = 0;
    for (const img of note.images) {
      if (state.cancelled) break;
      i += 1;
      try {
        const { data, contentType } = await fetchImageBytes(img.url);
        const file = await toOpenableImage(data, contentType);
        const name = note.video && i === 1 ? `cover.${file.ext}` : `${pad2(i)}.${file.ext}`;
        imgEntries.push({ path: name, data: file.data });
      } catch (e) {
        errors.push(`图${i}(${e.message})`);
      }
      await sleep(MEDIA_GAP_MS);
    }

    // 2) 抓取视频字节(视频笔记)
    let videoEntry = null;
    if (note.video && !state.cancelled) {
      try {
        videoEntry = { path: 'video.mp4', data: (await fetchBytes(note.video.url)).data };
      } catch (e) {
        errors.push(`视频(${e.message})`);
      }
    }

    if (state.cancelled) {
      return { files: [], errors, totalBytes: 0, title, date, author };
    }

    // 3) 组装 zip 条目:markdown 引用 images/ 与 video.mp4 的实际文件名
    const files = [
      { name: `${title}.md`, data: new TextEncoder().encode(buildMarkdown(note, imgEntries, videoEntry)) },
      ...imgEntries.map((e) => ({ name: `images/${e.path}`, data: e.data })),
    ];
    if (videoEntry) files.push({ name: videoEntry.path, data: videoEntry.data });

    const totalBytes = files.reduce((sum, f) => sum + f.data.length, 0);
    return { files, errors, totalBytes, title, date, author };
  }

  /**
   * 打包并下载一篇笔记:xiaohongshu-标题-日期.zip(内含 markdown + images/ + video.mp4)。
   * @param {object} note fetchNoteData 的返回值
   * @param {number|null} index 批量下载时的序号;单篇下载传 null
   * @returns {Promise<{errors: string[], downloadId: number|null}>} 失败项列表与下载任务 ID
   */
  async function downloadNote(note, index) {
    const collected = await collectNoteFiles(note);
    if (state.cancelled || !collected.files.length) {
      return { errors: collected.errors, downloadId: null };
    }
    const zipName = `xiaohongshu-${collected.title}-${collected.date}.zip`;
    const prefix = index ? `${pad3(index)}_` : '';
    const savePath = `${ROOT_DIR}/${collected.author}/${prefix}${zipName}`;

    let downloadId = null;
    try {
      downloadId = await saveZip(XhsZip.buildZip(collected.files), savePath);
    } catch (e) {
      collected.errors.push(`zip 保存(${e.message})`);
    }
    return { errors: collected.errors, downloadId };
  }

  // ---------- 收集博主全部笔记(带 xsec_token) ----------

  /** 按 noteId 去重 */
  function dedupeById(items) {
    const seen = new Set();
    return items.filter((it) => {
      if (seen.has(it.noteId)) return false;
      seen.add(it.noteId);
      return true;
    });
  }

  /** 从笔记卡片向上找到真正可滚动的容器(部分页面滚动发生在内部 div 上) */
  function findScrollContainer() {
    let el = document.querySelector(NOTE_LINK_SELECTOR);
    while (el && el !== document.documentElement) {
      const st = getComputedStyle(el);
      if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 10) return el;
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  /**
   * 自动滚动页面到底,通过 main.js 从页面 state 读取已加载的笔记(含 xsec_token)。
   * @returns {Promise<Array<{noteId, xsecToken, title}>>}
   */
  async function collectProfileNotes() {
    const initial = await callMainWorld('profile-notes');
    if (!initial) {
      throw new Error('无法读取页面笔记列表(需要 Chrome 111+,或页面未加载完成,请刷新后重试)');
    }
    const container = findScrollContainer();
    let items = dedupeById(initial);
    let last = items.length;
    let stale = 0;
    while (stale < STALE_ROUNDS_LIMIT && !state.cancelled) {
      container.scrollTop = container.scrollHeight;
      window.scrollTo(0, document.documentElement.scrollHeight);
      await sleep(SCROLL_WAIT_MS);
      const next = await callMainWorld('profile-notes');
      if (next) items = dedupeById(next);
      setStatus(`正在滚动收集笔记… 已发现 ${items.length} 篇`);
      if (items.length === last) stale += 1;
      else {
        stale = 0;
        last = items.length;
      }
    }
    container.scrollTop = 0; // 滚回顶部,减少对页面的扰动
    window.scrollTo(0, 0);
    return items;
  }

  /** 用 noteId + xsec_token 构造可访问的笔记页地址 */
  function buildNoteUrl(item) {
    return `${location.origin}/explore/${item.noteId}?xsec_token=${encodeURIComponent(item.xsecToken)}&xsec_source=pc_user`;
  }

  // ---------- UI ----------

  function ensureUI() {
    if (ui.root) return;
    const root = document.createElement('div');
    root.id = 'xhs-dl-root';
    root.innerHTML = `
      <div class="xhs-dl-panel" hidden>
        <div class="xhs-dl-panel-head">
          <span class="xhs-dl-panel-title">小红书笔记下载</span>
          <button class="xhs-dl-close" title="隐藏面板">×</button>
        </div>
        <div class="xhs-dl-status">准备中…</div>
        <div class="xhs-dl-progress" hidden><div class="xhs-dl-progress-inner"></div></div>
        <div class="xhs-dl-log"></div>
        <div class="xhs-dl-path" hidden></div>
        <div class="xhs-dl-actions">
          <button class="xhs-dl-open" hidden>📂 打开目录</button>
          <button class="xhs-dl-cancel">取消下载</button>
        </div>
      </div>
      <div class="xhs-dl-fab-bar">
        <button class="xhs-dl-btn-secondary xhs-dl-clear" hidden>清空已选</button>
        <button class="xhs-dl-btn" hidden>下载</button>
      </div>
    `;
    (document.body || document.documentElement).appendChild(root);

    ui.root = root;
    ui.fabBar = root.querySelector('.xhs-dl-fab-bar');
    ui.panel = root.querySelector('.xhs-dl-panel');
    ui.title = root.querySelector('.xhs-dl-panel-title');
    ui.status = root.querySelector('.xhs-dl-status');
    ui.progress = root.querySelector('.xhs-dl-progress');
    ui.bar = root.querySelector('.xhs-dl-progress-inner');
    ui.log = root.querySelector('.xhs-dl-log');
    ui.path = root.querySelector('.xhs-dl-path');
    ui.open = root.querySelector('.xhs-dl-open');
    ui.cancel = root.querySelector('.xhs-dl-cancel');
    ui.clearBtn = root.querySelector('.xhs-dl-clear');
    ui.btn = root.querySelector('.xhs-dl-btn');

    root.querySelector('.xhs-dl-close').addEventListener('click', () => {
      ui.panel.hidden = true; // 仅隐藏面板,不中断进行中的任务
    });
    ui.open.addEventListener('click', async () => {
      if (!state.savedDir && state.openId === null) return;
      ui.open.disabled = true;
      try {
        if (state.savedDir) {
          const res = await chrome.runtime.sendMessage({ type: 'open-local-dir', dir: state.savedDir });
          if (res && res.ok) {
            setStatus('已在资源管理器中打开目录 ✓');
            return;
          }
          throw new Error((res && res.error) || '打开共享目录失败');
        }
        const res = await chrome.runtime.sendMessage({ type: 'show-in-folder', downloadId: state.openId });
        if (res && res.ok) {
          setStatus('已在系统文件管理器中定位文件 ✓');
          return;
        }
        throw new Error((res && res.error) || '打开目录失败');
      } catch (e) {
        setStatus(`❌ 打开目录失败:${e.message}`);
        log(e.message, 'err');
      } finally {
        ui.open.disabled = false;
      }
    });
    ui.cancel.addEventListener('click', () => {
      if (state.running) {
        state.cancelled = true;
        ui.cancel.disabled = true;
        ui.cancel.textContent = '正在取消…';
      } else {
        ui.panel.hidden = true;
      }
    });
    ui.clearBtn.addEventListener('click', () => {
      if (state.running) return;
      state.selectedNotes.clear();
      syncSelectionUI();
      refreshButton();
    });
    ui.btn.addEventListener('click', () => {
      const type = getPageType();
      if (type === 'profile') {
        if (state.selectedNotes.size > 0) runSelectedDownload();
        else runBatchDownload();
      } else if (type === 'note') {
        runSingleDownload();
      }
    });
  }

  /**
   * 在笔记页「关注」按钮旁注入内联下载按钮。
   * 注意:页面 DOM 里可能同时存在一份隐藏的备用布局(display:none 的 .author 副本),
   * 必须挑「可见」的关注按钮作锚点,否则按钮会被藏进不可见容器里。
   * 页面是 React 渲染,重渲染可能移除按钮,由轮询定时器持续补挂。
   * @returns {boolean} 内联按钮当前是否存在于页面
   */
  function ensureInlineButton() {
    if (getPageType() !== 'note') return false;
    const anchor = [...document.querySelectorAll('.note-detail-follow-btn')].find(isVisible);
    let btn = document.querySelector('.xhs-dl-inline-btn');
    if (btn && anchor && btn.previousElementSibling !== anchor) {
      btn.remove(); // 挂在了隐藏副本旁,摘下来重新挂到可见锚点
      btn = null;
    }
    if (btn) {
      syncInlineButton();
      return true;
    }
    if (!anchor || !anchor.parentElement) {
      syncInlineButton();
      return false;
    }
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xhs-dl-inline-btn';
    btn.title = '下载这篇笔记(图片/视频 + markdown,打包为 zip)';
    btn.addEventListener('click', () => runSingleDownload());
    anchor.insertAdjacentElement('afterend', btn);
    syncInlineButton();
    return true;
  }

  /** 同步内联按钮的文案与禁用状态 */
  function syncInlineButton() {
    const btn = document.querySelector('.xhs-dl-inline-btn');
    if (!btn) return;
    btn.disabled = state.running;
    btn.textContent = state.running ? '保存中…' : '⬇ 保存素材';
  }

  function refreshButton() {
    const type = getPageType();
    // 以「内联按钮真实可见」为准:若它被藏进隐藏布局,浮动按钮兜底显示,避免两者都不可见
    const hasInline = type === 'note' && isVisible(document.querySelector('.xhs-dl-inline-btn'));
    syncInlineButton();
    if (!type || (hasInline && !state.running)) {
      // 非笔记/主页页面,或笔记页已有可见内联按钮时,隐藏右下角浮动按钮
      ui.btn.hidden = true;
      ui.clearBtn.hidden = true;
      return;
    }
    ui.btn.hidden = false;
    ui.btn.disabled = state.running;
    const selCount = state.selectedNotes.size;
    if (type === 'profile') {
      ui.btn.textContent = selCount > 0 ? `⬇ 保存已选素材 (${selCount}) → 共享目录` : '⬇ 保存全部素材 → 共享目录';
      ui.clearBtn.hidden = selCount === 0 || state.running;
      ui.clearBtn.disabled = state.running;
    } else {
      ui.btn.textContent = state.running ? '保存中…' : '⬇ 保存素材 → 共享目录';
      ui.clearBtn.hidden = true;
    }
  }

  function resetPanel(title) {
    ui.panel.hidden = false;
    ui.title.textContent = title;
    ui.status.textContent = '准备中…';
    ui.progress.hidden = true;
    ui.bar.style.width = '0%';
    ui.log.innerHTML = '';
    ui.path.hidden = true;
    ui.path.textContent = '';
    ui.open.hidden = true;
    ui.cancel.hidden = false;
    state.openId = null;
    state.savedDir = '';
    ui.cancel.disabled = false;
    ui.cancel.textContent = '取消下载';
  }

  function setStatus(text) {
    ui.status.textContent = text;
  }

  function setProgress(cur, total) {
    if (!total) {
      ui.progress.hidden = true;
      return;
    }
    ui.progress.hidden = false;
    ui.bar.style.width = `${Math.round((cur / total) * 100)}%`;
  }

  function log(msg, cls = '') {
    const div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = msg;
    ui.log.appendChild(div);
    while (ui.log.childElementCount > LOG_MAX_LINES) ui.log.removeChild(ui.log.firstChild);
    ui.log.scrollTop = ui.log.scrollHeight;
  }

  /**
   * 收尾:下载成功后主按钮直接变为「📂 打开目录」(点它打开 Finder/资源管理器,
   * 面板通过右上角 × 关闭);失败等无 downloadId 的场景保留「完成」按钮用于关闭。
   */
  function markDone(downloadId = null, savedDir = '') {
    if (savedDir || downloadId !== null) {
      state.openId = downloadId;
      state.savedDir = savedDir || '';
      ui.open.hidden = false;
      ui.cancel.hidden = true;
    } else {
      ui.cancel.hidden = false;
      ui.cancel.disabled = false;
      ui.cancel.textContent = '完成 ✓(点击关闭)';
    }
  }

  /** 取路径的目录部分(兼容 macOS 的 / 与 Windows 的 \ 分隔符) */
  function dirname(p) {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return i > 0 ? p.slice(0, i) : p;
  }

  /** 向 background 查询下载任务的最终保存路径,带重试(刚创建时路径可能尚未落定) */
  async function queryDownloadPath(downloadId) {
    for (let i = 0; i < 5; i += 1) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'query-path', downloadId });
        if (res && res.ok && res.path) return res.path;
      } catch (_) {
        // 网络或 SW 唤醒延迟,重试
      }
      await sleep(300);
    }
    return null;
  }

  function showPath(text) {
    ui.path.hidden = false;
    ui.path.textContent = text;
  }

  // ---------- 博主主页:每篇笔记选框 & 每排选框 ----------

  let syncFrameId = null;

  /** 定期从页面 state 同步当前已加载的笔记列表(补全 xsecToken 与 title) */
  async function syncProfileNotesCache(force = false) {
    if (getPageType() !== 'profile') return;
    const now = Date.now();
    if (!force && now - state.lastProfileSyncAt < 1200) return;
    state.lastProfileSyncAt = now;
    const list = await callMainWorld('profile-notes');
    if (!Array.isArray(list) || !list.length) return;
    state.profileNotesList = list;
    for (const it of list) {
      if (!it || !it.noteId) continue;
      state.profileNotesMap.set(it.noteId, it);
      // 如果该笔记已被勾选但此前缺 token/title,顺手补齐
      const sel = state.selectedNotes.get(it.noteId);
      if (sel) {
        if (!sel.xsecToken && it.xsecToken) sel.xsecToken = it.xsecToken;
        if (!sel.title && it.title) sel.title = it.title;
      }
    }
  }

  /** 从一张笔记卡片 DOM 中提取 noteId / xsecToken / title */
  function resolveCardMeta(card) {
    let noteId = '';
    let xsecToken = '';
    let title = '';

    // 小红书卡片里通常有两个 <a>:一个隐藏的裸 /explore/id(无 token),一个可见的 a.cover(带 xsec_token)
    // 必须遍历所有 <a>,优先取带 xsec_token 的那一条,不能遇到第一个无 token 链接就提前 break
    const links = card.querySelectorAll('a[href]');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const id = extractNoteId(href);
      if (!id) continue;
      if (!noteId) noteId = id;
      const mTok = href.match(/[?&]xsec_token=([^&]+)/);
      if (mTok) {
        noteId = id;
        try {
          xsecToken = decodeURIComponent(mTok[1]);
        } catch (_) {
          xsecToken = mTok[1];
        }
        break;
      }
    }

    if (!noteId) {
      const idxAttr = card.getAttribute('data-index');
      if (idxAttr !== null && idxAttr !== '') {
        const idx = Number(idxAttr);
        if (Number.isInteger(idx) && state.profileNotesList[idx]) {
          noteId = state.profileNotesList[idx].noteId || '';
        }
      }
    }

    const titleEl = card.querySelector('.title, .footer .title, a.title, span.title');
    if (titleEl) title = (titleEl.textContent || '').trim();

    const cached = noteId ? state.profileNotesMap.get(noteId) : null;
    return {
      noteId,
      xsecToken: xsecToken || (cached && cached.xsecToken) || '',
      title: title || (cached && cached.title) || '',
    };
  }

  /** 获取当前博主主页中所有可见的笔记卡片元素 */
  function getVisibleNoteCards() {
    let cards = [...document.querySelectorAll('section.note-item')];
    if (!cards.length) {
      // 兜底:查找包含笔记链接的卡片容器
      const seen = new Set();
      document.querySelectorAll('a[href*="/explore/"], a[href*="/user/profile/"]').forEach((a) => {
        if (!extractNoteId(a.getAttribute('href') || '')) return;
        const container = a.closest('section, article, [data-index]') || a.parentElement;
        if (container && !seen.has(container)) {
          seen.add(container);
          cards.push(container);
        }
      });
    }
    return cards.filter((c) => {
      const rect = c.getBoundingClientRect();
      return rect.width >= 60 && rect.height >= 60;
    });
  }

  /** 将所有可见卡片按视觉位置分组为「一排一排」(适配瀑布流/网格布局) */
  function groupCardsIntoRows(cardInfos) {
    const sorted = [...cardInfos].sort((a, b) => a.relTop - b.relTop || a.relLeft - b.relLeft);
    const rows = [];
    for (const info of sorted) {
      let targetRow = null;
      for (const row of rows) {
        if (Math.abs(info.relTop - row.top) <= ROW_TOP_TOLERANCE_PX) {
          targetRow = row;
          break;
        }
      }
      if (!targetRow) {
        targetRow = { top: info.relTop, minLeft: info.relLeft, items: [] };
        rows.push(targetRow);
      }
      targetRow.items.push(info);
      if (info.relLeft < targetRow.minLeft) targetRow.minLeft = info.relLeft;
      if (info.relTop < targetRow.top) targetRow.top = info.relTop;
    }
    rows.sort((a, b) => a.top - b.top);
    rows.forEach((row) => row.items.sort((a, b) => a.relLeft - b.relLeft));
    return rows;
  }

  /** 切换单篇笔记勾选状态 */
  function toggleNoteSelection(meta) {
    if (!meta || !meta.noteId || state.running) return;
    if (state.selectedNotes.has(meta.noteId)) {
      state.selectedNotes.delete(meta.noteId);
    } else {
      const cached = state.profileNotesMap.get(meta.noteId);
      state.selectedNotes.set(meta.noteId, {
        noteId: meta.noteId,
        xsecToken: meta.xsecToken || (cached && cached.xsecToken) || '',
        title: meta.title || (cached && cached.title) || '',
      });
    }
    syncSelectionUI();
    refreshButton();
  }

  /** 切换整排笔记勾选状态(未全选则全选本排,已全选则取消本排) */
  function toggleRowSelection(rowItems) {
    if (state.running || !rowItems.length) return;
    const allSelected = rowItems.every((it) => state.selectedNotes.has(it.meta.noteId));
    for (const it of rowItems) {
      const { meta } = it;
      if (!meta.noteId) continue;
      if (allSelected) {
        state.selectedNotes.delete(meta.noteId);
      } else {
        const cached = state.profileNotesMap.get(meta.noteId);
        state.selectedNotes.set(meta.noteId, {
          noteId: meta.noteId,
          xsecToken: meta.xsecToken || (cached && cached.xsecToken) || '',
          title: meta.title || (cached && cached.title) || '',
        });
      }
    }
    syncSelectionUI();
    refreshButton();
  }

  /** 清理非博主主页时残留的排选框层 */
  function cleanupRowLayers() {
    document.querySelectorAll('.xhs-dl-row-layer').forEach((el) => el.remove());
  }

  /** 扫描博主主页卡片,渲染每篇选框 + 每排左侧选框 + 已下徽章 */
  function syncSelectionUI() {
    if (getPageType() !== 'profile') {
      if (!state.running) cleanupRowLayers();
      return;
    }

    const cards = getVisibleNoteCards();
    if (!cards.length) {
      cleanupRowLayers();
      return;
    }

    const scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;

    const cardInfos = [];
    for (const card of cards) {
      const meta = resolveCardMeta(card);
      if (!meta.noteId) continue;

      if (getComputedStyle(card).position === 'static') {
        card.style.position = 'relative';
      }
      card.dataset.xhsDlNoteId = meta.noteId;

      const checked = state.selectedNotes.has(meta.noteId);
      const done = state.downloadedIds.has(meta.noteId);

      // 1) 每篇卡片左上角选框
      let chk = card.querySelector(':scope > .xhs-dl-card-check');
      if (!chk) {
        chk = document.createElement('button');
        chk.type = 'button';
        chk.className = 'xhs-dl-card-check';
        chk.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          toggleNoteSelection(resolveCardMeta(card));
        });
        card.appendChild(chk);
      }
      chk.classList.toggle('is-checked', checked);
      chk.title = checked ? '取消勾选此笔记' : '勾选此笔记以批量下载';
      card.classList.toggle('xhs-dl-card-selected', checked);

      // 2) 已下载徽章
      let badge = card.querySelector(':scope > .xhs-dl-card-done');
      if (done) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'xhs-dl-card-done';
          badge.textContent = '✓ 已下';
          card.appendChild(badge);
        }
      } else if (badge) {
        badge.remove();
      }

      const rect = card.getBoundingClientRect();
      cardInfos.push({
        card,
        meta,
        relTop: rect.top + scrollY,
        relLeft: rect.left + scrollX,
        viewLeft: rect.left,
      });
    }

    // 3) 每排左侧的「排选框」(挂在 document.body 上,避免被 feeds-container 的 overflow:hidden 裁切)
    let layer = document.querySelector('body > .xhs-dl-row-layer');
    if (!layer) {
      cleanupRowLayers();
      layer = document.createElement('div');
      layer.className = 'xhs-dl-row-layer';
      document.body.appendChild(layer);
    }

    const rows = groupCardsIntoRows(cardInfos);
    // 计算本轮排选框渲染签名:如果排位和选中状态都没变化,不重建 DOM,防止吞掉用户正在进行的点击
    const rowSpecs = rows.map((row, idx) => {
      const totalInRow = row.items.length;
      const checkedInRow = row.items.filter((it) => state.selectedNotes.has(it.meta.noteId)).length;
      const leftmost = row.items[0];
      const hasLeftSpace = leftmost && leftmost.viewLeft >= 68;
      const leftPx = hasLeftSpace ? Math.round(row.minLeft - 62) : Math.round(row.minLeft + 2);
      const topPx = hasLeftSpace ? Math.round(row.top + 8) : Math.round(row.top - 22);
      return { row, idx, totalInRow, checkedInRow, leftPx, topPx };
    });
    const sig = rowSpecs
      .map((s) => `${s.idx}:${s.totalInRow}:${s.checkedInRow}:${s.leftPx}:${s.topPx}`)
      .join('|');
    if (layer.dataset.sig === sig) return;
    layer.dataset.sig = sig;

    layer.innerHTML = '';
    rowSpecs.forEach(({ row, idx, totalInRow, checkedInRow, leftPx, topPx }) => {
      const allChecked = totalInRow > 0 && checkedInRow === totalInRow;
      const partial = checkedInRow > 0 && checkedInRow < totalInRow;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'xhs-dl-row-check';
      if (allChecked) btn.classList.add('is-checked');
      else if (partial) btn.classList.add('is-partial');

      const rowNum = idx + 1;
      const symbol = allChecked ? '✓' : partial ? '−' : '☐';
      btn.textContent = `${symbol} 排${rowNum}`;
      btn.title = `第 ${rowNum} 排(共 ${totalInRow} 篇，已选 ${checkedInRow} 篇) - 点击整排勾选/取消`;

      btn.style.left = `${leftPx}px`;
      btn.style.top = `${topPx}px`;

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleRowSelection(row.items);
      });
      layer.appendChild(btn);
    });
  }

  function scheduleSelectionSync() {
    if (syncFrameId !== null) return;
    syncFrameId = requestAnimationFrame(() => {
      syncFrameId = null;
      syncSelectionUI();
    });
  }

  // ---------- 防风控笔记获取:优先点击页面卡片读内存,找不到卡片再兜底 fetch ----------

  /** 检测当前页面是否弹出了小红书风控/滑块验证框 */
  function hasCaptchaOverlay() {
    if (/\/captcha|\/verify/i.test(location.href)) return true;
    const text = document.body ? document.body.innerText.slice(0, 600) : '';
    return /安全验证|滑块验证|请完成验证|访问频繁/.test(text);
  }

  /** 查找当前 DOM 中对应 noteId 的可见可点击封面元素(严禁点到隐藏的裸 /explore/ <a> 标签!) */
  function findCardClickTarget(noteId) {
    let card = document.querySelector(`[data-xhs-dl-note-id="${CSS.escape(noteId)}"]`);
    if (!card) {
      const link = document.querySelector(
        `a[href*="/explore/${noteId}"], a[href*="/${noteId}?"], a[href$="/${noteId}"]`
      );
      if (link) card = link.closest('section.note-item') || link.parentElement;
    }
    if (!card) return null;

    // 按优先级依次找【真实可见】的点击元素,绝不点 display:none 的隐藏 SEO <a>(那会无 token 整页跳转导致"暂时无法浏览")
    const candidates = [
      () => [...card.querySelectorAll('a.cover')].find(isVisible),
      () => [...card.querySelectorAll('a[href*="xsec_token"]')].find(isVisible),
      () => [...card.querySelectorAll('.cover img, a.cover img, img')].find((el) => isVisible(el) && el.getBoundingClientRect().width >= 60),
      () => [...card.querySelectorAll('.footer .title, a.title, .title')].find(isVisible),
    ];
    for (const getEl of candidates) {
      const el = getEl();
      if (el) return el;
    }
    return null;
  }

  /** 尝试关闭小红书笔记详情弹窗,优雅返回博主主页 */
  async function closeNoteModal() {
    const closeSelectors = [
      '.close-circle',
      '.close-box',
      '.note-detail-mask .close',
      '[class*="close-mask"]',
      'div[class*="close"][role="button"]',
    ];
    for (const sel of closeSelectors) {
      const el = [...document.querySelectorAll(sel)].find(isVisible);
      if (el) {
        el.click();
        break;
      }
    }
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      const stillOpen = isVisible(document.querySelector('#noteContainer, .note-detail-mask'));
      if (!stillOpen && getPageType() === 'profile') return;
      await sleep(120);
    }
    // 兜底:派发 Escape 键
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    await sleep(300);
    if (getPageType() !== 'profile' && state.profilePath) {
      history.back();
      await sleep(450);
    }
  }

  /**
   * 模拟真人点击当前页卡片打开小红书弹窗,从内存读取完整笔记数据后立即关闭弹窗。
   * 优势:100% 走小红书官方前端,无 SSR HTML 解析问题,显著降低风控概率。
   */
  async function acquireNoteByClick(item) {
    const target = findCardClickTarget(item.noteId);
    if (!target) return null;

    target.scrollIntoView({ behavior: 'instant', block: 'center' });
    await sleep(180);
    target.click();

    const deadline = Date.now() + MODAL_WAIT_TIMEOUT_MS;
    let rawNote = null;
    try {
      while (Date.now() < deadline && !state.cancelled) {
        if (hasCaptchaOverlay()) {
          const err = new Error('触发小红书安全验证/滑块，请手动完成验证后再继续');
          err.isRiskControl = true;
          throw err;
        }
        rawNote = await callMainWorld('current-note', { noteId: item.noteId, strict: true });
        if (rawNote) break;
        await sleep(250);
      }
    } finally {
      await closeNoteModal();
    }

    if (!rawNote) return null;
    const noteUrl = item.xsecToken ? buildNoteUrl(item) : `${location.origin}/explore/${item.noteId}`;
    return normalizeNote(rawNote, noteUrl);
  }

  /** 获取单篇笔记数据的统一入口:内存缓存 → 点击卡片原生弹窗 → 兜底 fetch HTML */
  async function acquireNoteData(item) {
    // 1) 内存里已有该笔记详情(0 请求)
    const cachedNote = await callMainWorld('current-note', { noteId: item.noteId, strict: true });
    if (cachedNote) {
      const noteUrl = item.xsecToken ? buildNoteUrl(item) : `${location.origin}/explore/${item.noteId}`;
      return normalizeNote(cachedNote, noteUrl);
    }

    // 2) 优先点击当前页面上的笔记卡片打开原生弹窗读内存(最稳、最像真人)
    const clickedNote = await acquireNoteByClick(item);
    if (clickedNote) return clickedNote;

    // 3) 兜底:卡片不在当前 DOM 时走 fetch(需要 xsecToken)
    if (!item.xsecToken) {
      const cachedMeta = state.profileNotesMap.get(item.noteId);
      if (cachedMeta && cachedMeta.xsecToken) item.xsecToken = cachedMeta.xsecToken;
    }
    if (!item.xsecToken) {
      throw new Error('卡片已不在当前屏幕且缺少 xsec_token，请滚动到该笔记附近后再试');
    }
    return fetchNoteData(buildNoteUrl(item));
  }

  // ---------- 主流程 ----------

  /** 下载当前打开的单篇笔记(仅保存图片文件夹到共享目录,不要文案和压缩包) */
  async function runSingleDownload() {
    if (state.running) return;
    state.running = true;
    state.cancelled = false;
    resetPanel('保存当前笔记图片');
    refreshButton();
    let savedDir = '';
    try {
      setStatus('正在检查共享目录连接…');
      await ensureLocalSaverReady();
      setStatus('正在获取完整原图列表…');
      const currentNoteId = extractNoteId(location.href);
      // 最多等待 1.5 秒让完整多图详情(/api/sns/web/v1/feed)就绪,避免拿到仅有 1 张缩略封面的占位数据
      let stateNote = null;
      for (let retry = 0; retry < 6; retry += 1) {
        stateNote = await callMainWorld('current-note', {
          noteId: currentNoteId || '',
          strict: Boolean(currentNoteId),
          allowPartial: false,
        });
        if (stateNote) break;
        await sleep(250);
      }
      const note = stateNote ? normalizeNote(stateNote, location.href) : await fetchNoteData(location.href);
      log(
        note.video
          ? `《${note.title || note.noteId}》 视频笔记，正在下载无水印原视频…`
          : `《${note.title || note.noteId}》 共 ${note.images.length} 张原图`
      );
      const result = await saveNoteImagesToFolder(note);
      savedDir = result.noteDir || result.authorDir || '';
      result.errors.forEach((e) => log(`⚠ ${e}`, 'warn'));
      const mb = ((result.totalBytes || 0) / (1024 * 1024)).toFixed(2);
      const grp = result.groupLabel ? `${result.groupLabel}组 · ` : '';
      const unitLabel = result.isVideo
        ? `${result.videoCount} 个原视频${result.imageCount ? ` + ${result.imageCount} 张封面` : ''}`
        : `${result.imageCount} 张原图`;
      setStatus(
        state.cancelled
          ? '已取消'
          : result.skipped
            ? '这篇笔记没有可下载的图片或视频'
            : result.errors.length
              ? `完成(${grp}已保存 ${unitLabel}，有 ${result.errors.length} 项失败)`
              : `✅ 已保存 ${grp}${unitLabel} (${mb} MB)`
      );
      if (savedDir) showPath(`已保存到:${savedDir}`);
    } catch (e) {
      setStatus(`❌ 失败:${e.message}`);
      log(e.message, 'err');
    } finally {
      state.running = false;
      markDone(null, savedDir);
      refreshButton();
    }
  }

  /**
   * 批量下载给定的笔记列表:仅保存图片,不生成文案、不打压缩包,
   * 直接在 \\192.168.2.19\团队文件-商品-2026\小红书素材\博主参考图\<博主>\<笔记标题-日期>\ 创建文件夹。
   */
  async function downloadItemsList(items, { panelTitle }) {
    let ok = 0;
    let fail = 0;
    let totalImages = 0;
    let savedAuthorDir = '';
    resetPanel(panelTitle);
    refreshButton();
    try {
      setStatus('正在检查共享目录连接…');
      await ensureLocalSaverReady();
      log(`准备抓取 ${items.length} 篇笔记原图，直接按组编号保存到博主文件夹…`);
      setProgress(0, items.length);

      let consecutiveFails = 0;
      for (let i = 0; i < items.length; i += 1) {
        if (state.cancelled) {
          log('已取消,停止后续抓取', 'warn');
          break;
        }
        const item = items[i];
        setProgress(i, items.length);
        setStatus(`(${i + 1}/${items.length}) 正在读取《${trunc(item.title || item.noteId)}》…`);
        try {
          const note = await acquireNoteData(item);
          if (state.cancelled) break;
          consecutiveFails = 0;

          setStatus(
            note.video
              ? `(${i + 1}/${items.length}) 下载原视频《${trunc(note.title || item.title || item.noteId)}》…`
              : `(${i + 1}/${items.length}) 保存原图《${trunc(note.title || item.title || item.noteId)}》…`
          );
          const result = await saveNoteImagesToFolder(note);
          if (state.cancelled) break;
          if (result.authorDir) savedAuthorDir = result.authorDir;

          if (result.skipped) {
            state.downloadedIds.add(item.noteId);
            state.selectedNotes.delete(item.noteId);
            log(`- (${i + 1}/${items.length}) 《${trunc(note.title || item.title || item.noteId)}》无媒体，已跳过`, 'warn');
            syncSelectionUI();
          } else if (result.errors.length) {
            fail += 1;
            totalImages += result.count;
            log(
              `⚠ 《${trunc(note.title || item.title || item.noteId)}》已存 ${result.count} 项，部分失败:${result.errors.join('; ')}`,
              'warn'
            );
          } else {
            ok += 1;
            totalImages += result.count;
            state.downloadedIds.add(item.noteId);
            state.selectedNotes.delete(item.noteId);
            const mb = ((result.totalBytes || 0) / (1024 * 1024)).toFixed(2);
            const grp = result.groupLabel ? `[${result.groupLabel}组] ` : '';
            const kindText = result.isVideo
              ? `${result.videoCount} 个原视频${result.imageCount ? ` + ${result.imageCount} 张封面` : ''}`
              : `${result.imageCount} 张原图`;
            log(`✓ (${i + 1}/${items.length}) ${grp}《${trunc(note.title || item.title || item.noteId)}》(${kindText}, ${mb} MB)`, 'ok');
            syncSelectionUI();
          }
        } catch (e) {
          fail += 1;
          consecutiveFails += 1;
          log(`✗ (${i + 1}/${items.length}) ${e.message}`, 'err');
          if (e.isRiskControl) {
            log('检测到安全验证/风控拦截，已自动停止，请先过验证后再试', 'warn');
            break;
          }
          if (consecutiveFails >= CONSECUTIVE_FAIL_LIMIT) {
            log(`已连续失败 ${consecutiveFails} 篇，自动停止以避免触发更严风控`, 'warn');
            break;
          }
          if (/HTTP 4\d\d/.test(e.message)) {
            log('疑似触发限流,暂停 5 秒后继续…', 'warn');
            await sleep(5000);
          }
        }
        if (i < items.length - 1 && !state.cancelled) {
          await sleep(NOTE_FETCH_INTERVAL_MS + Math.random() * 1000);
        }
      }

      setProgress(items.length, items.length);
      setStatus(
        state.cancelled
          ? `已取消:已保存 ${ok} 篇(${totalImages} 个文件),失败 ${fail} 篇`
          : `✅ 完成:成功 ${ok} 篇(共 ${totalImages} 个文件),失败 ${fail} 篇`
      );
      if (savedAuthorDir) showPath(`保存目录:${savedAuthorDir}`);
    } catch (e) {
      setStatus(`❌ 失败:${e.message}`);
      log(e.message, 'err');
    } finally {
      state.running = false;
      markDone(null, savedAuthorDir);
      syncSelectionUI();
      refreshButton();
    }
  }

  /** 下载用户手动勾选的笔记图片(直接落盘为文件夹) */
  async function runSelectedDownload() {
    if (state.running) return;
    const items = Array.from(state.selectedNotes.values());
    if (!items.length) return;
    state.running = true;
    state.cancelled = false;
    await syncProfileNotesCache(true);
    await downloadItemsList(items, {
      panelTitle: `保存已选图片 (${items.length} 篇)`,
    });
  }

  /** 下载当前博主主页的全部笔记图片 */
  async function runBatchDownload() {
    if (state.running) return;
    state.running = true;
    state.cancelled = false;
    resetPanel('保存博主全部笔记图片');
    refreshButton();
    try {
      setStatus('正在滚动页面收集笔记…(请保持本页面在前台)');
      const items = await collectProfileNotes();
      if (state.cancelled) {
        setStatus('已取消');
        state.running = false;
        markDone(null, '');
        refreshButton();
        return;
      }
      if (!items.length) {
        setStatus('❌ 未找到笔记,请确认当前展示的是「笔记」标签页后重试');
        state.running = false;
        markDone(null, '');
        refreshButton();
        return;
      }
      await downloadItemsList(items, { panelTitle: '保存博主全部笔记图片' });
    } catch (e) {
      setStatus(`❌ 失败:${e.message}`);
      log(e.message, 'err');
      state.running = false;
      markDone(null, '');
      refreshButton();
    }
  }

  // ---------- 启动:SPA 路由监听 + UI 初始化 ----------
  let lastHref = location.href;
  function tick() {
    if (location.href !== lastHref) {
      lastHref = location.href;
    }
    if (getPageType() === 'profile') {
      const p = location.pathname;
      if (state.profilePath && state.profilePath !== p) {
        // 切换到了另一位博主主页,清空旧博主的选择状态
        state.selectedNotes.clear();
        state.profileNotesMap.clear();
        state.profileNotesList = [];
        cleanupRowLayers();
      }
      state.profilePath = p;
      syncProfileNotesCache(false);
    }
    ensureUI();
    ensureInlineButton(); // 笔记页「关注」旁的内联按钮(React 重渲染后自动补挂)
    syncSelectionUI();
    refreshButton();
  }

  document.addEventListener('scroll', scheduleSelectionSync, { capture: true, passive: true });
  window.addEventListener('resize', scheduleSelectionSync, { passive: true });
  setInterval(tick, URL_WATCH_INTERVAL_MS);
  tick();
})();
