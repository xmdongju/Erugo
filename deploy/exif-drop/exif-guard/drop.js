(function () {
  'use strict';

  var cfg = window.__DROP_CONFIG__ || { slug: 'drop', label: 'drop', origin: window.location.origin };
  var CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB resumable chunks for resilient mobile uplinks
  var MAX_CHUNK_RETRIES = 5;
  var CHUNK_TIMEOUT_MS = 180000;
  var SESSION_REUSE_MAX_MS = 90 * 60 * 1000; // Guest token TTL is 2h; reuse within 90m

  var IMAGE_EXTS = new Set([
    'jpg', 'jpeg', 'heic', 'heif', 'png', 'webp', 'tif', 'tiff',
    'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'raf', 'rw2', 'avif'
  ]);
  var VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', 'mkv', 'webm', 'avi', '3gp']);
  var BROWSER_DIM_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);

  var ua = navigator.userAgent || '';
  var isInApp = /MicroMessenger|QQ\//i.test(ua);

  // item: { id, file, status, pill, details, hint, uploadState, tusId, uploadedBytes, errorMsg }
  var items = [];
  var nextId = 1;
  var uploading = false;
  var sessionState = null; // { accessToken, maxShareSize, defaultExpiryDays, maxExpiryDays, mintedAt }
  var wakeLockSentinel = null;
  var guideAutoCollapsed = false;
  var speedSamples = [];
  var lastProgressLabel = '';

  var $ = function (id) { return document.getElementById(id); };

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function extOf(name) {
    var m = /\.([^.]+)$/.exec(name || '');
    return m ? m[1].toLowerCase() : '';
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function formatDate(d) {
    if (!d) return '';
    var dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return String(d);
    var p = function (n) { return n < 10 ? '0' + n : String(n); };
    return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate()) +
      ' ' + p(dt.getHours()) + ':' + p(dt.getMinutes());
  }

  function formatSpeed(bps) {
    if (!Number.isFinite(bps) || bps <= 0) return '';
    if (bps < 1024) return Math.round(bps) + ' B/s';
    if (bps < 1024 * 1024) return (bps / 1024).toFixed(1) + ' KB/s';
    return (bps / (1024 * 1024)).toFixed(2) + ' MB/s';
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    var s = Math.ceil(seconds);
    if (s < 60) return '剩余约 ' + s + ' 秒';
    var m = Math.floor(s / 60);
    var rem = s % 60;
    if (m < 60) return '剩余约 ' + m + ' 分' + (rem > 0 ? ' ' + rem + ' 秒' : '');
    var h = Math.floor(m / 60);
    return '剩余约 ' + h + ' 小时 ' + (m % 60) + ' 分';
  }

  function computeSpeedAndEta(loadedBytes, totalBytes) {
    var now = Date.now();
    speedSamples.push({ t: now, b: loadedBytes });
    while (speedSamples.length > 2 && (now - speedSamples[0].t) > 3500) {
      speedSamples.shift();
    }
    if (speedSamples.length < 2) return { speedText: '', etaText: '' };
    var first = speedSamples[0];
    var dt = (now - first.t) / 1000;
    var db = loadedBytes - first.b;
    if (dt < 0.35 || db <= 0) return { speedText: '', etaText: '' };
    var bps = db / dt;
    var speedText = formatSpeed(bps);
    var etaText = (dt >= 0.7 && totalBytes > loadedBytes) ? formatEta((totalBytes - loadedBytes) / bps) : '';
    return { speedText: speedText, etaText: etaText };
  }

  function cleanCamera(make, model) {
    var m1 = (make || '').trim();
    var m2 = (model || '').trim();
    if (!m1 && !m2) return '';
    if (!m1) return m2;
    if (!m2) return m1;
    if (m2.toLowerCase().indexOf(m1.toLowerCase()) === 0) return m2;
    return m1 + ' ' + m2;
  }

  function utf8ToBase64(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function makeUuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function withTimeout(promise, ms, fallbackVal) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) {
          settled = true;
          resolve(fallbackVal);
        }
      }, ms);
      Promise.resolve(promise).then(function (val) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      }).catch(function () {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallbackVal);
        }
      });
    });
  }

  function readBrowserDimensions(file) {
    return withTimeout(new Promise(function (resolve) {
      var ext = extOf(file.name);
      if (!BROWSER_DIM_EXTS.has(ext) && !(file.type && /^image\/(jpeg|png|webp|gif|avif)/i.test(file.type))) {
        resolve(null);
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      var done = function (v) { URL.revokeObjectURL(url); resolve(v); };
      img.onload = function () { done({ w: img.naturalWidth || 0, h: img.naturalHeight || 0 }); };
      img.onerror = function () { done(null); };
      img.src = url;
    }), 5000, null);
  }

  async function inspectFile(file) {
    var ext = extOf(file.name);
    var mime = (file.type || '').toLowerCase();
    var sizeStr = formatSize(file.size);

    if (VIDEO_EXTS.has(ext) || mime.indexOf('video/') === 0) {
      return {
        status: 'media',
        pill: '🎬 视频原文件',
        details: [ext ? ext.toUpperCase() : 'VIDEO', sizeStr, '原字节分片直传，不压缩'],
        hint: ''
      };
    }

    if (!IMAGE_EXTS.has(ext) && mime.indexOf('image/') !== 0) {
      return {
        status: 'media',
        pill: '📄 原始文件',
        details: [ext ? ext.toUpperCase() : 'FILE', sizeStr, '原字节直传，不做修改'],
        hint: ''
      };
    }

    var meta = null;
    try {
      if (window.exifr && typeof window.exifr.parse === 'function') {
        meta = await withTimeout(window.exifr.parse(file, {
          tiff: true, ifd0: true, exif: true, gps: true,
          xmp: false, iptc: false, icc: false, jfif: false
        }), 8000, null);
      }
    } catch (e) {
      meta = null;
    }

    var camera = meta ? cleanCamera(meta.Make, meta.Model) : '';
    var shotTime = meta ? formatDate(meta.DateTimeOriginal || meta.CreateDate || meta.ModifyDate) : '';
    var hasGps = !!(
      meta &&
      typeof meta.latitude === 'number' &&
      typeof meta.longitude === 'number' &&
      !Number.isNaN(meta.latitude) &&
      !Number.isNaN(meta.longitude)
    );
    var width = meta ? (meta.ExifImageWidth || meta.ImageWidth || 0) : 0;
    var height = meta ? (meta.ExifImageHeight || meta.ImageHeight || 0) : 0;

    if (!width || !height) {
      var dims = await readBrowserDimensions(file);
      if (dims && dims.w && dims.h) {
        width = dims.w;
        height = dims.h;
      }
    }

    var hasExifCore = !!(camera || shotTime || (meta && (meta.FNumber || meta.ExposureTime || meta.ISO || meta.LensModel)));
    var details = [ext ? ext.toUpperCase() : 'IMG', sizeStr];
    if (width && height) details.push(width + '×' + height);
    if (camera) details.push(camera);
    if (shotTime) details.push(shotTime);
    if (hasGps) details.push('📍 ' + meta.latitude.toFixed(4) + ', ' + meta.longitude.toFixed(4));

    if (hasExifCore && hasGps) {
      var softHint = '';
      var maxDim = Math.max(width || 0, height || 0);
      if ((ext === 'jpg' || ext === 'jpeg') && file.size < 350 * 1024 && maxDim > 0 && maxDim <= 1600) {
        softHint = '提示：文件尺寸/体积偏小，请确认是否为原图。';
      }
      return { status: 'ok', pill: '✓ 完整 EXIF', details: details, hint: softHint };
    }

    if (hasExifCore && !hasGps) {
      return {
        status: 'warn',
        pill: '⚠ 缺少 GPS',
        details: details,
        hint: '含拍摄参数但未检测到 GPS 定位：如需定位请移除后重选，在照片图库左下角点「选项」→ 打开「位置」（原图拍照未开定位可忽略）。'
      };
    }

    return {
      status: 'error',
      pill: '⚠ 缺少 EXIF',
      details: details,
      hint: '未检测到拍摄机型、时间与定位，疑似已被压缩或经微信/QQ保存！建议移除后在 Safari 点「照片图库」→ 左下角「选项」开启「位置」并选「当前」格式，或先「存储到“文件”」再选「选取文件」。'
    };
  }

  function showError(msg) {
    var box = $('errBox');
    if (!msg) {
      box.className = 'err-box';
      box.textContent = '';
      return;
    }
    box.className = 'err-box show';
    box.textContent = msg;
  }

  function showOk(msg) {
    var box = $('okBox');
    if (!msg) {
      box.className = 'ok-box';
      box.textContent = '';
      return;
    }
    box.className = 'ok-box show';
    box.textContent = msg;
  }

  async function requestWakeLock() {
    try {
      if (navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
      }
    } catch (e) {
      wakeLockSentinel = null;
    }
  }

  function releaseWakeLock() {
    if (wakeLockSentinel) {
      try { wakeLockSentinel.release(); } catch (e) {}
      wakeLockSentinel = null;
    }
  }

  function getStats() {
    var counts = { ok: 0, warn: 0, error: 0, media: 0, checking: 0 };
    var up = { pending: 0, uploading: 0, done: 0, failed: 0 };
    var totalBytes = 0;
    var doneBytes = 0;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      counts[it.status] = (counts[it.status] || 0) + 1;
      up[it.uploadState] = (up[it.uploadState] || 0) + 1;
      totalBytes += it.file.size;
      if (it.uploadState === 'done') doneBytes += it.file.size;
    }
    return { counts: counts, up: up, totalBytes: totalBytes, doneBytes: doneBytes };
  }

  function renderDock(st) {
    var dock = $('stickyDock');
    var dockStatus = $('dockStatus');
    var dockBtn = $('dockUploadBtn');
    var partialBtn = $('dockPartialBtn');
    var emptyBtn = $('emptyBtn');
    var dockProg = $('dockProg');

    if (!items.length) {
      dock.className = 'sticky-dock';
      if (dockProg) dockProg.className = 'dock-prog';
      document.body.classList.remove('has-dock');
      if (emptyBtn) emptyBtn.style.display = '';
      return;
    }

    if (emptyBtn) emptyBtn.style.display = 'none';
    dock.className = 'sticky-dock show';
    document.body.classList.add('has-dock');

    var remaining = st.up.pending + st.up.failed + st.up.uploading;

    if (uploading) {
      dockStatus.className = 'dock-status';
      dockStatus.innerHTML =
        '<span>正在无损传输（已完成 ' + st.up.done + '/' + items.length + '）</span>' +
        '<span class="dock-badge uploading">请保持亮屏</span>';
      if (dockProg) dockProg.className = 'dock-prog show';
      dockBtn.disabled = true;
      dockBtn.textContent = '正在无损传输，请勿切回微信或锁屏…';
      partialBtn.style.display = 'none';
      return;
    }

    if (dockProg) {
      if (st.up.done > 0 || st.up.failed > 0) {
        dockProg.className = 'dock-prog show';
      } else {
        dockProg.className = 'dock-prog';
      }
      var dFill = $('dockProgFill');
      if (dFill) dFill.classList.remove('active');
    }

    if (st.counts.checking > 0) {
      dockStatus.className = 'dock-status';
      dockStatus.innerHTML =
        '<span>正在检测 EXIF（剩余 ' + st.counts.checking + ' 个）…</span>' +
        '<span class="dock-badge">尚未上传</span>';
      dockBtn.disabled = true;
      dockBtn.textContent = '正在检测照片原图信息…';
      partialBtn.style.display = 'none';
      return;
    }

    // All files uploaded to TUS, only finalization failed earlier
    if (st.up.done === items.length && sessionState) {
      dockStatus.className = 'dock-status ok';
      dockStatus.innerHTML =
        '<span>全部 ' + items.length + ' 个文件已传到服务器，还差最后一步保存</span>' +
        '<span class="dock-badge ok">待保存送达</span>';
      dockBtn.disabled = false;
      dockBtn.textContent = '✅ 立即保存并送达（无需重传）';
      partialBtn.style.display = 'none';
      return;
    }

    // Partial failure / interrupted state
    if (st.up.done > 0 && remaining > 0) {
      dockStatus.className = 'dock-status err';
      dockStatus.innerHTML =
        '<span>已传完 ' + st.up.done + ' 个，还有 ' + remaining + ' 个未完成</span>' +
        '<span class="dock-badge err">未送达</span>';
      dockBtn.disabled = false;
      dockBtn.textContent = '🔄 继续重传剩余 ' + remaining + ' 个文件';
      partialBtn.style.display = '';
      partialBtn.disabled = false;
      partialBtn.textContent = '✅ 先把已传完的 ' + st.up.done + ' 个文件直接送达';
      return;
    }

    if (st.up.failed > 0) {
      dockStatus.className = 'dock-status err';
      dockStatus.innerHTML =
        '<span>上传中断（共 ' + items.length + ' 个 · ' + formatSize(st.totalBytes) + '）</span>' +
        '<span class="dock-badge err">未送达</span>';
      dockBtn.disabled = false;
      dockBtn.textContent = '🔄 重新无损上传（' + items.length + ' 个文件）';
      partialBtn.style.display = 'none';
      return;
    }

    // Ready to upload (freshly picked)
    dockStatus.className = 'dock-status warn';
    dockStatus.innerHTML =
      '<span>已选 ' + items.length + ' 个文件（' + formatSize(st.totalBytes) + '）· 请点下方按钮发送</span>' +
      '<span class="dock-badge">尚未上传</span>';
    dockBtn.disabled = false;
    dockBtn.textContent = '⬆️ 立即无损上传（' + items.length + ' 个文件 · ' + formatSize(st.totalBytes) + '）';
    partialBtn.style.display = 'none';
  }

  function renderList() {
    var listEl = $('fileList');
    var sumEl = $('summaryBar');
    var dz = $('dropzone');
    var fi = $('fileInput');

    if (dz) dz.classList.toggle('is-disabled', uploading);
    if (fi) fi.disabled = uploading;

    var st = getStats();

    if (!items.length) {
      listEl.innerHTML = '';
      sumEl.className = 'summary-bar';
      sumEl.textContent = '';
      renderDock(st);
      return;
    }

    if (st.counts.checking > 0) {
      sumEl.className = 'summary-bar show checking';
      sumEl.textContent = '🔍 正在本地检测 EXIF（共 ' + items.length + ' 项，剩余 ' + st.counts.checking + ' 项）…';
    } else if (st.counts.error > 0) {
      sumEl.className = 'summary-bar show error';
      sumEl.textContent = '⚠ 检测到 ' + st.counts.error + ' 张照片缺少 EXIF（共 ' + items.length + ' 项），建议移除后按 Safari「选项」重选；确认无误后请点底部按钮上传。';
    } else if (st.counts.warn > 0) {
      sumEl.className = 'summary-bar show warn';
      sumEl.textContent = '⚠ ' + st.counts.warn + ' 张缺少 GPS，' + st.counts.ok + ' 张完整 EXIF（尚未上传，请点屏幕底部按钮开始上传）。';
    } else if (st.counts.ok > 0) {
      sumEl.className = 'summary-bar show ok';
      sumEl.textContent = '✓ 全部 ' + st.counts.ok + ' 张照片 EXIF 检测通过（尚未上传，请点屏幕底部紫色按钮开始上传）';
    } else {
      sumEl.className = 'summary-bar show media';
      sumEl.textContent = '✓ 已选 ' + items.length + ' 个原文件（尚未上传，请点屏幕底部紫色按钮开始上传）。';
    }

    listEl.innerHTML = items.map(function (it) {
      var upClass = '';
      var upBadge = '';
      var showItemBar = false;
      var fpct = 0;
      var fbytes = Math.min(it.file.size, it.uploadedBytes || 0);
      var fStateText = '';

      if (it.uploadState === 'done') {
        upClass = ' up-done';
        upBadge = '<span class="pill up-done">✓ 已传完</span>';
        showItemBar = true;
        fpct = 100;
        fbytes = it.file.size;
        fStateText = '100% · 已完整接收';
      } else if (it.uploadState === 'uploading') {
        fpct = it.file.size > 0 ? Math.min(99, Math.round((fbytes / it.file.size) * 100)) : 99;
        upBadge = '<span class="pill up-uploading" data-fpill="' + it.id + '">传输中 ' + fpct + '%</span>';
        showItemBar = true;
        fStateText = (fbytes >= it.file.size && it.file.size > 0)
          ? '99% · 等待服务器确认…'
          : (fpct + '% · ' + formatSize(fbytes) + ' / ' + formatSize(it.file.size));
      } else if (it.uploadState === 'failed') {
        upClass = ' up-failed';
        fpct = it.file.size > 0 ? Math.min(99, Math.round((fbytes / it.file.size) * 100)) : 0;
        upBadge = '<span class="pill up-failed">✕ 中断</span>';
        showItemBar = true;
        fStateText = '已传 ' + fpct + '%（' + formatSize(fbytes) + ' / ' + formatSize(it.file.size) + '）';
      } else if (uploading) {
        showItemBar = true;
        fpct = 0;
        fStateText = '排队等待传输…';
      }

      return (
        '<div class="file-item ' + it.status + upClass + '" data-item-id="' + it.id + '">' +
          '<div class="file-top">' +
            '<span class="file-name" title="' + escapeHtml(it.file.name) + '">' + escapeHtml(it.file.name) + '</span>' +
            '<div class="file-right">' +
              upBadge +
              '<span class="pill ' + it.status + '">' + escapeHtml(it.pill) + '</span>' +
              (uploading ? '' : '<button type="button" class="rm-btn" data-rm="' + it.id + '">移除</button>') +
            '</div>' +
          '</div>' +
          '<div class="file-meta">' + escapeHtml(it.details.join(' · ')) + '</div>' +
          '<div class="file-prog' + (showItemBar ? ' show' : '') + '">' +
            '<div class="file-prog-track"><div class="file-prog-fill" data-ffill="' + it.id + '" style="width:' + fpct + '%"></div></div>' +
            '<div class="file-prog-meta"><span data-ftext="' + it.id + '">' + escapeHtml(fStateText) + '</span><span>' + formatSize(it.file.size) + '</span></div>' +
          '</div>' +
          (it.hint ? '<div class="file-hint">' + escapeHtml(it.hint) + '</div>' : '') +
          (it.errorMsg ? '<div class="file-up-err">失败原因：' + escapeHtml(it.errorMsg) + '</div>' : '') +
        '</div>'
      );
    }).join('');

    listEl.querySelectorAll('[data-rm]').forEach(function (rmBtn) {
      rmBtn.addEventListener('click', function () {
        if (uploading) return;
        var id = Number(rmBtn.getAttribute('data-rm'));
        items = items.filter(function (x) { return x.id !== id; });
        var hasAnyUploaded = items.some(function (x) { return x.uploadState === 'done' || x.tusId; });
        if (!hasAnyUploaded) sessionState = null;
        renderList();
      });
    });

    renderDock(st);
  }

  function addFiles(fileList) {
    if (!fileList || !fileList.length || uploading) return;
    showError('');
    showOk('');

    // Auto-collapse guide once files are chosen so the list and button stay prominent on phones
    if (!guideAutoCollapsed) {
      var gb = $('guideBox');
      var gt = $('guideToggle');
      if (gb && !gb.classList.contains('collapsed')) {
        gb.classList.add('collapsed');
        if (gt) gt.textContent = '展开步骤';
      }
      guideAutoCollapsed = true;
    }

    var arr = Array.prototype.slice.call(fileList);
    var added = [];
    for (var i = 0; i < arr.length; i++) {
      var f = arr[i];
      var item = {
        id: nextId++,
        file: f,
        status: 'checking',
        pill: '检测中…',
        details: [formatSize(f.size), '正在读取 EXIF…'],
        hint: '',
        uploadState: 'pending',
        tusId: null,
        uploadedBytes: 0,
        errorMsg: ''
      };
      items.push(item);
      added.push(item);
    }
    renderList();

    // Inspect added files sequentially in background without blocking initial UI render
    (async function () {
      for (var j = 0; j < added.length; j++) {
        var cur = added[j];
        var info = await inspectFile(cur.file);
        cur.status = info.status;
        cur.pill = info.pill;
        cur.details = info.details;
        cur.hint = info.hint;
        renderList();
      }
    })();
  }

  function isFatalUploadError(err) {
    var code = err && err.httpStatus ? err.httpStatus : 0;
    return code === 401 || code === 403 || code === 413;
  }

  async function ensureSession() {
    var now = Date.now();
    if (sessionState && sessionState.accessToken && (now - sessionState.mintedAt) < SESSION_REUSE_MAX_MS) {
      return sessionState;
    }

    // If old session expired, clear stale tusIds so files restart cleanly under the new guest token
    if (sessionState) {
      sessionState = null;
      for (var i = 0; i < items.length; i++) {
        items[i].tusId = null;
        items[i].uploadedBytes = 0;
        items[i].uploadState = 'pending';
        items[i].errorMsg = '';
      }
    }

    var sessResp = await fetch('/exif-guard-api/session/' + encodeURIComponent(cfg.slug), {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'X-Requested-With': 'ErugoDrop'
      }
    });
    var sessData = await sessResp.json().catch(function () { return {}; });
    if (!sessResp.ok || !sessData.access_token) {
      var e = new Error(sessData.message || '无法建立上传会话，请刷新重试');
      e.httpStatus = sessResp.status;
      throw e;
    }

    sessionState = {
      accessToken: sessData.access_token,
      maxShareSize: Number(sessData.max_share_size || 0),
      defaultExpiryDays: Number(sessData.default_expiry_days || 7),
      maxExpiryDays: Number(sessData.max_expiry_days || 10),
      mintedAt: Date.now()
    };
    return sessionState;
  }

  function tusCreate(file, accessToken) {
    var meta = 'filename ' + utf8ToBase64(file.name) + ',filetype ' + utf8ToBase64(file.type || 'application/octet-stream');
    return fetch('/files/', {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(file.size),
        'Upload-Metadata': meta,
        'Authorization': 'Bearer ' + accessToken
      }
    }).then(async function (resp) {
      if (!resp.ok) {
        var txt = await resp.text().catch(function () { return ''; });
        var err = new Error('创建上传失败（HTTP ' + resp.status + '）：' + (txt || resp.statusText));
        err.httpStatus = resp.status;
        throw err;
      }
      var loc = resp.headers.get('Location') || '';
      var uploadId = loc.replace(/\/+$/, '').split('/').pop();
      if (!uploadId) throw new Error('服务器未返回上传 ID');
      return uploadId;
    });
  }

  function tusHeadOffset(uploadId, accessToken) {
    return fetch('/files/' + encodeURIComponent(uploadId), {
      method: 'HEAD',
      cache: 'no-store',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Authorization': 'Bearer ' + accessToken
      }
    }).then(function (resp) {
      if (resp.status === 404 || resp.status === 410) {
        return { gone: true, offset: 0 };
      }
      if (!resp.ok) {
        return { gone: false, offset: null, status: resp.status };
      }
      var off = parseInt(resp.headers.get('Upload-Offset') || '', 10);
      return { gone: false, offset: Number.isFinite(off) ? off : null };
    }).catch(function () {
      return { gone: false, offset: null };
    });
  }

  function tusPatchChunk(uploadId, chunkBlob, offset, accessToken, onChunkProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('PATCH', '/files/' + encodeURIComponent(uploadId), true);
      xhr.setRequestHeader('Tus-Resumable', '1.0.0');
      xhr.setRequestHeader('Upload-Offset', String(offset));
      xhr.setRequestHeader('Content-Type', 'application/offset+octet-stream');
      xhr.setRequestHeader('Authorization', 'Bearer ' + accessToken);
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable && onChunkProgress) {
          onChunkProgress(e.loaded);
        }
      };
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) {
          var nextOff = parseInt(xhr.getResponseHeader('Upload-Offset') || String(offset + chunkBlob.size), 10);
          resolve(nextOff);
        } else {
          var err = new Error('分片上传失败（HTTP ' + xhr.status + '）');
          err.httpStatus = xhr.status;
          reject(err);
        }
      };
      xhr.onerror = function () { reject(new Error('网络连接中断（请检查信号或避免锁屏）')); };
      xhr.ontimeout = function () { reject(new Error('单分片上传超时，请重试')); };
      xhr.timeout = CHUNK_TIMEOUT_MS;
      xhr.send(chunkBlob);
    });
  }

  async function uploadItemWithTus(item, accessToken, onItemBytes) {
    var file = item.file;
    var offset = 0;

    // Resume existing tusId via HEAD if present
    if (item.tusId) {
      var probe = await tusHeadOffset(item.tusId, accessToken);
      if (probe.gone) {
        item.tusId = null;
        item.uploadedBytes = 0;
      } else if (probe.offset !== null) {
        offset = probe.offset;
        item.uploadedBytes = offset;
        onItemBytes(offset);
        if (offset >= file.size) {
          return item.tusId;
        }
      }
    }

    if (!item.tusId) {
      item.tusId = await tusCreate(file, accessToken);
      offset = 0;
    }

    if (file.size === 0) {
      item.uploadedBytes = 0;
      onItemBytes(0);
      return item.tusId;
    }

    var recreateCount = 0;
    while (offset < file.size) {
      var end = Math.min(offset + CHUNK_SIZE, file.size);
      var slice = file.slice(offset, end);
      var lastErr = null;
      var chunkDone = false;

      for (var attempt = 0; attempt < MAX_CHUNK_RETRIES; attempt++) {
        try {
          var baseOff = offset;
          offset = await tusPatchChunk(item.tusId, slice, baseOff, accessToken, function (loaded) {
            var curBytes = Math.min(file.size, baseOff + loaded);
            item.uploadedBytes = curBytes;
            onItemBytes(curBytes);
          });
          item.uploadedBytes = offset;
          onItemBytes(offset);
          lastErr = null;
          chunkDone = true;
          break;
        } catch (err) {
          lastErr = err;
          if (isFatalUploadError(err)) throw err;

          // Wait with progressive backoff, then query server's real Upload-Offset before retrying
          await new Promise(function (r) { setTimeout(r, 1200 * (attempt + 1)); });
          var check = await tusHeadOffset(item.tusId, accessToken);
          if (check.gone) {
            if (recreateCount >= 2) throw err;
            recreateCount += 1;
            // Upload disappeared on server; recreate and restart from 0
            item.tusId = await tusCreate(file, accessToken);
            offset = 0;
            item.uploadedBytes = 0;
            onItemBytes(0);
            chunkDone = true; // break inner retry loop so outer while slices from new offset 0
            break;
          }
          if (check.offset !== null && check.offset > offset) {
            offset = check.offset;
            item.uploadedBytes = offset;
            onItemBytes(offset);
            chunkDone = true; // chunk (or partial chunk) already landed on server!
            break;
          }
        }
      }

      if (!chunkDone && lastErr) throw lastErr;
    }

    return item.tusId;
  }

  async function finalizeItems(targetItems, sess) {
    var uploadIds = [];
    var filePaths = {};
    var usedNames = {};
    var totalBytes = 0;

    for (var i = 0; i < targetItems.length; i++) {
      var it = targetItems[i];
      var f = it.file;
      totalBytes += f.size;
      uploadIds.push(it.tusId);

      var cleanName = f.name || ('photo_' + (i + 1));
      if (usedNames[cleanName]) {
        usedNames[cleanName] += 1;
        var dot = cleanName.lastIndexOf('.');
        cleanName = dot > 0
          ? cleanName.slice(0, dot) + '_' + usedNames[cleanName] + cleanName.slice(dot)
          : cleanName + '_' + usedNames[cleanName];
      } else {
        usedNames[cleanName] = 1;
      }
      filePaths[it.tusId] = cleanName;
    }

    var days = Math.max(1, Math.min(sess.defaultExpiryDays || 7, sess.maxExpiryDays || 10));
    var expDate = new Date(Date.now() + days * 86400 * 1000).toISOString().slice(0, 10);
    var noteVal = ($('noteInput').value || '').trim();
    var stamp = formatDate(new Date());
    var shareName = noteVal || ((cfg.label || cfg.slug) + ' 原图 ' + stamp);

    var finalOk = false;
    var lastMsg = '';
    for (var attempt = 0; attempt < 6; attempt++) {
      var finResp = await fetch('/api/uploads/create-share-from-uploads', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': 'Bearer ' + sess.accessToken
        },
        body: JSON.stringify({
          upload_id: makeUuid(),
          name: shareName.slice(0, 255),
          description: '通过永久原图通道 /' + cfg.slug + ' 免密上传（共 ' + targetItems.length + ' 个文件，' + formatSize(totalBytes) + '）',
          recipients: [],
          uploadIds: uploadIds,
          filePaths: filePaths,
          expiry_date: expDate,
          password: '',
          password_confirm: ''
        })
      });
      var finData = await finResp.json().catch(function () { return {}; });
      if (finResp.ok) {
        finalOk = true;
        break;
      }
      lastMsg = finData.message || ('HTTP ' + finResp.status);
      if (lastMsg.indexOf('not found or not completed') !== -1 && attempt < 5) {
        await new Promise(function (r) { setTimeout(r, 600 * Math.pow(2, attempt)); });
        continue;
      }
      break;
    }

    if (!finalOk) {
      throw new Error('收尾保存失败：' + (lastMsg || '请点底部按钮重试保存'));
    }

    return { count: targetItems.length, totalBytes: totalBytes };
  }

  function updateItemProgressDom(it) {
    var fbytes = Math.min(it.file.size, it.uploadedBytes || 0);
    var fpct = it.file.size > 0 ? Math.min(99, Math.round((fbytes / it.file.size) * 100)) : 99;
    var fill = document.querySelector('[data-ffill="' + it.id + '"]');
    if (fill) fill.style.width = fpct + '%';
    var pill = document.querySelector('[data-fpill="' + it.id + '"]');
    if (pill) pill.textContent = '传输中 ' + fpct + '%';
    var txt = document.querySelector('[data-ftext="' + it.id + '"]');
    if (txt) {
      txt.textContent = (fbytes >= it.file.size && it.file.size > 0)
        ? '99% · 等待服务器确认…'
        : (fpct + '% · ' + formatSize(fbytes) + ' / ' + formatSize(it.file.size));
    }
  }

  function setProgressBars(pct, leftText, rightText, subLeft, subRight, activeAnim) {
    var progWrap = $('progressWrap');
    var progFill = $('progressFill');
    var progLeft = $('progressLeft');
    var progRight = $('progressRight');
    var progSubLeft = $('progressSubLeft');
    var progSubRight = $('progressSubRight');

    var dockProg = $('dockProg');
    var dockFill = $('dockProgFill');
    var dockLeft = $('dockProgLeft');
    var dockRight = $('dockProgRight');

    var widthStr = Math.max(0, Math.min(100, pct)) + '%';

    if (progWrap) progWrap.className = 'progress-wrap show';
    if (progFill) {
      progFill.style.width = widthStr;
      progFill.classList.toggle('active', !!activeAnim);
    }
    if (progLeft && leftText !== null) progLeft.textContent = leftText;
    if (progRight && rightText !== null) progRight.textContent = rightText;
    if (progSubLeft && subLeft !== null) progSubLeft.textContent = subLeft;
    if (progSubRight && subRight !== null) progSubRight.textContent = subRight;

    if (dockProg) dockProg.className = 'dock-prog show';
    if (dockFill) {
      dockFill.style.width = widthStr;
      dockFill.classList.toggle('active', !!activeAnim);
    }
    if (dockLeft) {
      dockLeft.textContent = subLeft || leftText || '';
    }
    if (dockRight && rightText !== null) {
      dockRight.textContent = subRight ? (rightText + ' · ' + subRight) : rightText;
    }
  }

  function updateGlobalProgress(labelText, activeItem) {
    var totalBytes = 0;
    var loadedBytes = 0;
    for (var i = 0; i < items.length; i++) {
      totalBytes += items[i].file.size;
      loadedBytes += (items[i].uploadState === 'done') ? items[i].file.size : Math.min(items[i].file.size, items[i].uploadedBytes || 0);
    }

    if (labelText) lastProgressLabel = labelText;
    if (activeItem) updateItemProgressDom(activeItem);

    var pct = totalBytes > 0 ? Math.min(99, Math.round((loadedBytes / totalBytes) * 100)) : 99;
    var se = computeSpeedAndEta(loadedBytes, totalBytes);
    var bytesText = formatSize(loadedBytes) + ' / ' + formatSize(totalBytes);
    var rightText = pct + '%';
    var subLeft = bytesText + (se.speedText ? (' · ' + se.speedText) : '');
    var subRight = se.etaText || (loadedBytes >= totalBytes && totalBytes > 0 ? '等待服务器确认…' : '');

    setProgressBars(Math.max(2, pct), lastProgressLabel || '正在无损传输…', rightText, subLeft, subRight, true);
  }

  async function startUpload() {
    if (!items.length || uploading) return;
    var st0 = getStats();
    if (st0.counts.checking > 0) return;

    uploading = true;
    speedSamples = [];
    lastProgressLabel = '正在建立免密上传通道…';
    showError('');
    showOk('');
    renderList();
    requestWakeLock();

    setProgressBars(2, '正在建立免密上传通道…', '0%', '准备建立连接…', '', true);
    var progWrap = $('progressWrap');
    try { progWrap.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}

    try {
      var sess = await ensureSession();
      var totalBytes = items.reduce(function (s, it) { return s + it.file.size; }, 0);
      if (sess.maxShareSize && totalBytes > sess.maxShareSize) {
        throw new Error('所选文件总大小超出单次限制（' + formatSize(sess.maxShareSize) + '），请分批上传。');
      }

      // Upload only items that aren't already 'done'
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.uploadState === 'done' && it.tusId) continue;

        it.uploadState = 'uploading';
        it.errorMsg = '';
        renderList();
        updateGlobalProgress('正在传输 (' + (i + 1) + '/' + items.length + ')：' + it.file.name, it);

        try {
          await uploadItemWithTus(it, sess.accessToken, function () {
            updateGlobalProgress('正在传输 (' + (i + 1) + '/' + items.length + ')：' + it.file.name, it);
          });
          it.uploadState = 'done';
          it.uploadedBytes = it.file.size;
          it.errorMsg = '';
          renderList();
          updateGlobalProgress('已传完 (' + (i + 1) + '/' + items.length + ')：' + it.file.name, null);
        } catch (fileErr) {
          it.uploadState = 'failed';
          it.errorMsg = (fileErr && fileErr.message) ? fileErr.message : '网络中断';
          renderList();
          var doneBytesNow = items.reduce(function (s, x) { return s + (x.uploadState === 'done' ? x.file.size : Math.min(x.file.size, x.uploadedBytes || 0)); }, 0);
          var failPct = totalBytes > 0 ? Math.min(99, Math.round((doneBytesNow / totalBytes) * 100)) : 0;
          setProgressBars(failPct, '传输在 ' + it.file.name + ' 处中断', failPct + '%', formatSize(doneBytesNow) + ' / ' + formatSize(totalBytes), '可续传或先送达已完成项', false);

          var doneNow = items.filter(function (x) { return x.uploadState === 'done'; }).length;
          if (doneNow > 0) {
            throw new Error(
              '第 ' + (i + 1) + ' 个文件（' + it.file.name + '）上传中断：' + it.errorMsg +
              '。前面已传完的 ' + doneNow + ' 个文件不会丢失，你可以点下方「继续重传剩余文件」，或直接「先把已传完的送达」。'
            );
          }
          throw new Error('上传中断（' + it.file.name + '）：' + it.errorMsg);
        }
      }

      // All files are done -> finalize into Erugo Share
      setProgressBars(99, '正在封装原图批次并送达收件箱…', '99%', formatSize(totalBytes) + ' / ' + formatSize(totalBytes), '最后一步…', true);

      var res = await finalizeItems(items, sess);

      setProgressBars(100, '原图已全部送达！', '100%', formatSize(res.totalBytes) + ' / ' + formatSize(res.totalBytes), '完成', false);

      $('mainCard').style.display = 'none';
      $('doneDesc').textContent = '已将 ' + res.count + ' 个原文件（' + formatSize(res.totalBytes) + '）按原始字节无损送达，EXIF 与拍摄信息全程未改动。你可以直接通知对方查收！';
      $('doneCard').className = 'card done-card show';
      items = [];
      sessionState = null;
      $('fileInput').value = '';
      $('noteInput').value = '';
    } catch (err) {
      showError(err && err.message ? err.message : '上传失败，请稍后重试');
    } finally {
      uploading = false;
      releaseWakeLock();
      renderList();
    }
  }

  async function deliverCompletedOnly() {
    if (uploading || !sessionState) return;
    var doneItems = items.filter(function (x) { return x.uploadState === 'done' && x.tusId; });
    if (!doneItems.length) return;

    uploading = true;
    showError('');
    showOk('');
    renderList();

    setProgressBars(95, '正在把已传完的 ' + doneItems.length + ' 个原文件送达收件箱…', '95%', '正在封装…', '', true);

    try {
      var res = await finalizeItems(doneItems, sessionState);
      var deliveredIds = new Set(doneItems.map(function (x) { return x.id; }));

      // Keep only undelivered items and reset their TUS state because old guest session is now completed
      items = items.filter(function (x) { return !deliveredIds.has(x.id); });
      sessionState = null;
      for (var i = 0; i < items.length; i++) {
        items[i].tusId = null;
        items[i].uploadedBytes = 0;
        items[i].uploadState = 'pending';
        items[i].errorMsg = '';
      }

      $('progressWrap').className = 'progress-wrap';
      if (!items.length) {
        $('mainCard').style.display = 'none';
        $('doneDesc').textContent = '已将 ' + res.count + ' 个原文件（' + formatSize(res.totalBytes) + '）无损送达！';
        $('doneCard').className = 'card done-card show';
        $('fileInput').value = '';
        $('noteInput').value = '';
      } else {
        showOk('✅ 已成功送达 ' + res.count + ' 个原文件（' + formatSize(res.totalBytes) + '）！下方还剩 ' + items.length + ' 个未传完的文件，网络稳定后点底部按钮继续传即可。');
      }
    } catch (err) {
      showError(err && err.message ? err.message : '保存已传文件失败，请稍后重试');
    } finally {
      uploading = false;
      renderList();
    }
  }

  function init() {
    window.addEventListener('beforeunload', function (e) {
      if (uploading) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    // WeChat / QQ banner
    if (isInApp) {
      $('inappBanner').style.display = 'block';
      $('copyUrlBtn').addEventListener('click', function () {
        var fullUrl = window.location.href.split('?')[0];
        var done = function () { $('copyTip').textContent = '已复制，请粘贴到 Safari 打开'; };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(fullUrl).then(done).catch(function () {
            var ta = document.createElement('textarea');
            ta.value = fullUrl; document.body.appendChild(ta); ta.select();
            try { document.execCommand('copy'); } catch (e) {}
            document.body.removeChild(ta); done();
          });
        } else {
          var ta = document.createElement('textarea');
          ta.value = fullUrl; document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); } catch (e) {}
          document.body.removeChild(ta); done();
        }
      });
    }

    // Guide toggle
    var guideBox = $('guideBox');
    var guideToggle = $('guideToggle');
    $('guideHead').addEventListener('click', function () {
      var col = guideBox.classList.toggle('collapsed');
      guideToggle.textContent = col ? '展开步骤' : '收起';
    });

    // Dropzone (<label for="fileInput">) & file input
    var dz = $('dropzone');
    var fi = $('fileInput');
    fi.addEventListener('change', function () {
      if (fi.files && fi.files.length) {
        addFiles(fi.files);
        fi.value = '';
      }
    });

    dz.addEventListener('dragover', function (e) { e.preventDefault(); if (!uploading) dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('dragover'); });
    dz.addEventListener('drop', function (e) {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (!uploading && e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
    });

    $('dockUploadBtn').addEventListener('click', startUpload);
    $('dockPartialBtn').addEventListener('click', deliverCompletedOnly);
    $('againBtn').addEventListener('click', function () {
      $('doneCard').className = 'card done-card';
      $('mainCard').style.display = 'block';
      $('progressWrap').className = 'progress-wrap';
      showError('');
      showOk('');
      renderList();
    });

    renderList();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
