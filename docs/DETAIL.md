# Phone bridge

Serves the running Harness to a phone through a loopback proxy protected by an access key.

## What you get

The phone opens the **same** process as the desktop window: the same sessions, the same live
conversation, the same approval prompts. The page installs to the home screen as a standalone app,
because the DSH web server already ships a PWA manifest.

The bridge listens on a LAN address, rewrites `Host` and `Origin` to a pinned loopback authority,
and rejects every request that does not carry the access key. An external TLS reverse proxy —
router, Caddy, nginx — terminates TLS in front of it.

At startup the bridge writes a ready-to-use link to `$DSH_HOME/phone-bridge.json`:

```
https://your-domain/?token=<dsh token>&key=<access key>
```

## Requirements

- A profile with the web surface (`desktop` or `web`), so the `webServer` service exists.
- A TLS reverse proxy for your domain that forwards to the bridge port.
- The Harness must be running: the bridge lives inside it.

## Configuration

| Field | Purpose |
|---|---|
| `listenHost`, `listenPort` | Where the bridge listens. Default `0.0.0.0:8788`. |
| `pinnedAuthority` | Authority for the `Host`/`Origin` rewrite. Leave it alone. |
| `accessKey` | Access key. Empty — generated once and kept in the state file. |
| `publicUrl` | External address, e.g. `https://dsh.example.com/`. |
| `stateFile` | Where to write the login link. Empty — `$DSH_HOME/phone-bridge.json`. |
| `secureCookies` | Mark the key cookie `Secure`. Keep it on when TLS is in front. |

## Limitations

- The bridge exists only while the Harness runs.
- The desktop window and the phone share one browser peer: browser actions on one side are visible
  on the other.
- The phone sees the desktop workspace, not a separate phone profile.
- If the machine's LAN address changes, update the proxy upstream by hand.
- The generated link is a secret: it grants control of the agent on this machine.
