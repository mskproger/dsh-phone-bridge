# dsh-phone-bridge

Serve **the DeepSeek Harness you are already running** to your phone — the same process, the
same sessions, the same live conversation and the same approval prompts you see on the desktop.

The phone reaches the very same web server through a small loopback bridge, so nothing is
duplicated and nothing needs syncing. The bridge is protected by an access key and sits behind an
ordinary TLS reverse proxy that you likely already have.

Russian version: [README.ru.md](README.ru.md).

## How it works

```
phone (home-screen web app)
  → https://dsh.example.com/      DNS points at your router / host
  → TLS reverse proxy             (router, Caddy, nginx — terminates TLS)
  → http://<lan-ip>:8788          this bridge — listens on the LAN only
  → http://127.0.0.1:<port>       the web server of the running DSH process
```

1. The bridge runs **inside** the Harness process (it injects `webServer`) and proxies to that
   process's own web server, which listens on loopback only.
2. Every request rewrites `Host` and `Origin` to a pinned loopback authority, so the Harness
   trust model accepts it. The DSH session cookie is signed with the profile secret and pinned to
   that authority, therefore the phone stays logged in across application restarts.
3. Requests without the access key get `404`. The key travels in the link as `?key=…` once and is
   then remembered in an `HttpOnly; Secure; SameSite=Lax` cookie.
4. At startup the bridge writes a ready-to-use login link
   `https://<your-domain>/?token=<token>&key=<key>` to `$DSH_HOME/phone-bridge.json`.
