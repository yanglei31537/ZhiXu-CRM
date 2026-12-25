# Linux 服务器与云主机安装

[中文首页](../README.md) · [English](cloud-deployment.en.md) · [Windows 公司服务器](install.md)

一台 Linux 主机运行智序，一个私有 PostgreSQL 实例保存业务记录，主机上的反向代理提供 HTTPS。员工通过浏览器访问同一个公司网址。这条路线适用于有服务器管理经验的团队。只在办公室使用时，可将入口限制在内网或企业 VPN 内。

**以下示例用于全新部署。** 仓库根目录的 `docker-compose.yml` 用于本机试用，会自行拼接连接地址并启动自带数据库。仅在根目录 `.env` 填写 `DATABASE_URL` 不会让它改用云数据库。请把下文的配置单独存放。

## 1. 先备好主机、数据库和域名

- 主机需要 Docker Engine 28 或更高的受支持版本、Compose v2、Git 和 curl。示例使用同机的 Caddy 2.10+（2.x）作为 HTTPS 入口。公司已有 HTTPS 网关时可使用等效配置。
- 创建独立的空 PostgreSQL 17 数据库和专用账号，允许账号对该库执行应用迁移所需的建表和更新操作。数据库应支持证书验证，容器可通过私有网络访问。只允许应用来源连接。不要使用正式业务库试装。
- 将公司域名指向 HTTPS 入口并准备匹配的证书和私钥。示例使用保留域名。对员工仅开放受控 HTTPS，阻止外部访问 3000 和 5432。先限制为管理员访问，待验收后再放行员工。
- 从干净目录构建。不要把配置、密钥、数据库或备份放入构建目录。

```sh
git clone --depth 1 --branch main https://github.com/yanglei31537/ZhiXu-CRM.git
cd ZhiXu-CRM
docker build -t zhixu-crm:2.2.0-local .
docker compose ls -a
docker volume ls
```

确认 `zhixu-company` 项目名和 `zhixu-company_files` 卷名未被占用。若已存在，新装时选择新名字并替换后续所有命令中的项目名。升级已有系统时请先阅读本文末尾的发布顺序。

## 2. 创建独立运行目录

在源码目录之外创建仅管理员可访问的空目录，权限设为 `700`。进入该目录，创建 `server.env`，权限设为 `600`。用安全编辑器填写下列内容，替换所有尖括号、主机、用户名、数据库名和域名。不要把真实值放进命令行或聊天记录。

```dotenv
APP_ENV=production
DEMO_MODE=false
DATABASE_URL=postgresql://zhixu_app:<DB_PASSWORD>@db.internal.example.com:5432/zhixu
DB_SSL_MODE=verify-full
DB_SSL_CA=<CA_PEM_ON_ONE_LINE>
AUTH_TRUSTED_ORIGINS=https://crm.example.com
AUTH_COOKIE_SECURE=true
DATA_ENCRYPTION_KEY=<DATA_KEY>
AUTH_IP_HASH_KEY=<LOGIN_PROTECTION_KEY>
INITIAL_ADMIN_USERNAME=admin
INITIAL_ADMIN_PASSWORD=<TEMPORARY_PASSWORD>
STORAGE_DRIVER=local
LOCAL_STORAGE_PATH=/app/data/storage
```

