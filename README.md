# PanHub 网盘聚合

PanHub 是运行在飞牛 fnOS 上的多网盘聚合工具，**仅管理员可用**。它把阿里云盘、天翼云盘、115 网盘、123 云盘、UC 网盘和夸克网盘放进一个文件视图，并提供浏览、搜索、下载到 NAS、上传、任务管理和自动增量更新。

![PanHub 聚合文件首页](docs/screenshots/aggregate-home.png)

## 功能

- **聚合根目录**：根目录混合显示已勾选的网盘；主区域复选框可筛选来源，每一项带有来源标记。
- **单源下级目录**：进入任一文件夹后只显示该网盘该目录，不再混入其他网盘。
- **跨网盘搜索**：在已勾选的已连接网盘中搜索全部可访问目录，结果保留来源。
- **下载到 NAS**：管理员通过飞牛官方“应用共享授权”为应用新增系统级或共享目录，确认后系统自动为 PanHub 应用用户授予目录 ACL。已经授权过的目录直接从下载弹窗的目标下拉框选择。
- **每次下载重新选目录**：不保存默认下载目录；手动下载和新建自动更新计划都需要明确选择 `targetId`。
- **网盘操作**：浏览、新建文件夹、上传、重命名、删除；浏览器上传/下载采用流式处理。
- **下载任务**：暂停、继续、重试、重新开始、删除；`.panhub.part` 支持断点续传，成功后原子改名。
- **闲忙时规则**：按网盘设置多个忙时时段、星期和跨午夜范围，忙时自动暂停、闲时自动继续。
- **统一并发限制**：一个并行下载任务数设置作用于全部网盘，手动任务与计划更新共享额度。
- **自动更新**：每天定时或按分钟间隔，把来源目录的新增/变化文件增量下载到计划指定目录。页面显示计划的下次运行时间，已完成任务显示实际完成时间。

![设置页](docs/screenshots/settings.png)

![自动更新页](docs/screenshots/schedules.png)

## 下载与安装

### 安装包

