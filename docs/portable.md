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

实测 zip 约 42 MB，解压后约 120 MB。

## 使用

解压后双击 `coLANwrite.cmd`：

- 首次运行会生成 TLS 证书
- 自动创建 `config/admin-token.txt`
- 自动打开 `https://localhost:8443/`
- 数据保存在 `data/`

其他文件：

| 文件 | 作用 |
| --- | --- |
| `trust-cert.cmd` | 把自签名证书导入当前用户信任库 |
| `renew-cert.cmd` | 换网络/IP 后重新生成证书 |
| `config/port.txt` | 可选，修改端口，例如 `9090` |
| `config/admin-token.txt` | `/admin` 管理令牌 |

停止服务：关闭启动窗口或 `Ctrl+C`。

## 兼容性

- Windows 10/11，x64；ARM64 构建机会生成 `win-arm64`
- 不再依赖 junction，可放在 NTFS、exFAT 或 FAT32 磁盘
- 首次运行需要可写目录（证书、配置、数据）
- 未签名 `node.exe`，SmartScreen 可能提示一次
- 自签名证书仍需要客户端信任；正式部署建议用受信任证书
- 便携版默认是完整服务（页面 + 协同 + 信令 + API），不是仅信令模式

## GitHub Actions 自动发行

工作流：`.github/workflows/release.yml`（Windows runner）

触发方式：

1. 推送 tag：

```bash
# 先同步 package.json 的 version
git tag v0.2.0
git push origin v0.2.0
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

- tag 建议与 `package.json` 的 `version` 一致，例如 `v0.2.0` ↔ `0.2.0`
- Release 说明由 GitHub 自动生成（`--generate-notes`）
- 同名 Release 重复上传使用 `--clobber` 覆盖附件

### 未包含

- Windows 代码签名（会触发 SmartScreen）
- 自动更新
- 校验和之外的供应链签名

## 不包含

- 自动更新
- 代码签名
- 后台服务/开机自启
- Linux 或 macOS 运行时（需在对应平台单独构建）
