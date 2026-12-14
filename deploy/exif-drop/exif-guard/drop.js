(function () {
  'use strict';

  var cfg = window.__DROP_CONFIG__ || { slug: 'drop', label: 'drop', origin: window.location.origin };
  var CHUNK_SIZE = 20 * 1024 * 1024; // 20 MB chunks (Cloudflare 100MB safe)

  var IMAGE_EXTS = new Set([
    'jpg', 'jpeg', 'heic', 'heif', 'png', 'webp', 'tif', 'tiff',
    'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'raf', 'rw2', 'avif'
  ]);
  var VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', 'mkv', 'webm', 'avi', '3gp']);
  var BROWSER_DIM_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);

  var ua = navigator.userAgent || '';
  var isInApp = /MicroMessenger|QQ\//i.test(ua);

  var items = []; // { id, file, status, pill, details, hint }
  var nextId = 1;
  var uploading = false;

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

  function readBrowserDimensions(file) {
    return new Promise(function (resolve) {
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
    });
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

  function renderList() {
    var listEl = $('fileList');
    var sumEl = $('summaryBar');
    var btn = $('uploadBtn');

    if (!items.length) {
      listEl.innerHTML = '';
      sumEl.className = 'summary-bar';
      sumEl.textContent = '';
      btn.disabled = true;
      btn.textContent = '请先选择照片或视频';
      return;
    }

    var counts = { ok: 0, warn: 0, error: 0, media: 0 };
    var totalBytes = 0;
    for (var i = 0; i < items.length; i++) {
      counts[items[i].status] = (counts[items[i].status] || 0) + 1;
      totalBytes += items[i].file.size;
    }

    if (counts.error > 0) {
      sumEl.className = 'summary-bar show error';
      sumEl.textContent = '⚠ 检测到 ' + counts.error + ' 张照片缺少 EXIF（共 ' + items.length + ' 项），建议移除后按上方 Safari「选项」步骤重选。';
    } else if (counts.warn > 0) {
      sumEl.className = 'summary-bar show warn';
      sumEl.textContent = '⚠ ' + counts.warn + ' 张照片缺少 GPS 定位，' + counts.ok + ' 张完整 EXIF（如需定位请点左下角「选项」开启「位置」）。';
    } else if (counts.ok > 0) {
      sumEl.className = 'summary-bar show ok';
      sumEl.textContent = '✓ 全部 ' + counts.ok + ' 张照片 EXIF 与 GPS 完整，可直接无损上传！';
    } else {
      sumEl.className = 'summary-bar show media';
      sumEl.textContent = '✓ 已选 ' + items.length + ' 个原文件（原字节分片直传，不压缩）。';
    }

    listEl.innerHTML = items.map(function (it) {
      return (
        '<div class="file-item ' + it.status + '">' +
          '<div class="file-top">' +
            '<span class="file-name" title="' + escapeHtml(it.file.name) + '">' + escapeHtml(it.file.name) + '</span>' +
            '<div class="file-right">' +
              '<span class="pill ' + it.status + '">' + escapeHtml(it.pill) + '</span>' +
              (uploading ? '' : '<button type="button" class="rm-btn" data-rm="' + it.id + '">移除</button>') +
            '</div>' +
          '</div>' +
          '<div class="file-meta">' + escapeHtml(it.details.join(' · ')) + '</div>' +
          (it.hint ? '<div class="file-hint">' + escapeHtml(it.hint) + '</div>' : '') +
        '</div>'
      );
    }).join('');

    listEl.querySelectorAll('[data-rm]').forEach(function (rmBtn) {
      rmBtn.addEventListener('click', function () {
        if (uploading) return;
        var id = Number(rmBtn.getAttribute('data-rm'));
        items = items.filter(function (x) { return x.id !== id; });
        renderList();
      });
    });

    btn.disabled = uploading;
    btn.textContent = uploading
      ? '正在无损上传中，请勿关闭页面…'
      : '开始无损上传（' + items.length + ' 个文件 · ' + formatSize(totalBytes) + '）';
  }

  async function addFiles(fileList) {
    if (!fileList || !fileList.length || uploading) return;
    showError('');
    var arr = Array.prototype.slice.call(fileList);
    for (var i = 0; i < arr.length; i++) {
      var f = arr[i];
      var info = await inspectFile(f);
      items.push({
        id: nextId++,
        file: f,
        status: info.status,
        pill: info.pill,
        details: info.details,
        hint: info.hint
      });
    }
    renderList();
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
        throw new Error('创建上传失败（HTTP ' + resp.status + '）：' + (txt || resp.statusText));
      }
      var loc = resp.headers.get('Location') || '';
      var uploadId = loc.replace(/\/+$/, '').split('/').pop();
      if (!uploadId) throw new Error('服务器未返回上传 ID');
      return uploadId;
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
          reject(new Error('分片上传失败（HTTP ' + xhr.status + '）'));
        }
      };
      xhr.onerror = function () { reject(new Error('网络中断，请检查连接后重试')); };
      xhr.ontimeout = function () { reject(new Error('上传超时，请重试')); };
      xhr.timeout = 600000;
      xhr.send(chunkBlob);
    });
  }

  async function uploadSingleFileWithTus(file, accessToken, onFileBytes) {
    var uploadId = await tusCreate(file, accessToken);
    if (file.size === 0) {
      onFileBytes(0);
      return uploadId;
    }
    var offset = 0;
    while (offset < file.size) {
      var end = Math.min(offset + CHUNK_SIZE, file.size);
      var slice = file.slice(offset, end);
      var lastErr = null;
      for (var attempt = 0; attempt < 3; attempt++) {
        try {
          offset = await tusPatchChunk(uploadId, slice, offset, accessToken, function (loaded) {
            onFileBytes(offset + loaded);
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          await new Promise(function (r) { setTimeout(r, 1200 * (attempt + 1)); });
        }
      }
      if (lastErr) throw lastErr;
      onFileBytes(offset);
    }
    return uploadId;
  }

  async function startUpload() {
    if (!items.length || uploading) return;
    uploading = true;
    showError('');
    renderList();

    var progWrap = $('progressWrap');
    var progFill = $('progressFill');
    var progLeft = $('progressLeft');
    var progRight = $('progressRight');
    progWrap.className = 'progress-wrap show';
    progFill.style.width = '2%';
    progLeft.textContent = '正在建立免密上传通道…';
    progRight.textContent = '0%';

    try {
      // 1. Mint guest session server-side (1 request, zero login UI)
      var sessResp = await fetch('/exif-guard-api/session/' + encodeURIComponent(cfg.slug), {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'X-Requested-With': 'ErugoDrop'
        }
      });
      var sessData = await sessResp.json().catch(function () { return {}; });
      if (!sessResp.ok || !sessData.access_token) {
        throw new Error(sessData.message || '无法建立上传会话，请刷新重试');
      }

      var accessToken = sessData.access_token;
      var totalBytes = items.reduce(function (s, it) { return s + it.file.size; }, 0);
      if (sessData.max_share_size && totalBytes > sessData.max_share_size) {
        throw new Error('所选文件总大小超出单次限制（' + formatSize(sessData.max_share_size) + '），请分批上传。');
      }

      // 2. Upload each file raw via TUS 1.0.0
      var completedBytes = 0;
      var uploadIds = [];
      var filePaths = {};
      var usedNames = {};

      for (var i = 0; i < items.length; i++) {
        var f = items[i].file;
        progLeft.textContent = '正在上传 (' + (i + 1) + '/' + items.length + ')：' + f.name;

        var tusId = await uploadSingleFileWithTus(f, accessToken, function (fileLoaded) {
          var overall = completedBytes + fileLoaded;
          var pct = totalBytes > 0 ? Math.min(99, Math.round((overall / totalBytes) * 100)) : 99;
          progFill.style.width = pct + '%';
          progRight.textContent = pct + '% (' + formatSize(overall) + ' / ' + formatSize(totalBytes) + ')';
        });

        completedBytes += f.size;
        uploadIds.push(tusId);

        // Deduplicate identical filenames within one batch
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
        filePaths[tusId] = cleanName;
      }

      // 3. Finalize into Erugo Share (delivered straight to Admin's My Shares)
      progLeft.textContent = '正在封装原图批次并送达收件箱…';
      progFill.style.width = '99%';

      var days = Math.max(1, Math.min(Number(sessData.default_expiry_days || 7), Number(sessData.max_expiry_days || 10)));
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
            'Authorization': 'Bearer ' + accessToken
          },
          body: JSON.stringify({
            upload_id: makeUuid(),
            name: shareName.slice(0, 255),
            description: '通过永久原图通道 /' + cfg.slug + ' 免密上传（共 ' + items.length + ' 个文件，' + formatSize(totalBytes) + '）',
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
        throw new Error('收尾保存失败：' + (lastMsg || '请重试'));
      }

      progFill.style.width = '100%';
      progRight.textContent = '100%';

      var okCount = items.length;
      $('mainCard').style.display = 'none';
      $('doneDesc').textContent = '已将 ' + okCount + ' 个原文件（' + formatSize(totalBytes) + '）按原始字节无损送达，EXIF 与拍摄信息全程未改动。你可以直接通知对方查收！';
      $('doneCard').className = 'card done-card show';
      items = [];
      $('fileInput').value = '';
      $('noteInput').value = '';
    } catch (err) {
      showError(err && err.message ? err.message : '上传失败，请稍后重试');
    } finally {
      uploading = false;
      renderList();
    }
  }

  function init() {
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

    // Dropzone & file input
    var dz = $('dropzone');
    var fi = $('fileInput');
    dz.addEventListener('click', function () { if (!uploading) fi.click(); });
    fi.addEventListener('change', function () {
      if (fi.files && fi.files.length) {
        addFiles(fi.files);
        fi.value = '';
      }
    });

    dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('dragover'); });
    dz.addEventListener('drop', function (e) {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
    });

    $('uploadBtn').addEventListener('click', startUpload);
    $('againBtn').addEventListener('click', function () {
      $('doneCard').className = 'card done-card';
      $('mainCard').style.display = 'block';
      $('progressWrap').className = 'progress-wrap';
      showError('');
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