前往 [GitHub Releases](https://github.com/Brian099/panhub/releases/latest) 下载最新的 `panhub-<版本号>.fpk`。

系统要求：

- 飞牛 fnOS `1.2.0401` 或更高版本（官方文件授权 JS SDK 要求）
- fnOS 的 `nodejs_v22` 应用依赖

在 fnOS 应用中心手动安装 FPK，或使用应用中心 CLI 安装。发布包为本地开发者证书签名，fnOS 可能显示本地签名风险提示；请仅从本仓库的 Releases 下载并核对 SHA-256。

安装时仅展示应用包自带的《PanHub 使用许可与免责声明》：本应用使用非官方接口，部分功能可能受限或随时不可用，请遵守各网盘服务商的使用规范；数据无价，本应用不对网盘数据提供保全、恢复或备份义务。不再提供额外的安装说明步骤或强制同意开关。卸载向导提供“同时删除 PanHub 应用数据”开关，**默认关闭**，即保留账号登录态、任务、计划和设置；只有管理员主动开启才会删除应用私有数据。云端文件与已下载到 NAS 的文件不受卸载影响。

### 首次使用

1. 以 fnOS 管理员安装并打开桌面上的 **PanHub 网盘聚合**，或访问网关路径 `/app/panhub`。应用入口设置为仅管理员可见。
2. 在左侧点击“连接账号”，按对应网盘方式扫码或导入登录。
3. 绑定后，在“聚合文件”首页顶部的网盘复选框中选择要显示在聚合根目录的来源。
4. 选择文件后点击“下载到 NAS”，在弹窗中选择或新授权保存目录。
5. 设置页可调整统一并行下载数量和各网盘闲忙时；自动更新页可管理增量计划。

下载弹窗中，已授权目录始终可从目标下拉框直接选择。`pickSharedFile` 系统选择器只用于新增授权：fnOS 原生会禁用已经授权的目录，只允许选择尚未授权的目录，因此需要新增位置时点击“新增目录授权…”即可。

**夸克网盘首次连接分两步**：第一步点击“打开夸克授权页面”，在浏览器中登录并获取授权码（若页面显示授权码，则粘贴到弹窗提交），这一步不显示二维码；绑定成功后第二步才显示手机扫码的“网页版授权”二维码。官方 CLI 通道对单文件有 50 MiB 限制；超过 50 MiB 的文件由适配器自动回退到网页版直链下载，因此第二次授权是必要的。已绑定但缺少网页版授权的用户，可点击左侧“夸克网盘 → 账号 → 网页版授权”补做，不需要解除绑定。

## 权限与数据

- 应用入口 `allUsers=false` 且 `control.accessPerm=readonly`，仅 fnOS 管理员可见；应用以独立应用用户 `panhub` 运行，数据保存在应用私有目录。
- 使用 fnOS **应用共享授权**：申请 `trim.file.sharedAccess`、`trim.file.userAcl`、`trim.file.path`，目录选择调用 `pickSharedFile` / `openAppAuth('pickSharedFile')`，后端用 `getSharedAccessibleFolders` 查询，不再使用普通用户个人授权 `userAccess`。
- 目录内部路径转换为语义路径后展示；前端只使用不透明 `targetId` 和 `targetLabel`，任务响应不返回 `targetPath`。
- 每次写入前重新检查目录仍在授权列表且可写；授权移除或失效时任务会明确失败，不会绕过 ACL。
- 网盘登录态仅保存在当前 NAS 的应用私有数据中；仓库不包含任何账号凭据、NAS 地址、日志或签名私钥。
- 浏览器上传先写入 PanHub 私有暂存目录，子进程路径校验只放行 `TRIM_SANDBOX_ROOTS` 指定的暂存根。

## 架构

```text
panhub/
  manifest                   fnOS 应用清单
  config/{privilege,resource} 运行用户与开放 API Scope
  cmd/main                    fnOS 生命周期入口
  app/server/index.mjs        HTTP/Unix Socket 路由、统一接口、搜索
  app/server/config.mjs       任务、统一并发调度、计划、增量清单
  app/server/fnos.mjs         fnOS 授权目录、ACL、路径转换
  app/server/sidecars.mjs     六个适配器子进程管理（仅 loopback）
  app/server/providers/*      六个网盘后端适配器
  app/public/                 原生 HTML/CSS/JS 前端与授权回调
  app/ui/images/              fnOS 桌面图标
  ICON*.PNG                   fnOS 应用图标
```

主进程使用 Node.js 原生 HTTP 服务，通过统一网关 Unix Socket 对外提供服务；前端不需要构建工具。适配器由主进程在随机 loopback 端口启动并反向代理。

## 从源码构建

发布包使用 `fnpack` 构建：

```powershell
.\fnpack.exe build -d .\panhub --key .\developer.key --cert .\developer.crt
```

`developer.key`、`developer.crt` 和 `fnpack.exe` 不随仓库提供，需要使用你自己的 fnOS 开发证书与打包工具。生成文件为当前目录的 `panhub.fpk`。

## 已知限制

- 六个网盘适配器基于对应服务的非官方消费端接口整合，不是各网盘官方开放平台；上游接口变化、风控或暂停可能导致对应来源不可用。
- 夸克官方 CLI/开放接口单文件 50 MiB 限制由上游决定；PanHub 沿用原始夸克 FPK 的网页版直链回退，需要有效的网页版授权。若网页版登录态过期，重新扫码授权即可。
- 百度网盘未并入：其官方 FPK 是闭源 ELF 与官方 SDK 架构，与这里的 Node 适配器不同。
- 自动更新的“增量”只新增或更新变化文件，不删除本地多出的文件。
- 浏览器下载支持文件流与 Range；文件夹只能下载到 NAS。
- 卸载会移除 fnOS 目录授权。卸载向导的“同时删除 PanHub 应用数据”默认关闭：关闭时保留私有账号、任务、计划与设置；主动开启时卸载脚本清除应用数据目录。无论开关如何，都不会删除云端文件或已下载到 NAS 的文件。

## 第三方组件

仓库包含从原网盘适配器发布包取得的服务端 bundle，以及官方 `@trimjs/web-app` 前端 SDK。权利归属与说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

使用前请阅读 [PanHub 使用许可与免责声明](LICENSE)。第三方适配器、SDK 等组件不属于该声明范围，仍以其各自原发布者授权为准，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
