# Erugo EXIF-Drop Addon（免登录原图直传 + EXIF 校验 + 永久多通道管理 + 简体中文）

本目录包含基于 `Erugo v0.4.0` 的轻量增强部署套件，面向「避免微信/QQ 压缩图片和丢失 EXIF/GPS」的自托管原图传输场景。

## 核心功能

1. **原生简体中文语言包（`resources/js/i18n/zh.json`）**
   - 完整覆盖全部 1,117 条界面文案，在右上角语言切换器与系统设置中新增 `简体中文`（🇨🇳）。
   - `UpdateGeneralSettingsRequest.php` 已放行 `default_language = zh`。
2. **独立免登录纯中文上传页（`https://<domain>/<slug>`）**
   - 无需注册、无需输密码，且不跳转首页，永不闪出登录界面、不覆盖管理员登录态。
   - 自动检测微信 / QQ 内置浏览器并引导改用系统浏览器（Safari / Chrome）。
   - 内置 iPhone 原图保 EXIF 选图步骤（照片图库 → 左下角「选项」→ 打开「位置」+ 格式选「当前」）。
   - 本地加载 `exifr`（不依赖外网 CDN），选图即检并实时提示 **`✓ 完整 EXIF`** / **`⚠ 缺少 GPS`** / **`⚠ 缺少 EXIF`**，支持逐张移除重选。
   - 前端直接按原始二进制字节走 Erugo 原生 **TUS 1.0.0（20 MB 分片）** 上传至后端，突破 Cloudflare 免费版 100 MB 单请求限制，未来支持大视频和原件直传，上传完成自动投递至管理员的「我的分享（反向分享）」。
3. **管理员前端多链接可视化管理（`🔗 永久传图通道`）**
   - 复用 Erugo 管理员鉴权（仅管理员可见可操作，访客与匿名请求返回 `401/403`）。
   - 支持在前端随时新增、复制、改备注、暂停/启用、删除任意多个永久短链（如 `/drop`、`/trip2026`），即时生效，无需修改 DNS 或重启 Nginx。
   - 引导卡片与通道按钮均支持桌面鼠标与手机触屏 120fps 自由拖动（`translate3d`）与本地位置记忆。

## 快速部署

1. 在宿主机准备目录（默认 `/opt/erugo`）：
   ```bash
   sudo mkdir -p /opt/erugo/{storage,public-build,patches,scripts,minter,exif-guard,nginx}
   ```
2. 编译包含简体中文的前端产物并放入 `/opt/erugo/public-build`：
   ```bash
   npm ci && npm run build
   cp -r public/build/* /opt/erugo/public-build/
   chown -R 1000:1000 /opt/erugo/public-build
   ```
3. 复制本目录文件到 `/opt/erugo/`，并下载 `exifr` 到 `/opt/erugo/exif-guard/exifr.lite.umd.js`：
   ```bash
   curl -fsSL https://cdn.jsdelivr.net/npm/exifr@7.1.3/dist/lite.umd.js -o /opt/erugo/exif-guard/exifr.lite.umd.js
   ```
4. 安装并启动本地发券与管理服务（仅监听 `127.0.0.1:18442`）：
   - 按需在 `erugo-drop-minter.service` 中设置环境变量 `DROP_PUBLIC_ORIGIN=https://your-domain.example` 与 `DROP_DEFAULT_SLUG=drop`。
   ```bash
   sudo cp minter/erugo-drop-minter.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now erugo-drop-minter.service
   ```
5. 启动 Erugo 与前置 Nginx 反代（监听 `127.0.0.1:18440`，可接入 Cloudflare Tunnel 或上游反代）：
   ```bash
   cd /opt/erugo && sudo docker compose up -d
   ```
