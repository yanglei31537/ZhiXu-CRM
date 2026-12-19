# Install one Windows server for the whole company

[English home](../README.en.md) · [简体中文](install.md) · [Employee sign-in](#employee) · [Troubleshooting](#help)

**Employees can use a browser.** Install the business application and database once on the server. Sales and warehouse staff use the same address and separate accounts. Their roles determine which records they can view or edit.

| What you have | Where to start |
| --- | --- |
| A company URL from your administrator | [Employee sign-in](#employee) |
| A source download from GitHub | Step 1, building a Windows installer |
| A complete, verified Windows server bundle | [Step 2, preparing the host](#host) |
| A Linux server or cloud VM | [Container installation](cloud-deployment.en.md). No Windows build required. |
| One computer for evaluation | [Local trial](quickstart.en.md). Keep the trial private to that computer. |

## 1. Build the Windows installation bundle

A release engineer does this once. **The v1.2.0 source ZIP does not include prebuilt installers.** Use a clean build machine and a fresh source directory. Keep company files, backups, real settings and signing keys out of the source tree.

### Get the source and tools

[Download the ZIP](https://github.com/yanglei131537-debug/ZhiXu-CRM/archive/refs/heads/main.zip) and open the extracted folder that contains `package.json`. Alternatively, use Git.

```sh
git clone --depth 1 --branch main https://github.com/yanglei131537-debug/ZhiXu-CRM.git
cd ZhiXu-CRM
```

Use 64-bit Windows PowerShell 5.1 on x64 Windows. Install Node.js 24.x with npm, Rust 1.94 with the MSVC toolchain, Visual Studio 2022 Build Tools with Desktop development with C++ and the Windows SDK. The first build needs network access for dependencies. From the repository root, run each command and stop if any step fails.

```powershell
npm.cmd ci
if ($LASTEXITCODE) { throw 'npm ci failed' }
npm.cmd run build:rust
if ($LASTEXITCODE) { throw 'Rust build failed' }
Get-Help .\deploy\windows\Build-OfflineBundle.ps1 -Full
```

### Create a signed bundle

Obtain the Windows x64 Node.js 24 ZIP, PostgreSQL 17 binaries ZIP, Caddy 2.x executable (2.10 or later) and WinSW 2.12.x executable. Use the PostgreSQL binary archive instead of the interactive installer. Independently verify the SHA-256 digest for each file.

Use a valid code-signing certificate with its private key in the Windows Personal certificate store. Adjust the paths and replace all six placeholders. The first four values are 64-digit hexadecimal file digests. The certificate thumbprint is 40 hexadecimal digits. The build script expects an `http://` timestamp service URL approved by your signing authority. Employees still use HTTPS for CRM access.

```powershell
$bundle = 'C:\ZhiXuBuild\ZhiXuSystem-1.2.0'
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

The [bundle script](../deploy/windows/Build-OfflineBundle.ps1) builds the production app. Use an empty or new output directory. Expect `Install-System.exe`, `Manage-System.exe`, `release.json` and `payload\checksums.sha256`. Verify the publisher, signatures, timestamps and manifest. Test on an isolated host and transfer the **entire directory** to the administrator. If you lack signing materials, consider the Linux container route. Keep signature checks enabled.

<a id="host"></a>

## 2. Prepare the company server

1. Use Windows Server 2022 or 2025 with Desktop Experience, or a supported dedicated Windows 11 x64 PC. Avoid domain controllers. Keep the server awake and online. Prefer Ethernet and reserve a stable private IPv4 address on the router.
2. Allow the greater of 10 GiB or three times the `payload` size plus 5 GiB for installation. Reserve additional space for records, attachments and backups. Let the installer create `%ProgramData%\ZhiXuSystem`.
3. Run the following in PowerShell on the server. For a new installation, expect no results. Investigate port conflicts with the administrator before continuing. Leave existing business services running.

```powershell
Get-NetTCPConnection -State Listen |
    Where-Object { $_.LocalPort -in 443,3000,5432 } |
    Select-Object LocalAddress,LocalPort,OwningProcess
```

Employees need only the HTTPS endpoint on TCP 443. Keep application port 3000 and database port 5432 local to the server. No public port forwarding is needed.

## 3. Install, sign in and create accounts

1. In the verified bundle, run `Install-System.exe` and approve the administrator prompt. Wait for the app, database and HTTPS checks. Open the operations center (智序系统运维中心) and choose **1. 查看状态** to check service status.
2. Find `智序企业管理系统-首次登录信息.txt` on the server's public desktop. The default address for a new installation is `https://zhixu/`. Use the actual handover URL. Immediately sign in with the one-time administrator credentials, change the password and remove the handover file and copies. Other local users may be able to read it.
3. On an empty database, select **创建第一家公司** (Create your first company). In **系统设置 → 公司成员** (System settings → Company members), assign separate accounts and roles. If an existing company disappears after an upgrade, stop entering data and check the server and data directory.
4. Make sure employee devices can resolve the server name and trust its certificate. IT can configure internal DNS and distribute trust centrally. In that case, just share the company URL. Otherwise, use the Windows access pack below.

<a id="employee"></a>

## 4. Employee sign-in

**Start with a browser.** Connect to an authorized office network and open the full address from IT, for example `https://zhixu/`. A private URL such as `https://192.168.1.10/` also works if the server is configured for that IP and its certificate covers it. Replace the example address. If the browser shows a certificate warning, stop and contact IT. Sign in with your own account, select the company and bookmark the page. On your PC, `localhost` and `127.0.0.1` refer to your own computer.

### One-time address and certificate setup

Skip this if IT has already configured access. The Windows access pack sets up certificate trust, address mapping and a desktop shortcut. It does not install another CRM server.

1. On the server, choose **10. 导出员工访问包** (Export employee access pack) in the operations center. Open PowerShell in the newly exported `智序系统-员工访问包` folder. Get the address and root certificate file digest there.

```powershell
Get-Content -LiteralPath .\server-address.txt
(Get-FileHash -LiteralPath .\root.crt -Algorithm SHA256).Hash
```

2. Distribute the complete pack over a controlled channel. Give employees the two values over a separate trusted channel, such as a phone call or paper handover. Keep server installers, administrator credentials and private keys private.
3. Verify the source and signature, then run `Install-Client.exe` on the employee PC. The formal installer prompts for the independently supplied 64-digit SHA-256 and the full URL including `https://` and the trailing `/`. Stop if the values disagree. Approve the verified setup and open the browser or shortcut.

### Optional desktop app

If staff want separate desktop windows, an administrator can build the app on the step 1 build machine. Run this from the source root with a new output path. Browser users can skip this step.

```powershell
if (-not (Test-Path -LiteralPath .\node_modules\electron\dist\electron.exe)) {
    npm.cmd run desktop:runtime
    if ($LASTEXITCODE) { throw 'Electron runtime unavailable' }
}
.\scripts\Build-Company-Desktop.ps1 -Edition Employee -OutputDirectory 'C:\ZhiXuBuild\Employee'
```

Distribute the complete `Employee` directory. Open `ZhiXu-Employee.exe` and enter the company HTTPS address under **连接公司服务器**, or import `ZhiXu-Company-Connection.json` from the access pack. Select **测试连接** (Test connection), then **连接并进入** (Connect). The app remembers the address on restart. The file provides an address only. It cannot grant account access or certificate trust. This client accepts private network destinations. The standalone local edition uses a separate local database.

## 5. Verify the installation with two computers

- [ ] Sign in to the same company with two authorized test accounts on separate office and warehouse computers. Create a fictional customer on one, search for it after refreshing the other and edit a note. Refresh the first computer to confirm the change.
- [ ] Verify that a read-only user cannot edit. Repeat on each approved Wi-Fi network. Guest networks should remain isolated.
- [ ] Test with the expected peak number of users. A successful check on the server alone cannot verify employee access.
- [ ] Choose **5. 立即备份** (Back up now). Cover the database, attachments and settings. Store the output of **11. 导出灾难恢复密钥包** (Export recovery keys) separately. Test a restore and open an attachment on an isolated host before going live.

<a id="help"></a>

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Only the warehouse Wi-Fi fails | Network names can differ. The firewall defaults to the local subnet. Check routing and isolation. Allow only approved office subnets to reach TCP 443. Keep guests isolated. |
| The IP works but the name fails | Check internal DNS or the access pack's name mapping. After an IP change, check certificate coverage and redistribute a fresh pack. |
| Certificate warning | Stop. Check the address, expiration, trusted root and names or IPs on the certificate. Never bypass the warning. |
| Everyone is offline | Check power, network and service status. Option **9. 生成诊断包** generates diagnostics for internal review only. |
| Records appear to be missing | Check the server, company, permissions and filters before entering data. Do not initialize another database. |

On the affected Windows client, substitute the actual server IP. `TcpTestSucceeded : True` confirms TCP connectivity only. Verify HTTPS and sign-in as well.

```powershell
Test-NetConnection -ComputerName 192.168.1.10 -Port 443
```

[User guide in Chinese](user-guide.md) · [Security notes in Chinese](../SECURITY.md) · [License](../LICENSE)
