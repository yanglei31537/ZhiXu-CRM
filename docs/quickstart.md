# 智序 CRM 本机快速试用

[中文首页](../README.md) · [English](quickstart.en.md) · [全公司共用一台服务器](install.md)

按本文可在本机启动 CRM 网页版和独立的 PostgreSQL 17 实例，完成首次登录并录入一条虚构客户记录。Docker 镜像构建时会编译 Rust 数据引擎，宿主机只需支持 Linux 容器的 Docker 和 Compose v2。Windows 用户可使用 Docker Desktop 的 Linux 容器模式。本文不涉及 Windows 桌面安装包制作或生产部署。

## 1. 准备独立环境

[下载主分支源码](https://github.com/yanglei131537-debug/ZhiXu-CRM/archive/refs/heads/main.zip) 并解压。进入包含 `docker-compose.yml` 和 `Dockerfile` 的目录。首次构建需要下载容器镜像、npm 包和 Rust 依赖。建议使用仍受支持的 Docker Engine 28 或更高版本，参阅 [Docker 端口发布说明](https://docs.docker.com/engine/network/port-publishing/)。

```sh
docker compose version
docker compose ls -a
```

下文用 `zhixu-trial` 作为项目名。如果已有同名项目，请将所有命令中的项目名换成未用过的名称，避免复用原有数据卷。请使用干净的终端，避免已有同名环境变量覆盖配置。

在源码根目录新建 `.env`，填入以下内容。**先替换四个尖括号占位符**，再启动服务。不要提交或分享此文件。

```dotenv
APP_ENV=development
APP_PORT=127.0.0.1:3000
AUTH_TRUSTED_ORIGINS=http://127.0.0.1:3000
POSTGRES_PORT=55432
POSTGRES_DB=zhixu_trial
POSTGRES_USER=zhixu_trial
POSTGRES_PASSWORD=<数据库随机密码>
DEMO_MODE=false
INITIAL_ADMIN_USERNAME=admin
INITIAL_ADMIN_PASSWORD=<仅供首次登录的随机密码>
DATA_ENCRYPTION_KEY=<数据加密密钥>
AUTH_IP_HASH_KEY=<独立的登录保护密钥>
STORAGE_DRIVER=local
```

- 用密码管理器分别生成数据库密码及两项密钥，三者各用 **64 位随机十六进制字符**。请单独备份数据加密密钥，已有数据卷要沿用原密钥。
- 管理员临时密码建议用 20 位随机字符，包含大小写字母、数字和特殊符号。特殊符号可选 `!`、`@`、`_`、`-`，避免环境文件转义问题。密码中不要出现空格、用户名或连续四个相同字符。
- 网页和数据库端口仅供本机使用。若 3000 已被占用，请同步更改 `APP_PORT`、`AUTH_TRUSTED_ORIGINS` 和下文访问地址中的端口。若 55432 已被占用，只需更改 `POSTGRES_PORT`。Compose 会构造容器内部数据库连接地址。
- 这次试用无需配置云存储、邮件或外部模型。请只录入虚构数据。

## 2. 构建、启动和首次登录

```sh
docker compose -p zhixu-trial config --quiet
docker compose -p zhixu-trial up -d --build
docker compose -p zhixu-trial ps
```

1. 确认网页端口映射到 `127.0.0.1:3000`。打开 [就绪检查](http://127.0.0.1:3000/api/ready)。该请求会在新数据库中运行迁移并初始化管理员。响应中应看到 `"status":"ready"` 和 `"database":"ok"`。
2. 进入 [智序 CRM](http://127.0.0.1:3000/)，用 `admin` 和刚设置的临时密码登录，按提示修改密码。初始化完成后可以从 `.env` 删除 `INITIAL_ADMIN_PASSWORD` 这一行，再运行 `docker compose -p zhixu-trial up -d` 使变更生效。更改此变量无法重置已有账号的密码。
3. 如果公司列表为空，点击「创建第一家公司」。公司全称可填「智序功能演示公司」，税号可填仅用于本地测试的 `TEST00000000000001`。不需要填写银行账户。
4. 进入试用公司，在客户管理中新增一条虚构记录。刷新页面并按名称搜索，确认能找到刚保存的客户。

若就绪检查持续返回 503，可在本机检查 `docker compose -p zhixu-trial logs --tail 60 app postgres`。先核对密码格式、密钥长度和数据库服务状态。请勿公开原始日志、完整配置或连接字符串。修正 `.env` 后重新执行 `up -d`。已初始化的 PostgreSQL 数据卷会保留原数据库密码。

## 3. 暂停与恢复

```sh
docker compose -p zhixu-trial down
docker compose -p zhixu-trial up -d
```

第一条停止服务并保留数据库和本地文件卷，第二条使用同一项目名恢复服务。重新登录后应仍能搜到测试客户。请勿给 `down` 添加 `-v`，该选项会删除数据卷。

## 开发者可选检查

如需在宿主机单独验证 Rust 引擎，准备 Node.js 24.x、npm、Rust 1.94 及相应的系统编译工具。Windows 的 MSVC 工具链需安装 Visual Studio Build Tools 的 C++ 桌面开发组件和 Windows SDK。在另一份干净源码中运行以下命令。

```sh
npm ci
npm run test:rust
```

该命令构建当前平台的 `native/bin/zhixu-data`（Windows 带 `.exe`），再运行 Cargo 测试和 Node 迁移引擎测试。原生构建需保留 `native/zhixu-data` 内的源码、测试、清单、锁文件和第三方声明。仅运行 `npm run build` 时，缺少 Cargo 可能触发回退，因此网页构建成功不能证明 Rust 引擎已通过测试。
