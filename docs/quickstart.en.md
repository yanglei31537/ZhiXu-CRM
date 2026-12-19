# Try ZhiXu CRM on one computer

[English home](../README.en.md) · [简体中文](quickstart.md) · [Share a company server](install.en.md)

Run the web application and a separate PostgreSQL 17 instance on one computer. Docker builds the Rust engine inside the image. Use Docker with Linux containers and Compose v2. On Windows, Docker Desktop can run in Linux container mode. Use a supported Docker Engine release, version 28 or newer, for [loopback port isolation](https://docs.docker.com/engine/network/port-publishing/).

## 1. Create a private trial

[Download the current source ZIP](https://github.com/yanglei131537-debug/ZhiXu-CRM/archive/refs/heads/main.zip) and extract it. Open a clean terminal in the folder containing `docker-compose.yml` and `Dockerfile`. The initial build downloads container images, npm packages and Rust dependencies.

```sh
docker compose version
docker compose ls -a
```

Use an unused project name throughout. Change `zhixu-trial` in every command if that name or its volumes already exist. Make sure existing shell variables do not override your settings.

Create a plain text file named `.env` in the source root. **Replace all four placeholders before starting.** Never commit or share the file.

```dotenv
APP_ENV=development
APP_PORT=127.0.0.1:3000
AUTH_TRUSTED_ORIGINS=http://127.0.0.1:3000
POSTGRES_PORT=55432
POSTGRES_DB=zhixu_trial
POSTGRES_USER=zhixu_trial
POSTGRES_PASSWORD=<DB_PASSWORD>
DEMO_MODE=false
INITIAL_ADMIN_USERNAME=admin
INITIAL_ADMIN_PASSWORD=<TEMPORARY_PASSWORD>
DATA_ENCRYPTION_KEY=<DATA_KEY>
AUTH_IP_HASH_KEY=<LOGIN_PROTECTION_KEY>
STORAGE_DRIVER=local
```

- Generate three different random 64-character hexadecimal values for the database password and the two keys. Back up the encryption key separately. Keep it stable with its data.
- Use a random 20-character temporary password with upper and lower case letters, digits and a symbol such as `!`, `@`, `_` or `-`. Avoid whitespace, your username and four identical consecutive characters.
- If port 3000 is busy, change the port in `APP_PORT`, `AUTH_TRUSTED_ORIGINS` and both URLs below. If 55432 is busy, change only `POSTGRES_PORT`. Keep both ports private to the host.
- Use fictional data. Email, external models and cloud storage are optional.

## 2. Build, sign in and save a test record

```sh
docker compose -p zhixu-trial config --quiet
docker compose -p zhixu-trial up -d --build
docker compose -p zhixu-trial ps
```

1. Confirm the web port maps to `127.0.0.1:3000`. Open the [readiness check](http://127.0.0.1:3000/api/ready). This applies migrations and creates the first administrator in the empty database. Expect `"status":"ready"` and `"database":"ok"`.
2. Open [ZhiXu CRM](http://127.0.0.1:3000/). Sign in as `admin` with the temporary password and change it. Remove `INITIAL_ADMIN_PASSWORD` from `.env` and run `docker compose -p zhixu-trial up -d` again. Changing the variable cannot reset an existing account.
3. Choose **创建第一家公司** (Create your first company). Use fictional details such as `Trial Company` and test tax ID `TEST00000000000001`. Skip bank details.
4. Open **客户管理** (Customer management), add a fictional customer, refresh and search by name. This confirms the record was saved.

If readiness keeps returning 503, inspect `docker compose -p zhixu-trial logs --tail 60 app postgres` locally. Check password rules, key lengths and database status. Keep raw logs and credentials private. Reapply configuration with `up -d`. An existing PostgreSQL volume retains its original password.

## 3. Stop and resume

```sh
docker compose -p zhixu-trial down
docker compose -p zhixu-trial up -d
```

The same project name reconnects to the saved volumes. Sign in and check the fictional customer is still there. Avoid [`down -v`](https://docs.docker.com/reference/cli/docker/compose/down/), which removes the project's volumes.

For a shared installation, use the [Windows server guide](install.en.md) or [Linux and cloud guide](cloud-deployment.en.md). Keep the trial configuration off the public internet.

## Optional developer check

To test the native engine outside Docker, use a separate clean checkout with Node.js 24.x, npm, Rust 1.94 and the relevant compiler tools. On Windows, install Visual Studio Build Tools with Desktop development with C++ and the Windows SDK.

```sh
npm ci
npm run test:rust
```

This builds the native binary for your platform and runs the Cargo and Node migration engine tests. Keep the source, tests, manifests, lockfile and third-party notices in `native/zhixu-data`. A web build alone can fall back when Cargo is unavailable and does not verify the Rust engine.
