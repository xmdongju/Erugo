(function () {
  'use strict';

  if (window.__erugoExifGuardLoaded) return;
  window.__erugoExifGuardLoaded = true;

  var IMAGE_EXTS = new Set([
    'jpg', 'jpeg', 'heic', 'heif', 'png', 'webp', 'tif', 'tiff',
    'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'raf', 'rw2', 'avif'
  ]);
  var VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', 'mkv', 'webm', 'avi', '3gp']);
  var BROWSER_DIM_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);

  var ua = navigator.userAgent || '';
  var isInAppBrowser = /MicroMessenger|QQ\//i.test(ua);
  var isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  function readCookie(name) {
    var m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(document.cookie || '');
    return m ? decodeURIComponent(m[1]) : '';
  }

  try {
    var qs = new URLSearchParams(window.location.search);
    var fromParam = qs.get('from');
    if (fromParam && /^[a-z0-9][a-z0-9_-]{1,31}$/i.test(fromParam)) {
      sessionStorage.setItem('eg_drop_slug', fromParam.toLowerCase());
    } else if (qs.get('invite_token') && !sessionStorage.getItem('eg_drop_slug')) {
      sessionStorage.setItem('eg_drop_slug', readCookie('eg_drop_slug') || 'drop');
    }
  } catch (e) {}

  function getActiveDropSlug() {
    try {
      var s = sessionStorage.getItem('eg_drop_slug') || readCookie('eg_drop_slug') || '';
      if (s && /^[a-z0-9][a-z0-9_-]{1,31}$/i.test(s)) return s.toLowerCase();
    } catch (e) {}
    return '';
  }

  function isFromDropLink() {
    return !!getActiveDropSlug();
  }

  function isUploadEligiblePage() {
    var path = window.location.pathname || '/';
    if (path.indexOf('/shares/') === 0) return false;
    if (path.indexOf('/settings') === 0) return false;
    if (path.indexOf('/reset-password') === 0) return false;
    return true;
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

  function cleanCamera(make, model) {
    var m1 = (make || '').trim();
    var m2 = (model || '').trim();
    if (!m1 && !m2) return '';
    if (!m1) return m2;
    if (!m2) return m1;
    if (m2.toLowerCase().indexOf(m1.toLowerCase()) === 0) return m2;
    return m1 + ' ' + m2;
  }

  function readBrowserDimensions(file) {
    return new Promise(function (resolve) {
      var ext = extOf(file.name);
      if (!BROWSER_DIM_EXTS.has(ext) && !(file.type && /^image\/(jpeg|png|webp|gif|avif)/i.test(file.type))) {
        resolve(null);
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      var done = function (val) {
        URL.revokeObjectURL(url);
        resolve(val);
      };
      img.onload = function () { done({ w: img.naturalWidth || 0, h: img.naturalHeight || 0 }); };
      img.onerror = function () { done(null); };
      img.src = url;
    });
  }

  async function inspectOneFile(file) {
    var ext = extOf(file.name);
    var mime = (file.type || '').toLowerCase();
    var sizeStr = formatSize(file.size);

    var isVideo = VIDEO_EXTS.has(ext) || mime.indexOf('video/') === 0;
    if (isVideo) {
      return {
        name: file.name, size: file.size, sizeStr: sizeStr, ext: ext.toUpperCase() || 'VIDEO',
        kind: 'video', status: 'media', pill: '视频原文件',
        details: [sizeStr, '原字节分片直传，不压缩'], hint: ''
      };
    }

    var isImage = IMAGE_EXTS.has(ext) || mime.indexOf('image/') === 0;
    if (!isImage) {
      return {
        name: file.name, size: file.size, sizeStr: sizeStr, ext: ext.toUpperCase() || 'FILE',
        kind: 'other', status: 'media', pill: '原始文件',
        details: [sizeStr, '原字节直传，不做修改'], hint: ''
      };
    }

    var meta = null;
    try {
      if (window.exifr && typeof window.exifr.parse === 'function') {
        meta = await window.exifr.parse(file, {
          tiff: true, ifd0: true, exif: true, gps: true,
          xmp: false, iptc: false, icc: false, jfif: false
        });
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
        softHint = '提示：文件尺寸/体积偏小，请确认是否为原图而非缩略图。';
      }
      return { name: file.name, size: file.size, kind: 'image', status: 'ok', pill: '✓ 完整 EXIF', details: details, hint: softHint };
    }

    if (hasExifCore && !hasGps) {
      return {
        name: file.name, size: file.size, kind: 'image', status: 'warn', pill: '⚠ 缺少 GPS',
        details: details,
        hint: '检测到拍摄参数但未含 GPS 定位：如需位置信息，请在 Safari 照片图库左下角点「选项」→ 打开「位置」后重选（拍摄时未开定位则可忽略）。'
      };
    }

    return {
      name: file.name, size: file.size, kind: 'image', status: 'error', pill: '⚠ 缺少 EXIF',
      details: details,
      hint: '未检测到相机型号、拍摄时间与 GPS！可能被压图或经微信/QQ保存过。请用 Safari 选「照片图库」→ 左下角「选项」打开「位置」且格式选「当前」，或先「存储到“文件”」再选「选取文件」。'
    };
  }

  function ensureRoot() {
    var root = document.getElementById('eg-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'eg-root';
      document.body.appendChild(root);
    }
    return root;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {
        return fallbackCopyText(text);
      });
    }
    return Promise.resolve(fallbackCopyText(text));
  }

  function fallbackCopyText(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  // --- GPU-composited zero-reflow Draggable Helper (translate3d, 120fps mouse + touch) ---
  var draggableWidgets = [];

  function clampCoords(left, top, w, h) {
    var maxL = Math.max(6, window.innerWidth - w - 6);
    var maxT = Math.max(6, window.innerHeight - h - 6);
    return {
      left: Math.min(maxL, Math.max(6, left)),
      top: Math.min(maxT, Math.max(6, top))
    };
  }

  function setGpuPosition(el, left, top, w, h) {
    var pos = clampCoords(left, top, w, h);
    el.style.left = '0px';
    el.style.top = '0px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.style.transform = 'translate3d(' + pos.left + 'px, ' + pos.top + 'px, 0)';
    el.__egPos = pos;
    return pos;
  }

  function applyPosition(el, left, top) {
    var rect = el.getBoundingClientRect();
    return setGpuPosition(el, left, top, rect.width || el.offsetWidth || 120, rect.height || el.offsetHeight || 40);
  }

  function makeDraggable(el, storageKey, handleEl) {
    var handle = handleEl || el;
    var dragging = false;
    var moved = false;
    var pointerId = null;
    var startX = 0;
    var startY = 0;
    var origLeft = 0;
    var origTop = 0;
    var cachedW = 0;
    var cachedH = 0;
    var curLeft = 0;
    var curTop = 0;
    var rafPending = false;
    var suppressClickUntil = 0;

    // Restore saved position if present
    try {
      var saved = localStorage.getItem(storageKey);
      if (saved) {
        var parsed = JSON.parse(saved);
        if (parsed && typeof parsed.left === 'number' && typeof parsed.top === 'number') {
          requestAnimationFrame(function () {
            if (document.body.contains(el)) {
              applyPosition(el, parsed.left, parsed.top);
            }
          });
        }
      }
    } catch (e) {}

    handle.addEventListener('pointerdown', function (e) {
      if (e.button !== undefined && e.button !== 0) return;
      if (handle !== el && e.target && e.target.closest('button')) return;

      // Measure ONCE on pointerdown — zero layout reads during pointermove!
      var rect = el.getBoundingClientRect();
      cachedW = rect.width || el.offsetWidth || 120;
      cachedH = rect.height || el.offsetHeight || 40;
      origLeft = rect.left;
      origTop = rect.top;
      curLeft = origLeft;
      curTop = origTop;
      dragging = true;
      moved = false;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;

      try { handle.setPointerCapture(pointerId); } catch (err) {}
    });

    handle.addEventListener('pointermove', function (e) {
      if (!dragging || e.pointerId !== pointerId) return;
      var dx = e.clientX - startX;
      var dy = e.clientY - startY;
      if (!moved) {
        if (dx * dx + dy * dy <= 25) return; // 5px deadzone
        moved = true;
        el.classList.add('eg-dragging');
        el.style.left = '0px';
        el.style.top = '0px';
        el.style.right = 'auto';
        el.style.bottom = 'auto';
      }
      var maxL = Math.max(6, window.innerWidth - cachedW - 6);
      var maxT = Math.max(6, window.innerHeight - cachedH - 6);
      curLeft = Math.min(maxL, Math.max(6, origLeft + dx));
      curTop = Math.min(maxT, Math.max(6, origTop + dy));
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(function () {
          rafPending = false;
          el.style.transform = 'translate3d(' + curLeft + 'px, ' + curTop + 'px, 0)';
        });
      }
    });

    function endDrag(e) {
      if (!dragging || (pointerId !== null && e.pointerId !== pointerId)) return;
      dragging = false;
      try { handle.releasePointerCapture(pointerId); } catch (err) {}
      pointerId = null;
      el.classList.remove('eg-dragging');

      if (moved) {
        suppressClickUntil = Date.now() + 300;
        var pos = setGpuPosition(el, curLeft, curTop, cachedW, cachedH);
        try {
          localStorage.setItem(storageKey, JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }));
        } catch (err) {}
      }
    }

    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);

    el.addEventListener('click', function (e) {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    draggableWidgets.push(el);
  }

  window.addEventListener('resize', function () {
    for (var i = draggableWidgets.length - 1; i >= 0; i--) {
      var el = draggableWidgets[i];
      if (!document.body.contains(el)) {
        draggableWidgets.splice(i, 1);
        continue;
      }
      if (el.__egPos) {
        applyPosition(el, el.__egPos.left, el.__egPos.top);
      }
    }
  });

  // --- Guide Banner (bottom-right, dismissible with ×, never blocks top-right language switcher) ---
  var guideEl = null;

  function isGuideDismissed() {
    try {
      return localStorage.getItem('eg_guide_dismissed_v1') === '1';
    } catch (e) {
      return false;
    }
  }

  function renderGuideBar() {
    if (!isUploadEligiblePage() || isGuideDismissed()) {
      if (guideEl) { guideEl.remove(); guideEl = null; }
      return;
    }

    var hasUploader = !!(document.querySelector('.uploader, .upload-basket, input[type="file"][webkitdirectory]'));
    if (!isInAppBrowser && !hasUploader) {
      if (guideEl) { guideEl.remove(); guideEl = null; }
      return;
    }

    if (guideEl) return;

    var root = ensureRoot();
    var wrap = document.createElement('div');
    wrap.className = 'eg-guide-wrap';

    var collapsed = !isInAppBrowser;
    var cardClass = 'eg-guide-card' + (isInAppBrowser ? ' eg-inapp' : '') + (collapsed ? ' eg-collapsed' : '');

    if (isInAppBrowser) {
      wrap.innerHTML =
        '<div class="' + cardClass + '">' +
          '<div class="eg-guide-head" title="可按住拖动位置">' +
            '<div class="eg-guide-title"><span class="eg-grip">⋮⋮</span><span>⚠ 请点右上角「···」→「在 Safari 打开」</span></div>' +
            '<div class="eg-guide-btns">' +
              '<button type="button" class="eg-guide-toggle">收起</button>' +
              '<button type="button" class="eg-guide-close" title="关闭">×</button>' +
            '</div>' +
          '</div>' +
          '<div class="eg-guide-body">' +
            '<div>微信/QQ 内置浏览器会压缩照片或丢失 EXIF/GPS。请先切换至 <strong>Safari</strong>，再按以下方式选图：</div>' +
            '<ol class="eg-steps-list">' +
              '<li>在 <strong>Safari</strong> 点上传 → 选 <strong>「照片图库」</strong></li>' +
              '<li>勾选完照片后，点左下角 <strong>「选项」</strong> → 打开 <strong>「位置」</strong>、格式选 <strong>「当前」</strong></li>' +
            '</ol>' +
          '</div>' +
        '</div>';
    } else {
      wrap.innerHTML =
        '<div class="' + cardClass + '">' +
          '<div class="eg-guide-head" title="可按住拖动位置">' +
            '<div class="eg-guide-title"><span class="eg-grip">⋮⋮</span><span>📸 原图保 EXIF 指引</span></div>' +
            '<div class="eg-guide-btns">' +
              '<button type="button" class="eg-guide-toggle">步骤</button>' +
              '<button type="button" class="eg-guide-close" title="关闭不再提示">×</button>' +
            '</div>' +
          '</div>' +
          '<div class="eg-guide-body">' +
            '<ol class="eg-steps-list">' +
              '<li>在 <strong>Safari</strong> 点上传 → 选 <strong>「照片图库」</strong></li>' +
              '<li>勾选完照片后，点左下角 <strong>「选项」</strong> → 打开 <strong>「位置」</strong>、格式选 <strong>「当前」</strong></li>' +
            '</ol>' +
            '<div class="eg-subtip">💡 选图后自动校验 <strong>✓ 完整 EXIF / ⚠ 缺少 GPS</strong>；或先「存储到“文件”」再选「选取文件」。</div>' +
          '</div>' +
        '</div>';
    }

    var card = wrap.firstElementChild;
    var toggleBtn = wrap.querySelector('.eg-guide-toggle');
    var closeBtn = wrap.querySelector('.eg-guide-close');
    var headEl = wrap.querySelector('.eg-guide-head');
    toggleBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var isCol = card.classList.toggle('eg-collapsed');
      toggleBtn.textContent = isCol ? '步骤' : '收起';
      if (wrap.__egPos) {
        applyPosition(wrap, wrap.__egPos.left, wrap.__egPos.top);
      }
    });
    headEl.addEventListener('click', function (e) {
      if (e.target && e.target.closest('button')) return;
      var isCol = card.classList.toggle('eg-collapsed');
      toggleBtn.textContent = isCol ? '步骤' : '收起';
      if (wrap.__egPos) {
        applyPosition(wrap, wrap.__egPos.left, wrap.__egPos.top);
      }
    });
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      try { localStorage.setItem('eg_guide_dismissed_v1', '1'); } catch (err) {}
      wrap.remove();
      guideEl = null;
    });

    root.appendChild(wrap);
    makeDraggable(wrap, 'eg_pos_guide_v1', headEl);
    guideEl = wrap;
  }

  // --- EXIF Inspection Panel ---
  var results = [];
  var panelEl = null;
  var panelMinimized = false;

  function renderPanel() {
    if (!results.length) {
      if (panelEl) { panelEl.remove(); panelEl = null; }
      return;
    }

    var root = ensureRoot();
    if (!panelEl) {
      panelEl = document.createElement('div');
      root.appendChild(panelEl);
    }

    var counts = { ok: 0, warn: 0, error: 0, media: 0 };
    for (var i = 0; i < results.length; i++) {
      counts[results[i].status] = (counts[results[i].status] || 0) + 1;
    }

    var stateClass = 'eg-state-neutral';
    var headline = '已检测 ' + results.length + ' 个文件';
    var alertHtml = '';

    if (counts.error > 0) {
      stateClass = 'eg-state-error';
      headline = '⚠ ' + counts.error + ' 张照片缺少 EXIF（共 ' + results.length + ' 项）';
      alertHtml = '<div class="eg-panel-alert">检测到缺少 EXIF 的图片，疑似被压缩或剥离！建议删掉后在 <strong>Safari → 照片图库 → 左下角「选项」</strong> 中打开「位置」并选「当前」格式重选。</div>';
    } else if (counts.warn > 0) {
      stateClass = 'eg-state-warn';
      headline = '⚠ ' + counts.warn + ' 张缺少 GPS（' + counts.ok + ' 张完整 EXIF）';
      alertHtml = '<div class="eg-panel-alert">部分照片未含 GPS 定位：如需定位信息，请在选图界面左下角点 <strong>「选项」→ 打开「位置」</strong> 重选；若原图本身无定位可直接上传。</div>';
    } else if (counts.ok > 0) {
      stateClass = 'eg-state-ok';
      headline = '✓ 全部 ' + counts.ok + ' 张照片 EXIF 与 GPS 完整';
    } else {
      headline = '✓ 已选 ' + counts.media + ' 个原文件（零压缩直传）';
    }

    panelEl.className = 'eg-panel ' + stateClass + (panelMinimized ? ' eg-minimized' : '');

    var itemsHtml = results.map(function (r) {
      var pillClass = r.status === 'ok' ? 'eg-pill-ok' :
        (r.status === 'warn' ? 'eg-pill-warn' :
          (r.status === 'error' ? 'eg-pill-error' : 'eg-pill-media'));
      return (
        '<div class="eg-item eg-' + r.status + '">' +
          '<div class="eg-item-top">' +
            '<span class="eg-item-name" title="' + escapeHtml(r.name) + '">' + escapeHtml(r.name) + '</span>' +
            '<span class="eg-pill ' + pillClass + '">' + escapeHtml(r.pill) + '</span>' +
          '</div>' +
          '<div class="eg-item-meta">' + escapeHtml(r.details.join(' · ')) + '</div>' +
          (r.hint ? '<div class="eg-item-hint">' + escapeHtml(r.hint) + '</div>' : '') +
        '</div>'
      );
    }).join('');

    panelEl.innerHTML =
      '<div class="eg-panel-head">' +
        '<span>' + escapeHtml(headline) + '</span>' +
        '<div class="eg-panel-actions">' +
          '<button type="button" class="eg-mini-btn" data-eg-act="toggle">' + (panelMinimized ? '展开' : '收起') + '</button>' +
          '<button type="button" class="eg-mini-btn" data-eg-act="clear">关闭</button>' +
        '</div>' +
      '</div>' +
      alertHtml +
      '<div class="eg-panel-list">' + itemsHtml + '</div>';

    panelEl.querySelector('[data-eg-act="toggle"]').addEventListener('click', function () {
      panelMinimized = !panelMinimized;
      renderPanel();
    });
    panelEl.querySelector('[data-eg-act="clear"]').addEventListener('click', function () {
      results = [];
      panelMinimized = false;
      renderPanel();
    });
  }

  var handledEvents = new WeakSet();

  async function handleFileList(fileList) {
    if (!fileList || !fileList.length) return;
    if (!isUploadEligiblePage()) return;

    var files = Array.prototype.slice.call(fileList);
    panelMinimized = false;

    for (var i = 0; i < files.length; i++) {
      var res = await inspectOneFile(files[i]);
      results.unshift(res);
    }
    if (results.length > 60) results = results.slice(0, 60);
    renderPanel();
  }

  function isSettingsFileInput(el) {
    if (!el) return true;
    var acc = (el.getAttribute('accept') || '').toLowerCase();
    if (acc === 'application/json' || acc.indexOf('image/svg+xml') !== -1) return true;
    if (el.className && String(el.className).indexOf('br-hidden-input') !== -1) return true;
    return false;
  }

  document.addEventListener('change', function (e) {
    if (handledEvents.has(e)) return;
    var t = e.target;
    if (t && t.tagName === 'INPUT' && t.type === 'file' && t.files && t.files.length) {
      if (isSettingsFileInput(t)) return;
      handledEvents.add(e);
      handleFileList(t.files);
    }
  }, true);

  document.addEventListener('drop', function (e) {
    if (handledEvents.has(e)) return;
    var dt = e.dataTransfer;
    if (dt && dt.files && dt.files.length) {
      handledEvents.add(e);
      handleFileList(dt.files);
    }
  }, true);

  var origCreateElement = document.createElement;
  document.createElement = function (tagName, options) {
    var el = origCreateElement.call(document, tagName, options);
    if (typeof tagName === 'string' && tagName.toLowerCase() === 'input') {
      el.addEventListener('change', function (e) {
        if (handledEvents.has(e)) return;
        if (el.type === 'file' && el.files && el.files.length && !isSettingsFileInput(el)) {
          handledEvents.add(e);
          handleFileList(el.files);
        }
      });
    }
    return el;
  };

  // --- Post-upload quick "send another batch" helper for drop-link guests ---
  var reuploadEl = null;
  function checkThankYouState() {
    var slug = getActiveDropSlug();
    if (!slug) return;
    var text = (document.body && document.body.innerText) || '';
    var isThank = /thank you|upload complete|感谢|上传完成/i.test(text) &&
      !document.querySelector('input[type="file"][webkitdirectory]');
    if (isThank) {
      if (!reuploadEl) {
        var root = ensureRoot();
        reuploadEl = document.createElement('div');
        reuploadEl.className = 'eg-reupload-bar';
        reuploadEl.innerHTML = '<a class="eg-reupload-btn" href="/' + escapeHtml(slug) + '">继续传下一批原图 →</a>';
        root.appendChild(reuploadEl);
      }
    } else if (reuploadEl) {
      reuploadEl.remove();
      reuploadEl = null;
    }
  }

  // --- Admin Permanent Reverse-Share Links Manager ---
  var adminFabEl = null;
  var adminModalEl = null;
  var adminLinks = [];
  var adminOrigin = window.location.origin;
  var lastAdminCheckAt = 0;
  var adminCheckInFlight = false;
  var isKnownAdmin = false;

  async function apiFetchLinks() {
    var resp = await fetch('/exif-guard-api/links', {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' }
    });
    if (!resp.ok) return null;
    return await resp.json();
  }

  function renderAdminFab() {
    var path = window.location.pathname || '/';
    if (!isKnownAdmin || path.indexOf('/shares/') === 0) {
      if (adminFabEl) { adminFabEl.remove(); adminFabEl = null; }
      return;
    }
    var root = ensureRoot();
    if (!adminFabEl) {
      adminFabEl = document.createElement('button');
      adminFabEl.type = 'button';
      adminFabEl.className = 'eg-admin-fab';
      adminFabEl.title = '点击管理永久链接，按住可自由拖动';
      adminFabEl.addEventListener('click', openAdminModal);
      root.appendChild(adminFabEl);
      makeDraggable(adminFabEl, 'eg_pos_admin_fab_v1', adminFabEl);
    }
    var activeCount = adminLinks.filter(function (l) { return l.enabled !== false; }).length;
    adminFabEl.innerHTML = '<span class="eg-grip">⋮⋮</span><span>🔗 永久传图通道</span><span class="eg-admin-count">' + activeCount + '</span>';
  }

  async function probeAdminSession(force) {
    if (adminCheckInFlight) return;
    var now = Date.now();
    if (!force && now - lastAdminCheckAt < 4000) return;
    var path = window.location.pathname || '/';
    if (path.indexOf('/shares/') === 0) return;

    adminCheckInFlight = true;
    lastAdminCheckAt = now;
    try {
      var data = await apiFetchLinks();
      if (data && data.status === 'success' && Array.isArray(data.links)) {
        isKnownAdmin = true;
        adminLinks = data.links;
        if (data.origin) adminOrigin = data.origin;
      } else {
        isKnownAdmin = false;
      }
    } catch (e) {
      isKnownAdmin = false;
    } finally {
      adminCheckInFlight = false;
      renderAdminFab();
    }
  }

  function showModalMessage(text, isErr) {
    if (!adminModalEl) return;
    var box = adminModalEl.querySelector('#eg-modal-msg');
    if (!box) return;
    box.textContent = text;
    box.className = 'eg-msg eg-show ' + (isErr ? 'eg-err' : 'eg-ok');
  }

  function renderAdminLinksList() {
    if (!adminModalEl) return;
    var listEl = adminModalEl.querySelector('#eg-links-list');
    if (!listEl) return;

    if (!adminLinks.length) {
      listEl.innerHTML = '<div style="font-size:13px;color:#64748b;padding:8px 0;">暂无永久传图链接，在上方输入短路径即可立即创建。</div>';
      return;
    }

    listEl.innerHTML = adminLinks.map(function (item) {
      var slug = item.slug || '';
      var url = adminOrigin.replace(/\/$/, '') + '/' + slug;
      var enabled = item.enabled !== false;
      var statusText = enabled ? '● 启用中' : '○ 已暂停';
      var statusColor = enabled ? '#059669' : '#64748b';
      var usedText = '已打开 ' + (item.uses || 0) + ' 次' + (item.last_used_at ? ' · 最近 ' + item.last_used_at.replace('T', ' ').slice(0, 16) : '');

      return (
        '<div class="eg-link-card' + (enabled ? '' : ' eg-paused') + '" data-slug="' + escapeHtml(slug) + '">' +
          '<div class="eg-link-top">' +
            '<a class="eg-link-url" href="/' + escapeHtml(slug) + '" target="_blank" rel="noopener">' + escapeHtml(url) + '</a>' +
            '<span style="font-size:12px;font-weight:700;color:' + statusColor + ';">' + statusText + '</span>' +
          '</div>' +
          '<div class="eg-link-meta">' +
            '<span>备注：<strong>' + escapeHtml(item.label || slug) + '</strong></span>' +
            '<span>' + escapeHtml(usedText) + '</span>' +
          '</div>' +
          '<div class="eg-link-btns">' +
            '<button type="button" class="eg-act-btn eg-copy" data-act="copy">复制链接</button>' +
            '<button type="button" class="eg-act-btn" data-act="rename">改备注</button>' +
            '<button type="button" class="eg-act-btn" data-act="toggle">' + (enabled ? '暂停' : '启用') + '</button>' +
            '<button type="button" class="eg-act-btn eg-danger" data-act="delete">删除</button>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    listEl.querySelectorAll('.eg-link-card').forEach(function (card) {
      var slug = card.getAttribute('data-slug');
      var item = adminLinks.find(function (x) { return x.slug === slug; });
      if (!item) return;

      card.querySelector('[data-act="copy"]').addEventListener('click', function () {
        var url = adminOrigin.replace(/\/$/, '') + '/' + slug;
        copyText(url).then(function () {
          showModalMessage('已复制链接：' + url, false);
        });
      });

      card.querySelector('[data-act="rename"]').addEventListener('click', async function () {
        var nextLabel = window.prompt('修改 /' + slug + ' 的备注名称（会显示在收件列表里）：', item.label || slug);
        if (nextLabel === null) return;
        nextLabel = nextLabel.trim();
        if (!nextLabel) return;
        var resp = await fetch('/exif-guard-api/links/' + encodeURIComponent(slug), {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ErugoExifGuard' },
          body: JSON.stringify({ label: nextLabel })
        });
        var res = await resp.json().catch(function () { return {}; });
        if (!resp.ok) {
          showModalMessage(res.message || '修改失败', true);
          return;
        }
        await refreshAdminModal('已更新 /' + slug + ' 的备注');
      });

      card.querySelector('[data-act="toggle"]').addEventListener('click', async function () {
        var nextEnabled = item.enabled === false;
        var resp = await fetch('/exif-guard-api/links/' + encodeURIComponent(slug), {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ErugoExifGuard' },
          body: JSON.stringify({ enabled: nextEnabled })
        });
        var res = await resp.json().catch(function () { return {}; });
        if (!resp.ok) {
          showModalMessage(res.message || '操作失败', true);
          return;
        }
        await refreshAdminModal((nextEnabled ? '已启用 /' : '已暂停 /') + slug);
      });

      card.querySelector('[data-act="delete"]').addEventListener('click', async function () {
        if (!window.confirm('确认删除永久上传链接 /' + slug + ' 吗？（已上传的历史照片不会被删除）')) return;
        var resp = await fetch('/exif-guard-api/links/' + encodeURIComponent(slug), {
          method: 'DELETE',
          credentials: 'include',
          headers: { 'X-Requested-With': 'ErugoExifGuard' }
        });
        var res = await resp.json().catch(function () { return {}; });
        if (!resp.ok) {
          showModalMessage(res.message || '删除失败', true);
          return;
        }
        await refreshAdminModal('已删除 /' + slug);
      });
    });
  }

  async function refreshAdminModal(okMsg) {
    var data = await apiFetchLinks();
    if (data && data.status === 'success' && Array.isArray(data.links)) {
      adminLinks = data.links;
      if (data.origin) adminOrigin = data.origin;
      renderAdminFab();
      renderAdminLinksList();
      if (okMsg) showModalMessage(okMsg, false);
    }
  }

  function closeAdminModal() {
    if (adminModalEl) {
      adminModalEl.remove();
      adminModalEl = null;
    }
  }

  async function openAdminModal() {
    closeAdminModal();
    var root = ensureRoot();
    var backdrop = document.createElement('div');
    backdrop.className = 'eg-modal-backdrop';
    var hostPrefix = adminOrigin.replace(/^https?:\/\//, '').replace(/\/$/, '') + '/';

    backdrop.innerHTML =
      '<div class="eg-modal" role="dialog" aria-modal="true">' +
        '<div class="eg-modal-head">' +
          '<h3>🔗 永久原图上传通道管理</h3>' +
          '<button type="button" class="eg-modal-close" title="关闭">×</button>' +
        '</div>' +
        '<div class="eg-modal-body">' +
          '<form class="eg-form-box" id="eg-create-form">' +
            '<div class="eg-form-row">' +
              '<div class="eg-url-input-group">' +
                '<span class="eg-url-prefix">' + escapeHtml(hostPrefix) + '</span>' +
                '<input class="eg-input" id="eg-slug-input" type="text" placeholder="例如 amy / trip2026" maxlength="32" required />' +
              '</div>' +
              '<input class="eg-input" id="eg-label-input" type="text" placeholder="备注（如：同学A）" maxlength="48" />' +
              '<button class="eg-primary-btn" type="submit" id="eg-create-btn">+ 添加链接</button>' +
            '</div>' +
            '<div style="font-size:12px;color:#64748b;">支持 2~32 位字母、数字、短横线(-)、下划线(_)；添加后立即生效，无需改域名或 Cloudflare。</div>' +
          '</form>' +
          '<div class="eg-msg" id="eg-modal-msg"></div>' +
          '<div class="eg-links-list" id="eg-links-list"></div>' +
        '</div>' +
        '<div class="eg-modal-foot">' +
          '所有永久链接均内置：微信/QQ 引导换 Safari · iPhone 选图左下角「选项」指引 · 实时 EXIF/GPS 校验 · 原始字节分片直传。' +
        '</div>' +
      '</div>';

    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop) closeAdminModal();
    });
    backdrop.querySelector('.eg-modal-close').addEventListener('click', closeAdminModal);

    var form = backdrop.querySelector('#eg-create-form');
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var slugInput = backdrop.querySelector('#eg-slug-input');
      var labelInput = backdrop.querySelector('#eg-label-input');
      var submitBtn = backdrop.querySelector('#eg-create-btn');
      var slug = (slugInput.value || '').trim().toLowerCase().replace(/^\/+/, '');
      var label = (labelInput.value || '').trim() || slug;

      submitBtn.disabled = true;
      try {
        var resp = await fetch('/exif-guard-api/links', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ErugoExifGuard' },
          body: JSON.stringify({ slug: slug, label: label })
        });
        var res = await resp.json().catch(function () { return {}; });
        if (!resp.ok) {
          showModalMessage(res.message || '添加失败', true);
          return;
        }
        slugInput.value = '';
        labelInput.value = '';
        var newUrl = adminOrigin.replace(/\/$/, '') + '/' + res.link.slug;
        await refreshAdminModal('已添加并立即生效：' + newUrl);
      } finally {
        submitBtn.disabled = false;
      }
    });

    root.appendChild(backdrop);
    adminModalEl = backdrop;
    renderAdminLinksList();
    await refreshAdminModal('');
  }

  // Re-probe admin state whenever UI switches between login form and authenticated app
  var lastUiState = '';
  function syncUiState() {
    renderGuideBar();
    checkThankYouState();

    var hasUploader = !!document.querySelector('.uploader, .upload-basket, input[type="file"][webkitdirectory]');
    var hasSettings = (window.location.pathname || '').indexOf('/settings') === 0;
    var hasLogin = !!document.querySelector('input[type="password"]');
    var state = (hasUploader ? 'U' : '') + (hasSettings ? 'S' : '') + (hasLogin ? 'L' : '');
    if (state !== lastUiState) {
      lastUiState = state;
      if (hasUploader || hasSettings) {
        probeAdminSession(true);
      } else if (hasLogin && !hasUploader) {
        isKnownAdmin = false;
        renderAdminFab();
      }
    }
  }

  function init() {
    syncUiState();
    probeAdminSession(true);
    var timer = null;
    var obs = new MutationObserver(function () {
      if (timer) return;
      timer = setTimeout(function () {
        timer = null;
        syncUiState();
      }, 300);
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
