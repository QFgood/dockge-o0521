<div align="center" width="100%">
    <img src="./frontend/public/icon.svg" width="128" alt="" />
</div>

# Dockge

A fancy, easy-to-use and reactive self-hosted docker compose.yaml stack-oriented manager.

[![GitHub Repo stars](https://img.shields.io/github/stars/louislam/dockge?logo=github&style=flat)](https://github.com/louislam/dockge) [![Docker Pulls](https://img.shields.io/docker/pulls/louislam/dockge?logo=docker)](https://hub.docker.com/r/louislam/dockge/tags) [![Docker Image Version (latest semver)](https://img.shields.io/docker/v/louislam/dockge/latest?label=docker%20image%20ver.)](https://hub.docker.com/r/louislam/dockge/tags) [![GitHub last commit (branch)](https://img.shields.io/github/last-commit/louislam/dockge/master?logo=github)](https://github.com/louislam/dockge/commits/master/)

<img src="https://github.com/louislam/dockge/assets/1336778/26a583e1-ecb1-4a8d-aedf-76157d714ad7" width="900" alt="" />

View Video: https://youtu.be/AWAlOQeNpgU?t=48

## ⭐ Features

- 🧑‍💼 Manage your `compose.yaml` files
  - Create/Edit/Start/Stop/Restart/Delete
  - Update Docker Images
- ⌨️ Interactive Editor for `compose.yaml`
- 🦦 Interactive Web Terminal
- 🕷️ (1.4.0 🆕) Multiple agents support - You can manage multiple stacks from different Docker hosts in one single interface
- 🏪 Convert `docker run ...` commands into `compose.yaml`
- 📙 File based structure - Dockge won't kidnap your compose files, they are stored on your drive as usual. You can interact with them using normal `docker compose` commands

<img src="https://github.com/louislam/dockge/assets/1336778/cc071864-592e-4909-b73a-343a57494002" width=300 />

- 🚄 Reactive - Everything is just responsive. Progress (Pull/Up/Down) and terminal output are in real-time
- 🐣 Easy-to-use & fancy UI - If you love Uptime Kuma's UI/UX, you will love this one too

![](https://github.com/louislam/dockge/assets/1336778/89fc1023-b069-42c0-a01c-918c495f1a6a)

## 🔧 How to Install

Requirements:
- [Docker](https://docs.docker.com/engine/install/) 20+ / Podman
- (Podman only) podman-docker (Debian: `apt install podman-docker`)
- OS:
  - Major Linux distros that can run Docker/Podman such as:
     - ✅ Ubuntu
     - ✅ Debian (Bullseye or newer)
     - ✅ Raspbian (Bullseye or newer)
     - ✅ CentOS
     - ✅ Fedora
     - ✅ ArchLinux
  - ❌ Debian/Raspbian Buster or lower is not supported
  - ❌ Windows (Will be supported later)
- Arch: armv7, arm64, amd64 (a.k.a x86_64)

### Basic

- Default Stacks Directory: `/opt/stacks`
- Default Port: 5001

```
# Create directories that store your stacks and stores Dockge's stack
mkdir -p /opt/stacks /opt/dockge
cd /opt/dockge

# Download the compose.yaml
curl https://raw.githubusercontent.com/louislam/dockge/master/compose.yaml --output compose.yaml

# Start the server
docker compose up -d

# If you are using docker-compose V1 or Podman
# docker-compose up -d
```

Dockge is now running on http://localhost:5001

### Advanced

If you want to store your stacks in another directory, you can generate your compose.yaml file by using the following URL with custom query strings.

```
# Download your compose.yaml
curl "https://dockge.kuma.pet/compose.yaml?port=5001&stacksPath=/opt/stacks" --output compose.yaml
```

- port=`5001`
- stacksPath=`/opt/stacks`

Also, once compose is generated/downloaded, add the `PUID` and `PGID` section below to your compose `environment:` section to set stack ownership, otherwise default is `root`

```
      # Both PUID and PGID must be set for it to do anything
      - PUID=1000 # Set the stack file/dir ownership to this user
      - PGID=1000 # Set the stack file/dir ownership to this group
```

Interactive compose.yaml generator is available on: 
https://dockge.kuma.pet

### -OR-
Copy and paste your compose from the following:

If you want to store your stacks in another directory, you can change the `DOCKGE_STACKS_DIR` environment variable and volumes.

compose:
```
services:
  dockge:
    image: louislam/dockge:1
    restart: unless-stopped
    ports:
      # Host Port:Container Port
      - 5001:5001
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/app/data
        
      # If you want to use private registries, you need to share the auth file with Dockge:
      # - /root/.docker/:/root/.docker

      # Stacks Directory
      # Your stacks directory in the host (The paths inside container must be the same as the host)
      # ⚠️ If you did it wrong, your data could end up be written into a wrong path.
      # ✔️ CORRECT EXAMPLE: - /my-stacks:/my-stacks (Both paths match)
      # ❌ WRONG EXAMPLE: - /docker:/my-stacks (Both paths do not match)
      - /opt/stacks:/opt/stacks
    environment:
      # Tell Dockge where your stacks directory is
      - DOCKGE_STACKS_DIR=/opt/stacks
      # Both PUID and PGID must be set for it to do anything
      - PUID=1000 # Set the stack file/dir ownership to this user
      - PGID=1000 # Set the stack file/dir ownership to this group
```

## How to Update

```bash
cd /opt/dockge
docker compose pull && docker compose up -d
```

## Screenshots

![](https://github.com/louislam/dockge/assets/1336778/e7ff0222-af2e-405c-b533-4eab04791b40)


![](https://github.com/louislam/dockge/assets/1336778/7139e88c-77ed-4d45-96e3-00b66d36d871)

![](https://github.com/louislam/dockge/assets/1336778/f019944c-0e87-405b-a1b8-625b35de1eeb)

![](https://github.com/louislam/dockge/assets/1336778/a4478d23-b1c4-4991-8768-1a7cad3472e3)


## Motivations

- I have been using Portainer for some time, but for the stack management, I am sometimes not satisfied with it. For example, sometimes when I try to deploy a stack, the loading icon keeps spinning for a few minutes without progress. And sometimes error messages are not clear.
- Try to develop with ES Module + TypeScript

If you love this project, please consider giving it a ⭐.


## 🗣️ Community and Contribution

### Bug Report
https://github.com/louislam/dockge/issues

### Ask for Help / Discussions
https://github.com/louislam/dockge/discussions

### Translation
If you want to translate Dockge into your language, please read [Translation Guide](https://github.com/louislam/dockge/blob/master/frontend/src/lang/README.md)

### Create a Pull Request

Be sure to read the [guide](https://github.com/louislam/dockge/blob/master/CONTRIBUTING.md), as we don't accept all types of pull requests and don't want to waste your time.

## FAQ

#### "Dockge"?

"Dockge" is a coinage word which is created by myself. I originally hoped it sounds like `Dodge`, but apparently many people called it `Dockage`, it is also acceptable.

The naming idea came from Twitch emotes like `sadge`, `bedge` or `wokege`. They all end in `-ge`.

#### Can I manage a single container without `compose.yaml`?

The main objective of Dockge is to try to use the docker `compose.yaml` for everything. If you want to manage a single container, you can just use Portainer or Docker CLI.

#### Can I manage existing stacks?

Yes, you can. However, you need to move your compose file into the stacks directory:

1. Stop your stack
2. Move your compose file into `/opt/stacks/<stackName>/compose.yaml`
3. In Dockge, click the " Scan Stacks Folder" button in the top-right corner's dropdown menu
4. Now you should see your stack in the list

#### Is Dockge a Portainer replacement?

Yes or no. Portainer provides a lot of Docker features. While Dockge is currently only focusing on docker-compose with a better user interface and better user experience.

If you want to manage your container with docker-compose only, the answer may be yes.

If you still need to manage something like docker networks, single containers, the answer may be no.

#### Can I install both Dockge and Portainer?

Yes, you can.

## Others

Dockge is built on top of [Compose V2](https://docs.docker.com/compose/migrate/). `compose.yaml`  also known as `docker-compose.yml`.

### Dashboard

The overview provides a launcher for manual links and URLs declared under a stack's
`x-dockge.urls`. Manage links, groups, display settings and stack link overrides
from **Quick Links**. The settings menu also links to these controls. Manual
links and display preferences are stored in `dashboard.json` in Dockge's data
directory; stack URLs remain in the Compose file. Back up this file together
with the rest of the data directory. If it becomes invalid, Dockge preserves it
and displays a warning; restore or move the file before saving changes.

Only HTTP and HTTPS links are accepted. Dashboard status is based on Dockge's
stack state, not an HTTP availability check. Container counts use Dockge's
existing Compose service status data. No server-side URL probing is performed.

For a local smoke-test stack, copy `tests/fixtures/dashboard-demo` into the
configured stacks directory and run `docker compose up -d` there. Its web port
is bound to loopback and is intended for testing only. The `x-dockge.urls`
entry uses the Docker host's loopback address; adjust it if the browser runs on
another machine. On a new isolated Dockge instance, the optional
`tests/cloud-smoke.mjs` script exercises first-time setup, login, Stack URL
aggregation, running-container count and config validation. It creates a test
account and must not be run against an existing installation. Set
`DOCKGE_TEST_URL` if the test instance is not at `http://127.0.0.1:15001`.

## DockDesk mobile API

Authenticate with `POST /api/auth/login` and send the returned token as
`Authorization: Bearer <token>`. If the response sets `tokenRequired`, repeat
the login request with the six-digit TOTP in the `token` field. Dockge's
existing **Disable Auth** setting also applies to the mobile API.

| Method and path | Purpose |
| --- | --- |
| `GET /api/auth/me` | Identity, Dockge version and primary hostname |
| `GET /api/stacks` | Stack status, containers, published ports and Dashboard links |
| `GET /api/system/stats` | Host CPU, memory, load and uptime |
| `GET /api/dashboard` | The existing Dashboard configuration and warning flag |
| `GET /api/notifications?limit=50` | Newest notifications first and total unread count |
| `POST /api/notifications/read` | Mark selected `ids` or `all` notifications as read |
| `POST /api/notifications/push` | Publish a notification with `title` and `body` |
| `DELETE /api/notifications/:id` | Remove one notification |

Stack synchronization queries running containers by Compose project label and uses Docker Engine's published
ports for live containers. Each `stacks[].ports[]` entry includes the Compose
`service`, numeric `hostPort` and `containerPort`, `protocol`, and a TCP
web `url` when a usable hostname is available. For example,
`18080:3000` can return:

```json
{"service":"web","hostPort":18080,"containerPort":3000,"protocol":"tcp","url":"http://192.168.1.10:18080"}
```

The API uses the request hostname when Dockge's primary hostname is blank
or local, and rewrites local hosts in Stack links to the same accessible host.
A stopped Stack can report declared ports from its first accessible Compose
file after environment substitution. Stack links respect Dashboard visibility
and ordering, and include manual links explicitly associated with a local
`stackName`.

Webhook publishers can use the value of `DOCKGE_NOTIFY_TOKEN` as a Bearer
token for `POST /api/notifications/push`. Optional publisher fields are
`sourceId`, `sourceName`, `level` and `targetModuleId`. The newest 200
notifications are stored in `notifications.json` in the data directory.

Run `npm test` to exercise REST endpoints, the Dashboard configuration
store and the original Socket.IO smoke test. The integration test uses
temporary SQLite data and a Docker CLI fixture.

### DockDesk 内置推送通道

Dockge 在现有 Web 端口（默认 `5001`）提供通知历史和实时订阅。DockDesk 登录后自动建立订阅，默认监听 `dockdesk`、`mediary-scout` 和 `system`。巡影可从 DockDesk 的巡影设置中一键同步发布地址和凭证。配置生效后可以停用独立 ntfy 容器。

- `POST /api/notifications/channel/register` 使用当前 Dockge JWT，返回订阅地址和发布凭证。可通过 `DOCKGE_NOTIFY_TOKEN` 指定发布凭证，留空时 Dockge 会生成并保存到数据目录。
- `POST /ntfy/:topic` 支持纯文本、JSON、`Title`、`Priority` 和 `Tags`，使用发布凭证或 Dockge JWT。
- `/ntfy/:topics/ws` 支持逗号分隔的 Topic、Bearer JWT 或 `?auth=<JWT>`。客户端优先通过请求头传 JWT，可避免把凭证写进代理访问日志。
- `POST /api/notifications/channel/test` 使用 Dockge JWT，同时写入历史并向在线设备广播。


### DockDesk APK 更新中转

在 Dockge 容器的环境变量里设置 `DOCKGE_OUTBOUND_PROXY`，例如
`socks5h://192.168.9.1:7890` 或 `http://192.168.9.1:7890`。
留空时依次使用 `ALL_PROXY`、`HTTPS_PROXY`、`HTTP_PROXY`。没有代理配置时，Dockge 直连 GitHub。
`socks5://` 和 `socks5h://` 都通过代理解析 GitHub 域名，代理地址可包含用户名和密码。
`DOCKDESK_GITHUB_REPO` 默认为 `QFgood/dead`，可指定另一个公开的 GitHub Releases 仓库。

可选设置 `DOCKDESK_GITHUB_TOKEN`（优先）或 `GITHUB_TOKEN`。配置后 Dockge 使用 GitHub API，并通过 ETag
复用未变更的版本信息。未配置 Token，或 API 返回限流等错误时，Dockge 自动读取公开 Releases 页面。
版本信息缓存 15 分钟，`?force=1` 可立即重新检查。

已登录的 DockDesk 优先使用 NAS 中转。版本检查、网页回退和 APK 下载均使用同一出站代理配置。
APK 从 GitHub Releases 下载，完整文件保存在持久化数据目录的 `apk-cache/<tag>/`，保留最近两个已缓存版本。
更新接口使用 Dockge JWT。


### DockDesk 局域网免密登录

`POST /api/auth/lan-login` 默认开启。Dockge 校验 TCP 对端与转发来源，然后为首个启用的账号签发标准 JWT。
公网反向代理应保留真实客户端 IP。若代理会丢弃来源信息，或局域网内包含不受信任的设备，请在 Dockge 容器中设置
`DOCKGE_LAN_AUTO_LOGIN=false`，继续使用账号密码登录。
