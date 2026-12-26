# 上海F1 网页版 3.5.4（扁平上传包）

本目录是可直接部署到 HTTPS 静态托管的网页版（PWA），用于 GitHub Pages 等静态托管。

- 网页版地址已固定为 `https://moyangjin37.github.io/shanghai-f1/`，Android APK 3.5.4 的房主设置里不再提供修改入口。
- iPhone / 网页玩家不能自己建房，需要 Android 3.5.4 房主在联机大厅生成邀请链接，然后用 Safari 打开链接加入。
- 一、上传：把本目录的全部文件和 `.nojekyll` 放在仓库根目录，确认根目录能看到 `index.html`。
- 二、开启 Pages：仓库 Settings → Pages → Source 选 Deploy from a branch，Branch 选 `main`，目录选 `/ (root)`，Save；等待后访问上面的地址。
- 三、公开文件不包含旧 EMQX 中继密码，也不包含腾讯 IM SecretKey。腾讯 IM SecretKey 只在房主手机上填写，用于生成短期邀请签名。
- 更新时请覆盖同名文件，并提高 `service-worker.js` 的 `CACHE_NAME` 版本。
