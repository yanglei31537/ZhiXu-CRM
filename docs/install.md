# 公司服务器安装与员工登录

[中文首页](../README.md) · [English](install.en.md) · [只看员工登录](#employee) · [连不上怎么办](#help)

**一家公司只需安装一套服务。** 例如销售在办公室录入订单，仓库在另一层楼用浏览器登录同一个系统。仓库人员刷新后，按各自权限查看订单。员工电脑不需要安装数据库，也不用各自下载源码。

| 你现在有什么 | 从哪里开始 |
| --- | --- |
| 管理员已经告诉我公司网址 | 跳到 [员工登录](#employee) |
| 只有 GitHub 源码，准备部署到 Windows | 从第 1 步开始，准备正式安装包 |
| 已有经过核验的完整 Windows 服务器安装包 | 从 [第 2 步](#host) 开始 |
| 有 Linux 服务器或云主机，希望用网页办公 | 看 [容器部署教程](cloud-deployment.md)，无需 Windows 打包 |
| 想在一台电脑上先试用 | 看 [本机快速试用](quickstart.md)，请勿直接对外开放试用服务 |

## 1. 从源码制作 Windows 安装包

本节由构建人员执行一次。**v1.1.0 的源码 ZIP 不含现成的安装程序。** 请使用独立构建机和全新的源码目录，不要放入业务数据、备份、真实配置或签名私钥。已有安装包可跳过本节。

### 准备源码和工具

[下载源码 ZIP](https://github.com/yanglei131537-debug/ZhiXu-CRM/archive/refs/heads/main.zip) 并解压，打开包含 `package.json` 的目录。使用 Git 也可运行以下命令。

```sh
git clone --depth 1 --branch main https://github.com/yanglei131537-debug/ZhiXu-CRM.git
cd ZhiXu-CRM
```

在 Windows x64 构建机上准备 64 位 Windows PowerShell 5.1、Node.js 24.x 和 npm、Rust 1.94 MSVC 工具链、Visual Studio 2022 Build Tools 的「使用 C++ 的桌面开发」及 Windows SDK。首次构建需要联网获取依赖。在源码根目录运行下列命令，每一步成功后再继续。

```powershell
npm.cmd ci
if ($LASTEXITCODE) { throw 'npm ci failed' }
npm.cmd run build:rust
if ($LASTEXITCODE) { throw 'Rust build failed' }
Get-Help .\deploy\windows\Build-OfflineBundle.ps1 -Full
```

### 生成正式包

另行准备 Windows x64 的 Node.js 24 ZIP、PostgreSQL 17 二进制 ZIP、Caddy 2.10 或更高的 2.x 可执行文件和 WinSW 2.12.x 可执行文件。PostgreSQL 要用二进制压缩包，不能直接传图形安装程序。每个文件都需有独立核验过的 SHA-256。

构建机的个人证书库中应有含私钥的有效代码签名证书。将下面的示例路径改成实际路径，替换全部六个占位符。前四项是 64 位十六进制文件摘要，证书指纹为 40 位十六进制。当前脚本对时间戳服务要求 `http://` 格式，请使用签名机构认可的地址。这与员工登录使用的 HTTPS 地址无关。

```powershell
$bundle = 'C:\ZhiXuBuild\ZhiXuSystem-1.1.0'
$options = @{
    ReleaseTier                    = 'Formal'
    OutputDirectory                = $bundle
    NodeArchive                    = 'C:\ZhiXuInputs\node.zip'
    PostgreSqlArchive              = 'C:\ZhiXuInputs\postgresql.zip'
    CaddyExecutable                = 'C:\ZhiXuInputs\caddy.exe'
    WinSwExecutable                = 'C:\ZhiXuInputs\WinSW-x64.exe'
    NodeArchiveSha256              = '<NODE_SHA256>'
    PostgreSqlArchiveSha256        = '<POSTGRESQL_SHA256>'
    CaddyExecutableSha256          = '<CADDY_SHA256>'
    WinSwExecutableSha256          = '<WINSW_SHA256>'
    PublisherCertificateThumbprint = '<SIGNING_CERT_THUMBPRINT>'
    TimestampServer                = '<APPROVED_TIMESTAMP_URL>'
}
.\deploy\windows\Build-OfflineBundle.ps1 @options
```

[构建脚本](../deploy/windows/Build-OfflineBundle.ps1) 会执行生产构建。输出目录须为空或尚不存在。成功后应能找到 `Install-System.exe`、`Manage-System.exe`、`release.json` 和 `payload\checksums.sha256`。核对发布者、签名、时间戳及清单，在隔离主机试装。将**整个目录**交给服务器管理员，不能单独复制 EXE。签名材料不齐时，可选用上面的 Linux 容器路线，禁止绕过正式包校验。

<a id="host"></a>

## 2. 准备公司服务器

1. 使用 Windows Server 2022 或 2025 桌面体验版，或受支持的 Windows 11 x64 专机。不要使用域控制器。主机要保持开机、不休眠。建议接网线，在路由器上为它保留稳定的内网 IPv4 地址。
2. 预留安装空间，至少取 10 GiB 和「安装包内 `payload` 大小的三倍加 5 GiB」中的较大值。另给数据库、附件和备份留空间。新装时让安装程序创建 `%ProgramData%\ZhiXuSystem`。
3. 在服务器 PowerShell 运行下方命令。新装时正常情况没有输出。有输出表示端口已被占用，先和管理员确认原服务用途。不要停止现有业务服务来抢占端口。

```powershell
Get-NetTCPConnection -State Listen |
    Where-Object { $_.LocalPort -in 443,3000,5432 } |
    Select-Object LocalAddress,LocalPort,OwningProcess
```

员工只需访问服务器的 HTTPS 入口（TCP 443）。应用端口 3000 和数据库端口 5432 留在服务器本机，无需在路由器上做公网映射。

## 3. 安装、首次登录和分配账号

1. 在服务器打开完整交付目录，运行 `Install-System.exe` 并确认管理员授权。按提示安装，等应用、数据库和 HTTPS 检查完成。在「智序系统运维中心」选「1. 查看状态」复核。
2. 管理员在服务器公共桌面找到 `智序企业管理系统-首次登录信息.txt`。默认首次安装地址是 `https://zhixu/`，以实际交接信息为准。立即使用一次性管理员账号登录并改密，删除交接文件及多余副本。公共桌面文件可能被其他本机用户读取。
3. 空库点击「创建第一家公司」。进入「系统设置 → 公司成员」，给每个人分配独立账号及岗位权限。升级后若看不到原公司，请停止录入并核对服务器和数据目录。
4. 确认员工设备能解析公司地址并信任服务器证书。企业可通过内部 DNS 和设备管理统一下发信任配置。配置完成后，直接发网址即可。没有集中管理时，按下一节使用员工访问包。

<a id="employee"></a>

## 4. 员工如何登录

**优先使用浏览器。** 接入获准的办公网络，打开管理员提供的完整网址，例如 `https://zhixu/`。也可用服务器实际配置、证书覆盖的内网地址，例如 `https://192.168.1.10/`。示例 IP 需要替换。确认无证书警告，再用个人账号登录并选择公司。将网址加入收藏夹即可。`localhost` 和 `127.0.0.1` 指员工自己的电脑。

### 首次配置受信地址和证书

如果网管已经配置好，请跳过。**员工访问包**用于在 Windows 上配置访问地址、证书信任和桌面快捷方式。它不安装第二套智序服务。

1. 管理员在服务器运维中心选择「10. 导出员工访问包」。打开本次导出的「智序系统-员工访问包」目录，在该目录的 PowerShell 中查看完整地址和根证书文件摘要。

```powershell
Get-Content -LiteralPath .\server-address.txt
(Get-FileHash -LiteralPath .\root.crt -Algorithm SHA256).Hash
```

2. 管理员通过受控渠道交付完整访问包，通过电话或纸质交接单等另一条可信渠道提供上面两项值。不要把服务器安装包、管理员交接文件或私钥发给员工。
3. 员工核实来源和签名后运行 `Install-Client.exe`。正式包会要求输入单独收到的 64 位 SHA-256 和完整地址（含 `https://` 和末尾的 `/`）。按提示授权。值不一致时请停止并联系管理员。完成后使用桌面入口或浏览器登录。

### 可选的独立桌面窗口

如果喜欢用 App，管理员可在完成第 1 步的构建机上，从源码根目录执行以下命令。输出目录必须尚不存在。浏览器用户无需此步骤。

```powershell
if (-not (Test-Path -LiteralPath .\node_modules\electron\dist\electron.exe)) {
    npm.cmd run desktop:runtime
    if ($LASTEXITCODE) { throw 'Electron runtime unavailable' }
}
.\scripts\Build-Company-Desktop.ps1 -Edition Employee -OutputDirectory 'C:\ZhiXuBuild\Employee'
```

员工收到完整的 `Employee` 目录后，打开 `ZhiXu-Employee.exe`，在「连接公司服务器」填入内网 HTTPS 地址，或导入访问包内的 `ZhiXu-Company-Connection.json`。点「测试连接」→「连接并进入」。下次启动会重用已保存地址。连接文件只带地址，不含账号、密码或证书信任。该客户端限内网地址，单机独立版使用自己的本地数据库。

## 5. 用两台电脑验收

- [ ] 分别用办公室和仓库的电脑登录同一家公司，用两个有相应权限的测试账号。甲新建一条虚构客户记录，乙刷新后搜索到它。乙修改备注，甲刷新后能看到。
- [ ] 用只读账号确认不能修改记录。再从其他获准的 Wi-Fi 重复访问。访客网络应无法连接。
- [ ] 让网管按实际高峰人数试用，核对响应和权限。服务器本机显示正常不能代替员工端验收。
- [ ] 运维中心选择「5. 立即备份」。将数据库、附件及配置纳入备份，另行保管「11. 导出灾难恢复密钥包」的结果。在隔离主机上验证恢复和附件读取，再录入正式数据。

<a id="help"></a>

## 连不上怎么办

| 现象 | 先检查什么 |
| --- | --- |
| 只有仓库 Wi-Fi 不通 | 不要求 Wi-Fi 同名。默认防火墙限制在本地子网。请网管检查网络隔离、路由及服务器防火墙，只允许指定办公网段访问 TCP 443，保留访客隔离。 |
| IP 能连，公司名称打不开 | 检查内部 DNS 或员工访问包中的地址映射。服务器换 IP 后重新核对证书，导出并部署新访问包。 |
| 出现证书警告 | 暂停登录，核对完整地址、证书有效期、受信根及证书覆盖的名称或 IP。不要忽略警告。 |
| 所有人都连不上 | 检查服务器电源、网络和运维中心「查看状态」。必要时选「9. 生成诊断包」，仅在内部排查。 |
| 能登录但记录不见了 | 核对服务器地址、公司、岗位权限及筛选条件。不要新建数据库。 |

在有问题的员工电脑上，用实际服务器 IP 替换示例值，再运行下方命令。`TcpTestSucceeded : True` 只表示端口可达，还需检查证书和登录。

```powershell
Test-NetConnection -ComputerName 192.168.1.10 -Port 443
```

[安装交接与恢复](windows-delivery.md) · [使用手册](user-guide.md) · [安全说明](../SECURITY.md) · [免费自用与禁售许可](../LICENSE)