- `DATABASE_URL` 使用与证书匹配的数据库主机名。密码中的特殊字符需要做 URL 编码。连接串不要添加 `sslmode` 等覆盖 [node-postgres TLS 配置](https://node-postgres.com/features/ssl) 的参数。
- `DB_SSL_CA` 填数据库 CA 的 PEM 文本，用字面量 `\n` 代替换行，不是证书路径。若证书链已受容器内 Node.js 信任，可省略此行。保留 `verify-full`。
- 两项密钥分别生成 64 位随机十六进制字符，安全备份，勿随意更换。管理员临时密码用 20 位随机字符，包含大小写、数字和特殊字符（可用 `!@_-`），避开用户名、空格和连续四个相同字符。
- 在同一运行目录新建 `compose.yaml`，仅启动应用。命名卷用于持久保存附件，请另做备份。

```yaml
services:
  app:
    image: zhixu-crm:2.2.0-local
    restart: unless-stopped
    env_file:
      - ./server.env
    ports:
      - "127.0.0.1:3000:3000"
    volumes:
      - files:/app/data
volumes:
  files: {}
```

## 3. 启动并核对数据库

以下命令都在包含新 `compose.yaml` 和 `server.env` 的运行目录执行。先核实连接目标，`/api/ready` 会执行迁移并在空库创建管理员。

```sh
chmod 600 server.env
docker compose -p zhixu-company config --quiet
docker compose -p zhixu-company up -d --no-build --pull never
docker compose -p zhixu-company ps
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/ready
```

`/api/health` 仅检查进程。等待应用启动后，`/api/ready` 应返回 `"status":"ready"` 和 `"database":"ok"`。若持续返回 503，在本机查看 `docker compose -p zhixu-company logs --tail 60 app`。重点核对 DNS、数据库权限、CA、密钥及密码格式，禁止公开原始日志。

## 4. 配置网页入口并交给员工

将下面的示例站点合入**同一台主机**的 [Caddy 配置](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)，替换域名和证书路径。不要覆盖已有站点。让代理在同机访问 [绑定回环地址的应用端口](https://docs.docker.com/engine/network/port-publishing/)。先用 `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` 检查配置，再按现有服务管理方式重载。公司若使用内部 CA，需先统一下发证书信任。

```caddyfile
crm.example.com {
    tls /etc/caddy/crm.crt /etc/caddy/crm.key
    request_body {
        max_size 22MB
    }
    reverse_proxy 127.0.0.1:3000
}
```

用实际 HTTPS 网址登录，立即修改管理员密码。点「创建第一家公司」，在「系统设置 → 公司成员」分配个人账号。删除 `server.env` 中的 `INITIAL_ADMIN_PASSWORD` 一行，再执行以下命令应用变更。

```sh
docker compose -p zhixu-company up -d --no-build --pull never
curl -fsS http://127.0.0.1:3000/api/ready
```

重新登录检查改密生效。用两台设备验证记录共享、岗位权限和附件读写。完成备份与恢复演练后，分享正式网址。公网域名请用浏览器访问。Windows 的独立员工 App 限内网地址，Windows 运维中心也不负责管理 Linux 服务。

## 日常维护

- 暂停用 `docker compose -p zhixu-company stop`，恢复用 `docker compose -p zhixu-company start`。操作前确认运行目录和项目名。不要删除 [持久卷](https://docs.docker.com/engine/storage/volumes/)。
- 数据库、附件卷、配置和密钥都需备份，密钥分开保管。高峰前检查代理超时、流量限制、错误率和磁盘告警，参见 [安全验收与应急处理](security-checks.md)。

## 投产核对表

本文适用于有权自行部署智序的维护人员。源码使用和分发受仓库根目录许可约束，禁止直接或间接收费。部署者应自行核对基础设施、第三方组件与外部服务的使用条件。首次体验可先阅读[本机快速试用](quickstart.md)。

## 网络和持久化

- 通过受控 HTTPS 入口提供应用，限定允许访问的用户和设备。应用、PostgreSQL 和附件存储之间应使用受限网络。不要把数据库端口或管理入口直接暴露到公网。
- 为每个环境安排独立数据库、密钥和附件存储。容器文件系统随实例替换可能丢失，应持久化业务文件并检查读写权限。多实例部署前单独验证文件共享、任务调度和重复处理行为。
- 准备备份、恢复演练和版本回退方案。恢复范围应包括数据库、附件及解密所需密钥。将密钥与数据备份分开保管。

## 运行参数

在受控环境中注入配置。不要将真实值写进源码、镜像、构建日志、示例或问题报告。

| 参数 | 部署时核对 |
| --- | --- |
| `APP_ENV`、`DEMO_MODE` | 正式环境分别使用 `production`、`false` |
| `DATABASE_URL`、`DB_SSL_MODE`、`DB_SSL_CA` | 仅连接指定数据库，优先使用 `verify-full` 并核实可信证书和主机名 |
| `AUTH_TRUSTED_ORIGINS` | 只列实际使用的 HTTPS 来源，核实代理转发和安全 Cookie |
| `DATA_ENCRYPTION_KEY`、`AUTH_IP_HASH_KEY` | 分别生成高强度、相互独立且稳定的密钥。未经迁移验证不要直接更换数据密钥 |
| `INITIAL_ADMIN_USERNAME`、`INITIAL_ADMIN_PASSWORD` | 空库首次初始化使用。管理员创建后移除初始密码变量，完成首次登录改密 |
| `MIGRATIONS_PATH` | 使用自定义目录时确保与所部署的迁移文件一致 |

## 发布顺序

1. 在隔离环境从锁文件和源代码构建，核对运行平台、原生引擎、静态资源和 `drizzle-postgres` 迁移目录。避免把本机数据库或配置文件复制进镜像。
2. 用独立数据库验证启动、迁移和首次登录。检查 `db/runtime.ts` 中的初始化流程。升级前先做可恢复备份，控制写入和并发启动，确保只有指定部署执行结构迁移。
3. 完成管理员改密和公司初始化，分别用不同角色核对公司隔离、授权、客户及订单操作、附件读写和备份。默认关闭未授权的外部服务。
4. 监测错误率、请求耗时、连接池、磁盘和备份执行情况。日志与监控中屏蔽身份信息、业务正文和密钥。生产启用前验证恢复过程。

出现故障时，先限制新的写入，再核实应用版本、数据库结构和附件版本。涉及不兼容的结构变化时，在隔离环境恢复一致的快照并验证后再切换。不要仅回退应用镜像就假定数据库也已回退。