5. Because the DSH web server already ships a PWA manifest and `apple-mobile-web-app-title`, the
   page installs to the home screen as a standalone app — no extra plugin needed for that part.
   Add [dsh-web-push](https://github.com/mskproger/dsh-web-push) on top if you want approval
   notifications.

WebSocket upgrades are proxied too, so the live conversation keeps streaming on the phone.

## Requirements

- A DeepSeek Harness profile with the web surface (`desktop` or `web` — the bridge needs the
  `webServer` service). Plugin version 1.0.0 was written against DSH `0.2.2-rc.5`.
- A reverse proxy that terminates TLS for your domain and forwards to the bridge.
  Any of: a Keenetic-class router with `ip http proxy`, Caddy, nginx.
- The bridge lives only while the Harness is running: close the app and the phone disconnects.

## Install

### Desktop app

1. Clone this repository somewhere permanent:

   ```sh
   git clone https://github.com/mskproger/dsh-phone-bridge.git
   ```

2. Open **Plugins → Add plugin** and point it at the cloned directory.
3. Enable the bundle if it is not enabled yet, then restart the app once so the listener starts.
4. Read the generated link from `%USERPROFILE%\.dsh\phone-bridge.json` (or `~/.dsh/` on any
   POSIX system) and open it on the phone.

### CLI profile

```sh
dsh plugin --profile web add github:mskproger/dsh-phone-bridge
```

The command installs the package and appends it to `dsh.profile.bundles` in that profile's
`package.json`. Restart the profile afterwards. If you install with your own package manager
instead, add `dsh-phone-bridge` to `dsh.profile.bundles` yourself, otherwise the bundle never
loads.

Installing on a DSH prerelease may report an incompatibility because of `engines.dsh`; grant a
version exemption in the plugin manager, or drop the `engines.dsh` field from `package.json`.

## Configure

The bundle ships neutral defaults. Override them in your profile's `cordis.patch.yml`; a matching
entry replaces the whole `config` object, so repeat the fields you want to keep:

```yaml
- id: phone-bridge
  name: dsh-phone-bridge
  config:
    listenHost: 0.0.0.0
    listenPort: 8788
    pinnedAuthority: 127.0.0.1:8080
    accessKey: ''
    publicUrl: https://dsh.example.com/
    stateFile: ''
    secureCookies: true
```

| Field | Meaning |
|---|---|
| `listenHost`, `listenPort` | Where the bridge listens. `0.0.0.0:8788` for a proxy on another host; `127.0.0.1:8788` for a proxy on the same machine. |
| `pinnedAuthority` | Authority used for the `Host`/`Origin` rewrite. Leave it alone. |
| `accessKey` | Access key. Empty — generate once and persist in the state file. |
| `publicUrl` | External address, e.g. `https://dsh.example.com/`. Without it the state file gets a `http://<listen-host>:<port>/` link, which a phone cannot use. |
| `stateFile` | Where to write the login link. Empty — `$DSH_HOME/phone-bridge.json`. |
| `secureCookies` | Mark the key cookie `Secure`. Keep `true` when TLS is in front. |

## Reverse proxy examples

Keenetic router (Web CLI, `http://192.168.1.1/a`), TLS and the certificate handled by the router:

```text
ip http proxy dsh
domain static example.com
upstream http 192.168.1.50 8788
no x-real-ip
ssl redirect
security-level public
exit
ip http ssl acme get dsh.example.com
system configuration save
```

Caddy:

```caddyfile
dsh.example.com {
    reverse_proxy 127.0.0.1:8788
}
```

nginx (keep the upgrade headers and a long read timeout, or the live stream dies):

```nginx
server {
    listen 443 ssl;
    server_name dsh.example.com;
    ssl_certificate     /etc/letsencrypt/live/dsh.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dsh.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 1h;
        proxy_buffering off;
    }
}
```

## Check it

```sh
curl -i http://127.0.0.1:8788/                     # 404 — the key gate is working
curl -i "http://127.0.0.1:8788/?key=<access key>"  # passes through to the Harness
curl -i https://dsh.example.com/                   # same, through TLS
```

If the domain answers `404` on every request, the key is missing — use the full link from
`phone-bridge.json`. If it answers `502`, the bridge is up but the Harness web server is not.

## Security

- The link is a secret. Anyone who has it controls an agent running on this machine; treat it like
  a password and do not paste it into chats or public notes.
- `phone-bridge.json` contains both the access key and a valid DSH login token. Keep it out of
  cloud-sync folders, backups and screenshots.
- The bridge speaks plain HTTP on the LAN. Terminating TLS in front is not optional for anything
  that leaves your home network.
- The bridge does not add a second authentication system on top of DSH: the access key is a gate on
  the way in, and after that you are a normal DSH client. Use the DSH approval policy accordingly.

## Limitations

- One authority, one `browserPeer`: the desktop window and the phone share one browser peer, so
  browser actions taken on one side are visible on the other. That is expected.
- The phone sees the desktop's workspace and sessions, not a separate "phone" profile.
- Home-screen installation and Web Push need HTTPS. On plain HTTP the page still opens in a tab.
- If the machine's LAN address changes (another Wi-Fi network), update the proxy upstream. Nothing
  in this plugin discovers that for you.

## Updating

The plugin manager refuses to install a package that is already present (`already-installed`), so an
update is an explicit pair — remove, then install:

```sh
dsh plugin --profile web remove dsh-phone-bridge
dsh plugin --profile web add github:mskproger/dsh-phone-bridge
```

In the Desktop app use **Plugins → Remove**, then **Add plugin** with the same git reference.
State the plugin keeps — the access key, the generated link — survives, because it lives in
`$DSH_HOME/phone-bridge.json`, not in the package.

## Protecting secrets

The repository is meant to stay impersonal. Domain names, LAN addresses, access keys and tokens
belong in your profile's `cordis.patch.yml`, which is never versioned here.

A pre-commit hook is included. Enable it once per clone and teach it your own patterns:

```sh
git config core.hooksPath .githooks
printf '%s\n' 'my-domain\.ru|10\.0\.0\.' > "$(git rev-parse --git-dir)/secret-patterns"
```

The hook blocks a commit when staged lines match a generic secret shape (`ghp_…`, `sk-or-v1-…`,
`BEGIN … PRIVATE KEY`) or one of your local patterns. `.git/secret-patterns` never leaves your
machine.

## License

MIT — see [LICENSE](LICENSE).
