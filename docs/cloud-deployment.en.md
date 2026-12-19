# Install ZhiXu on a Linux server or cloud VM

[English home](../README.en.md) · [简体中文](cloud-deployment.md) · [Windows server](install.en.md)

Run one application container, connect it to private PostgreSQL and put an HTTPS proxy on the host. Employees use the same URL in their browsers. For internal access, keep the site on the company network or VPN. This guide assumes an administrator can manage Linux, PostgreSQL and TLS.

**Use a fresh database for this installation.** The repository's `docker-compose.yml` starts its own PostgreSQL service and constructs its own connection string. Adding `DATABASE_URL` to the trial `.env` alone will not switch to a managed database. Use the separate deployment directory below.

## 1. Prepare the host, database and domain

- Use a supported Docker Engine release (28 or later), Compose v2, Git and curl. The example uses Caddy 2.x (2.10 or later) on the same host. You can use an equivalent HTTPS gateway.
- Create an empty PostgreSQL 17 database and a dedicated role with permission to run schema migrations in that database. Allow connections only from the app over a private network. Check that the database supports verified TLS and that the container can reach it.
- Point your company hostname to the proxy and obtain the matching certificate and private key. Replace the example domains below. Limit initial HTTPS access to administrators. Keep ports 3000 and 5432 inaccessible from outside.
- Build from a clean directory. Keep all settings, keys, data and backups outside the build context.

```sh
git clone --depth 1 --branch main https://github.com/yanglei131537-debug/ZhiXu-CRM.git
cd ZhiXu-CRM
docker build -t zhixu-crm:1.2.0-local .
docker compose ls -a
docker volume ls
```

Use an unused project name and volume. If `zhixu-company` or `zhixu-company_files` already exists, pick a new name for a fresh installation and change every command accordingly. See the upgrade guidance below before changing an existing system.

## 2. Create a private deployment directory

Outside the source tree, create a new administrator-only directory with mode `700`. Work in that directory for the remaining steps. Create `server.env` with mode `600`. Use a secure editor. Replace all placeholders, hostnames, user and database names. Keep secrets out of shell history, public logs and chat.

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

- Use the database hostname on its certificate. URL-encode special characters in the database password. Omit connection-string SSL parameters such as `sslmode` to preserve [node-postgres TLS settings](https://node-postgres.com/features/ssl).
- Supply the CA certificate as PEM text with literal `\n` for line breaks in `DB_SSL_CA`. A file path will not work. Omit that line if Node.js in the container already trusts the chain. Keep `verify-full`.
- Use two independent random 64-digit hexadecimal keys. Back them up securely and keep them stable. Generate a random 20-character administrator password with mixed case, a digit and a symbol such as `!@_-`. Avoid the username, spaces and four identical characters in a row.
- In the same deployment directory, save the following as `compose.yaml`. It starts only the app and persists attachments in a named volume. Back up the volume separately.

```yaml
services:
  app:
    image: zhixu-crm:1.2.0-local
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

## 3. Start the service and check readiness

Run these commands from the directory with your new `compose.yaml` and `server.env`. Check the database target first. The readiness request applies migrations and creates the administrator on an empty database.

```sh
chmod 600 server.env
docker compose -p zhixu-company config --quiet
docker compose -p zhixu-company up -d --no-build --pull never
docker compose -p zhixu-company ps
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/ready
```

`/api/health` checks the process only. Once startup completes, look for `"status":"ready"` and `"database":"ok"` from `/api/ready`. If it keeps returning 503, inspect `docker compose -p zhixu-company logs --tail 60 app` locally. Check DNS, database grants, the CA, key lengths and password rules. Keep raw logs private.

## 4. Set up HTTPS and invite the team

Merge this site into the [Caddy configuration](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) **on the same host**. Replace the domain and certificate paths. Preserve existing sites. This proxy reaches the [loopback-only port](https://docs.docker.com/engine/network/port-publishing/). Validate with `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`, then reload using your service manager. If you use a company CA, distribute trust to employee devices first.

```caddyfile
crm.example.com {
    tls /etc/caddy/crm.crt /etc/caddy/crm.key
    request_body {
        max_size 22MB
    }
    reverse_proxy 127.0.0.1:3000
}
```

Sign in at the actual HTTPS URL and immediately change the administrator password. Choose **创建第一家公司** (Create your first company), then **系统设置 → 公司成员** (System settings → Company members). Assign separate accounts. Remove the `INITIAL_ADMIN_PASSWORD` line from `server.env` and reapply the configuration.

```sh
docker compose -p zhixu-company up -d --no-build --pull never
curl -fsS http://127.0.0.1:3000/api/ready
```

Sign in again. Check record sharing, permissions and attachment access on two computers. Complete a backup and restore rehearsal before sharing the URL. Use a browser for public domain names. The optional Windows employee app accepts private network addresses. The Windows operations center does not manage Linux services.

## Operations and upgrades

- Use `docker compose -p zhixu-company stop` and `docker compose -p zhixu-company start` in the deployment directory to suspend and resume service. Preserve the [named volume](https://docs.docker.com/engine/storage/volumes/).
- Back up PostgreSQL, attachments, settings and keys. Store keys separately. Verify a restore on an isolated host. Test upgrades against a copy, pause writes during migration and check compatibility before rollback. Reverting only the image may leave the schema incompatible.
- Monitor latency, errors, connection pool usage, disk capacity and backups. Test request limits and timeouts before opening access. See [security checks](security-checks.md#english). For multiple replicas, verify shared file access and scheduled job coordination separately.
- Follow the [license](../LICENSE). Internal self-hosting is allowed. Charging other organizations for hosting, deployment or support is prohibited.
