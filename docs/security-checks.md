# 发布前安全检查与异常流量处理

[中文首页](../README.md) · [English](#english) · [数据边界](../SECURITY.md)

本页适用于包含 `test:security` 的主分支。旧的 `v1.1.0` 标签保留首次发布时的源码。更新 GitHub 不会改变已经安装的服务。先在隔离副本验证，再安排维护窗口、备份和升级。

## 每次发布前

在有 Node.js 24.x 和 npm 的干净源码目录中执行以下命令。先检查 `package.json` 中有 `test:security`。安装依赖需要访问软件源，检查本身无需公司数据库、云模型、邮箱或目标网址。

```sh
npm ci
npm run test:security
```

保留提交号、时间、通过数、失败数和跳过数。出现失败或意外跳过时先查原因。测试会使用内存中的虚构数据、本机回环服务和源码检查，不能用通过数量推算并发人数或带宽容量。

| 范围 | 如何验收 |
| --- | --- |
| 登录保护 | 用模拟时钟跨过计数窗口，限制期内返回 429，到期恢复。处理失败也释放并发名额。 |
| 请求大小 | 过大的登录 JSON 在进入数据库前返回 413。登录上限只适用于登录，业务上传按各自规则执行。 |
| 权限与会话 | 检查跨公司数据边界、岗位授权、修改请求的来源以及密码和会话规则。部分检查为源码断言，上线前仍需用不同角色验收。 |
| 文件、邮件与 AI | 检查头像大小与像素、附件读取、并发上限、失败后释放资源、邮件参数和错误脱敏。使用模拟依赖，不发送真实邮件或模型请求。 |
| 部署 | 核对 Windows 安装和运维生成的入口限制，验证员工连接配置与失败处理。正式包还需验证签名、证书、备份和恢复。 |

## 服务器上线前

- 内部办公优先使用内网或公司 VPN。只允许授权设备访问 HTTPS。应用和数据库端口留在受控网络内。外部代理须覆盖来自客户端的非可信转发头，避免把任意请求头作为真实来源。
- Windows 新构建的安装包和运维工具会生成 [Caddy 资源限制](https://caddyserver.com/docs/caddyfile/options)。已有服务器请先核对实际生效的配置。Linux 用户可在现有 Caddyfile **唯一的全局配置块**中合并下面的 `servers` 设置，保留已有的其他选项。核对慢速网络、登录、上传和长报表，验证配置后再重载。此处为项目起始值，实际容量需要单独验收。

```caddyfile
{
    servers {
        timeouts {
            read_header 15s
            read_body 5m
            idle 90s
        }
        max_header_size 64KiB
    }
}
```

- 多个服务进程各自计数。需要跨实例限流时，在统一入口增加请求和连接配额，并在云服务商处确认上游防护及应急联络方式。共享出口的员工可能会被识别为同一来源，上线前验证交接班集中登录。
- 在隔离环境用正常业务流程验收登录、查询、保存、附件、备份和恢复。记录正常高峰时段的响应时间、429、5xx、CPU、内存、数据库连接、磁盘和带宽。对照历史基线设置告警。遇到持续错误、资源告警或写入异常就暂停演练，先恢复服务。
- 保护数据库、附件和加密密钥。密钥分开保管，在隔离主机实测恢复。不要把真实记录、令牌、诊断包或密钥上传到 GitHub。

## 异常发生时

1. **先判断范围。** 记录时间和版本，区分单个 Wi-Fi、所有员工、特定功能和上游网络故障。在受控运维端核对服务状态和指标。`/api/health` 只说明进程存活，`/api/ready` 可能执行数据库迁移，勿作无条件探测。
2. **优先保证办公。** 暂缓非紧急批量任务，按预案在网关限制异常流量，保留受控的管理员入口。带宽被占满时联系运营商或云服务商启用上游防护。应用内限流无法单独解决链路拥塞。
3. **保护数据。** 如有异常写入迹象，暂停相关写入并留存受控日志，核对账号和会话。先检查已有单据再决定是否重试，避免重复入账。
4. **逐步恢复。** 检查登录、权限、同一记录的跨设备读取、附件和备份。确认错误率及响应恢复后逐步放开，在内部记录原因与改进项。公开反馈仅含脱敏信息。

参阅 [OWASP 拒绝服务防护建议](https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Cheat_Sheet.html)。

<a id="english"></a>

## Security checks and incident response

[English home](../README.en.md) · [Company server](install.en.md) · [Linux and cloud](cloud-deployment.en.md)

Use a clean checkout of the current branch with Node.js 24.x. The original `v1.1.0` tag predates the new check. Installing dependencies requires access to package sources. Run `npm ci` and `npm run test:security`. Record the commit, time, pass count, failures and skips. Resolve failures and unexpected skips before release.

The suite uses simulated time, test records, loopback fixtures and source assertions. It checks login cooldown and recovery, bounded requests, permission boundaries, file handling, service configuration and desktop access. Passing these checks does not establish traffic capacity or DDoS resistance. Updating the repository does not patch installed instances.

- Allow only authorized HTTPS access. Keep the app and database private. Trust forwarding headers only from controlled proxies. Validate browser sign-in, access restrictions, uploads and restore procedures on an isolated installation.
- The [Caddy settings](https://caddyserver.com/docs/caddyfile/options) above set header, body and idle timeouts and a header size limit. Merge the `servers` options into the existing global block. Validate before reload. Check the active configuration on existing servers. Test slow connections and company-wide sign-in behind shared gateways.
- Application limits are per process. Enforce shared quotas at the gateway where needed. Arrange upstream traffic protection with the network or cloud provider. Record normal latency, HTTP 429 and 5xx rates, CPU, memory, disk, database pool usage and bandwidth. Set alerts using that baseline.
- During an incident, identify the affected networks and services. Pause nonessential batch jobs, preserve administrative access and use approved gateway controls. Escalate link saturation to the provider. If writes may be affected, pause them and reconcile records before retrying.
- Restore access gradually after checking accounts, permissions, records, attachments, backups and error rates. Keep sensitive logs private. See the [OWASP denial of service prevention guide](https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Cheat_Sheet.html).
