# Windows 安装与交接

本指南面向自行构建和部署智序企业管理系统的维护人员。版本目录名示例为 'ZhiXuSystem-2.2.0'。源码仓库不提供签名证书、运行时安装介质、预设口令或用户数据。使用及分发须遵守仓库根目录的许可，禁止直接或间接收费。

## 2.2 正式本地版

使用锁定依赖，在独立空目录构建。设置 `ZHIXU_BUILD_RUNTIME_RESOURCES` 指向包含 `runtime-manifest.json` 的已核验运行时目录，设置 `ZHIXU_BUILD_ELECTRON_DIST` 指向 Electron 45.2.3 的 Windows x64 分发目录。也可以按构建脚本准备完整的离线服务包和匹配的 Visual C++ 运行库。

```powershell
$build = 'D:\ZhiXuBuild\Local-2.2.0'
node scripts/build-local-desktop.mjs prepare $build --webpack
node scripts/build-local-desktop.mjs stage $build
npm exec --yes --package=electron-builder@26.18.0 -- electron-builder --projectDir "$build\desktop" --config "$build\electron-builder.json" --win nsis --x64 --publish never
node scripts/audit-local-package.mjs "$build\installer\win-unpacked\resources"
```

首次启动时按提示修改临时密码。普通快捷方式打开当前 Windows 用户的 `ZhiXu-Local` 目录。需要保留旧工作区时，请在快捷方式的目标路径后添加空格和 `--independent-workspace`，单独使用 `ZhiXu-Local-2.2-Independent`。两个目录位于 `%APPDATA%` 下，数据不会自动合并。公司多人共用请按[公司服务器安装教程](install.md)部署。

## 2.1 独立体验版

如仅需试用，请在独立构建目录执行 `node scripts/build-local-desktop.mjs prepare "<绝对目录>" --preview`，再使用相同目录执行 `stage`。重新构建快照时仍需传 `--preview`。本机须先具备锁定的构建依赖，以及脚本要求的已核验运行时。使用生成的 electron-builder 配置并关闭自动发布。完成后运行 `node scripts/audit-local-package.mjs "<资源目录>"`，再在隔离临时目录运行 `scripts/verify-local-desktop.mjs`。

独立体验版使用单独的应用标识 `cn.zhixu.trial21` 和 `%APPDATA%\ZhiXu-CRM-Trial-2-1`。不要选择现有系统的安装目录。正式本地版不加预览标志，企业共享版按[服务器安装指南](install.md)部署。

### 验收中文安装路径

请在最终交付目录做首次启动测试，至少覆盖含中文和空格的资源路径。仅在英文构建目录测试可能遗漏初始化错误。验证脚本会直接加载交付包中的启动代码与后台进程，请仅使用本次构建且已核验的资源。

```powershell
$env:ZHIXU_VALIDATION_ROOT = Join-Path $env:TEMP 'zhixu-validation'
$run = Join-Path $env:ZHIXU_VALIDATION_ROOT ("全新用户 " + [guid]::NewGuid().ToString('N'))
node scripts/verify-local-desktop.mjs "D:\应用 测试\Windows-免安装\resources" $run
```

将示例路径替换为实际交付包的 `resources`。验证使用新目录，保留演练结果。只在首次初始化需要时，程序才为 PostgreSQL 自带的 `share` 文件创建临时英文路径，用完即移除。现有数据库目录保持原位。测试后还应从主程序确认登录界面出现，窗口有响应不足以证明初始化成功。

## 选择部署方式

| 使用场景 | 入口 | 数据位置 |
| --- | --- | --- |
| 一台电脑独立使用 | [本地独立版使用说明](本地独立版使用说明.txt) | 当前 Windows 用户的本机数据目录 |
| 多人使用同一套数据 | 服务端安装包中的 `Install-System.exe` | 服务器统一保管 |
| 员工访问已部署的服务器 | 管理员导出的员工访问包中的 `Install-Client.exe` | 使用服务器上的公司数据 |

本文下列步骤面向多人共用的服务器。独立版采用自己的启动和备份流程，不使用服务器公共桌面的交接文件。

## 构建前准备

阅读 [Windows 构建说明](../deploy/windows/README.md)，检查 `deploy/windows/Build-OfflineBundle.ps1` 的参数和预检要求。使用与目标 Windows 架构一致的受信运行时，独立核验来源与文件摘要。妥善保管签名私钥，只在受控构建环境中调用签名工具。检查第三方组件的许可及随附声明。

正式包使用 Formal 模式。构建后检查签名、时间戳和清单，使用独立的干净系统验证安装、升级、备份与恢复。测试包仅限隔离环境。请勿把构建机的数据目录、账户、证书私钥或真实配置打入安装包。

## 服务端的首次安装

1. 准备专用 Windows 主机，安排稳定的局域网地址、足够的磁盘空间和独立的备份位置。控制本机用户登录权限。只向授权设备开放必要的访问入口。
2. 核对安装包签名，以管理员权限运行 `Install-System.exe`。按提示完成安装，等待服务就绪，然后打开运维中心检查数据库、应用和 HTTPS 状态。
3. 首次安装的交接文件位于 Windows 公共桌面，默认路径为 `C:\Users\Public\Desktop\智序企业管理系统-首次登录信息.txt`。如果系统重定向了桌面，以安装提示为准。普通本机用户也能读取此文件，请由管理员现场完成交接。
4. 使用一次性管理员凭据登录并按提示设置新密码。修改成功后临时密码立即失效。删除交接文件及不再需要的副本，切勿把它包含在员工访问包、问题截图或聊天记录中。
5. 空库点击「创建第一家公司」，填写公司资料，为每名员工分配独立账号和所需权限。已有部署升级后先检查原有公司和账户，发现意外空库请停止录入并核对数据目录。

## 员工访问

从服务器运维中心导出员工访问包，只通过受控渠道交给授权人员。安装前核对目标服务器、证书来源和安装包签名。员工电脑运行 `Install-Client.exe` 并按提示完成授权。打开桌面入口，核对公司的身份和当前账号。

员工入口连接公司服务器。离开公司网络或服务停止时，客户端无法使用服务器数据。证书警告、地址变化或登录失败时，请先核对访问包、网络和服务器状态。不要关闭证书检查或在员工电脑上另建空库。移除访问入口可使用 `Remove-Client.exe`。

## 维护与恢复

通过服务器的 `Manage-System.exe` 打开运维入口。升级前记录版本、备份时间和恢复所需的配置。备份应覆盖数据库、附件及相应密钥。密钥和备份分开保管，在隔离主机验证恢复和解密，抽查客户、订单、金额与附件是否对应。

维护期间暂停业务写入。升级后复查登录、公司隔离、员工权限、历史订单、库存流水和备份任务。遇到异常时保留故障现场，确认数据库结构与应用版本兼容后再恢复。不要用旧版程序直接连接结构已变化的数据库，也不要用空库替换现有数据。

日常操作参见[用户指南](user-guide.md)。
