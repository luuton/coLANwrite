# Windows 便携版

内置 Node.js 运行时、生产依赖与已构建前端，目标电脑不需要安装 Node/npm。

## 构建

在开发机（Node.js 22.6+）执行：

```powershell
npm run build:client
npm run portable
```

脚本会：

1. 复制服务端、共享包和前端 `dist`
2. 只安装服务端所需的生产依赖
3. 把共享包预编译成 JS，避免 Node 对 `node_modules` 内 TypeScript 的限制
4. 复制当前 `node.exe`
5. 生成启动脚本并打包 zip

产物：

```text
release/coLANwrite-portable-win-x64/
release/coLANwrite-portable-win-x64.zip
```

实测 zip 约 42 MB，解压后约 120 MB（以实际构建为准）。

## 使用

解压后双击 `coLANwrite.cmd`：

- 首次运行会在根目录 `certs/` 生成本地 CA（`ca.pem`）与服务器证书
- 运行 `trust-cert.cmd` 一次即可信任本地 CA
- 自动创建 `config/admin-token.txt`
- 自动打开 `https://localhost:8443/`
- 数据保存在 `data/`，证书保存在 `certs/`（与 `app/` 分离）

其他文件：

| 文件/目录 | 作用 |
| --- | --- |
| `trust-cert.cmd` | 把本地 CA（`certs\ca.pem`）导入当前用户信任库，只需一次 |
| `renew-cert.cmd` | 强制重签服务器证书（保留 CA）；加 `--reset-ca` 可重置 CA |
| `config/port.txt` | 可选，修改端口，例如 `9090` |
| `config/admin-token.txt` | `/admin` 管理令牌 |
| `certs/` | 本地 CA 与服务器证书；升级时保留，避免所有设备重新信任 |
| `data/` | 房间数据；升级时保留 |

校园网每次启动 IP 不同时无需手动操作：服务启动及运行期间会自动用同一 CA 重签服务器证书，
`ca.pem` 不变，已信任的设备无需重新导入。

**升级便携版**：只替换 `app/`、`coLANwrite.cmd`、`trust-cert.cmd` 等程序文件，保留根目录的
`certs/`、`data/`、`config/`。旧版把证书放在 `app/packages/server/certs/` 的，新版启动器会在
首次运行时自动把其中的 CA 与证书复制到根目录 `certs/`。

停止服务：关闭启动窗口或 `Ctrl+C`。

## 兼容性

- Windows 10/11，x64；ARM64 构建机会生成 `win-arm64`
- 不再依赖 junction，可放在 NTFS、exFAT 或 FAT32 磁盘
- 首次运行需要可写目录（证书、配置、数据）
- 未签名 `node.exe`，SmartScreen 可能提示一次
- 本地 CA 仍需要客户端信任一次；正式部署建议用受信任证书
- 便携版默认是完整服务（页面 + 协同 + 信令 + API），不是仅信令模式

## GitHub Actions 自动发行

工作流：`.github/workflows/release.yml`（Windows runner）

触发方式：

1. 推送 tag：

```bash
# 先同步 package.json 的 version（当前为 0.5.0）
git tag v0.5.0
git push origin v0.5.0
```

2. 手动运行 workflow，可填写 `release_tag`：
   - 留空：只产出 Actions artifact
   - 填写：构建后上传到对应 GitHub Release

工作流会：

- `npm ci`、typecheck、构建前端
- 运行 `scripts/package-portable.ps1`
- 生成 `SHA256SUMS.txt`
- 上传 artifact（保留 90 天左右，取决于仓库设置）
- 在 tag 触发时创建或更新 GitHub Release，附上 zip 与校验和

### GitHub Releases 与 GitHub Pages

- **GitHub Releases**：放二进制文件（便携版 zip），有版本、下载计数、校验和。这是正确位置。
- **GitHub Pages**：只能托管静态网页，不能运行 Node 协同服务；本项目前端还需要后端，因此不适合承载便携版。
  如需展示页，可以另外做一个只链接 Releases 的静态页。

### 版本约定

- tag 建议与 `package.json` 的 `version` 一致，当前为 `0.5.0` ↔ `v0.5.0`（通用记作 `vX.Y.Z` ↔ `X.Y.Z`）
- Release 说明由 GitHub 自动生成（`--generate-notes`）
- 同名 Release 重复上传使用 `--clobber` 覆盖附件

## 未包含

- Windows 代码签名（会触发 SmartScreen）
- 自动更新
- 校验和之外的供应链签名
- 后台服务/开机自启
- Linux 或 macOS 运行时（需在对应平台单独构建）
