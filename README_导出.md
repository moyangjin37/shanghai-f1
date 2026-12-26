# 上海F1 网页版 3.5.18（iOS / GitHub Pages 扁平上传包）

本目录是可直接部署到 HTTPS 静态托管的 iOS / 网页版（PWA），用于
GitHub Pages 等静态托管。

## 上传

1. 把本目录的全部文件（含 `.nojekyll`）覆盖上传到仓库根目录，确认根目录能看到 `index.html`。
2. 仓库 Settings → Pages → Source 选 Deploy from a branch，Branch 选 `main`，目录选 `/ (root)`，保存。
3. 访问固定地址 `https://moyangjin37.github.io/shanghai-f1/`。

## iPhone 安装

用 Safari 打开上述地址 →「分享」→「添加到主屏幕」。首次打开保持联网，等离线缓存完成后再断网使用。

## 公开包说明

- 公开网页使用空的 `relay-config.js`，不包含旧 EMQX 中继密码。
- `f1-usersig.bundle.js` 是公开占位文件，不包含腾讯 IM SecretKey；只有 Android 房主手机生成邀请链接。
- iPhone / 网页玩家在联机大厅通过房主发来的邀请链接加入，不能自行建房。
- 更新网页资源时请覆盖同名文件，并提高 `service-worker.js` 中的 `CACHE_NAME`。本包为 `3.5.18`，缓存名见该文件。
