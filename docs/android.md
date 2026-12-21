# Android App（Capacitor）

当前为 **debug APK**：内置前端静态资源，使用系统 WebView 加载。

## 产物

```text
android/app/build/outputs/apk/debug/app-debug.apk   约 8 MB（以实际构建输出为准）
```

- 包名：`io.github.luuton.colanwrite`
- minSdk：26
- compileSdk / targetSdk：37
- 签名：Android Debug（仅用于本地安装/测试）

## 工具链

- JDK 21
- Android SDK platform 37
- build-tools 37.0.0
- platform-tools（adb）
- Gradle 9.8.2（wrapper）
- Node.js 24+（Capacitor 9 CLI）

环境变量（以下为示例本机路径，请按实际安装位置替换）：

```powershell
$env:JAVA_HOME="D:\android-toolchain\jdk-21.0.13.1+2"
$env:ANDROID_SDK_ROOT="D:\android-toolchain\android-sdk"
```

`android/local.properties` 指向 SDK 目录，已被 gitignore。

## 构建

```powershell
npm run build:client
npx cap sync android
npm run android:build
```

`android:build` 调用 `scripts/build-android.ps1`：

- 默认最大等待 **600 秒**
- `--no-daemon` 构建，不保留常驻 Gradle daemon
- 超时后 `taskkill /T /F` 结束进程树
- 结束后清理残留 `java.exe`（GradleDaemon）
- 失败时输出最后 30 行日志

可选参数：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-android.ps1 -TimeoutSec 300
```

## 图标与启动图

Android 图标和启动图由网页/PWA 图标生成，源文件在 `assets/`：

```text
assets/icon-only.png        1024×1024，传统图标
assets/icon-foreground.png  1024×1024，自适应图标前景
assets/icon-background.png  1024×1024，自适应图标背景
assets/splash.png           2732×2732，亮色启动图
assets/splash-dark.png      2732×2732，暗色启动图
```

修改后重新生成并构建：

```powershell
npx @capacitor/assets generate --android
npx cap sync android
npm run android:build
```

## 原生适配

- 原生环境跳过 PWA Service Worker 注册
- Android 网络安全配置允许系统证书与用户安装的 CA
- 不允许明文 HTTP，后端必须 HTTPS
- 首次使用需要在 App 内「服务」面板的「服务地址」设置中填写后端地址（保存后自动重新加载）

## 已知限制

- 未做代码签名；release 需要 keystore
- 未做首次启动引导弹窗，目前依赖 App 内「服务」面板的「服务地址」设置
- 邀请链接：App 内无法自动获取局域网地址，需手填可达地址或改用短码/网页端
- P2P 在 WebView 中可能受 mDNS 混淆影响，跨设备优先服务器模式
- 截至 2026-12-13，本轮未在真机/模拟器上做安装验证（当时本机无设备；后续如有真机验证再更新此说明）

## 后续

- 原生后端地址引导页
- 前后台切换自动重连
- 邀请流程减少手动填写可达地址，或与短码/网页端更好配合
- release keystore 与签名流程
