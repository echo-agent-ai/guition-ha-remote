# Set up Guition Remote Dashboard

## Before starting

- Use an **amd64** Supervisor host and the **original JC8012P4A1** (pre-v3 ESP32-P4 rev 1.3, not V2). Keep a known-good panel image, configuration and restore instructions. Leave the panel off until both App starts pass.
- Require administrator-only **Open Web UI** through Supervisor Ingress. The App must reach Core at `http://homeassistant:8123` on one private IPv4 address. Restrict TCP 3000 to the panel on your trusted network. Never publish Ingress port 8099.
- Stop any local copy and disable its automatic start. The repository App needs its own enrollment. Do not copy browser profiles or assume the old certificate still applies.

## Configure the App

In **Settings → People → Users**, add a dedicated user with **Administrator** off. Use a native Home Assistant username and password that work without another challenge. Select the user’s row and copy **ID** under the name.

In **Settings → Dashboards**, create a dashboard this user can open. Save a view with harmless test controls. Open the view and copy just its path, for example `/dashboard-panel/home`. You can edit the view later without changing that path.

Enter these values in **Configuration**. Never put passwords or tokens here.

| Option | Value |
|---|---|
| `setup` | `true` for enrollment only; `false` for normal starts. |
| `browser_origin` | Required for setup. Exact trusted Home Assistant origin in the administrator’s browser: scheme, host and non-default port if present. Prefer HTTPS. No path, wildcard or trailing slash. |
| `remote_host` | App host as reached by the panel: private IPv4 address or ASCII DNS name resolving privately. No scheme, port, path or trailing dot. |
| `panel_id` | Stable ID distinct from `user_id`. Use 1–64 ASCII letters, digits or `.` `_` `~` `-`, starting with a letter or digit. |
| `login` | Panel username, not display name. Up to 128 UTF-8 bytes; no surrounding whitespace, control characters, slash or backslash. |
| `user_id` | Panel user’s 32 lowercase hexadecimal ID digits, not a person ID. |
| `dashboard_path` | Exact view path starting with `/`. Use nonempty segments of ASCII letters, digits, `_` or `-`. No origin, query, fragment or trailing slash. |

First setup binds `panel_id`, `login`, `user_id` and `dashboard_path`. If they conflict later, restore the matching values. Setup cannot overwrite the binding.

## Enroll once, then check two normal starts

1. Save with `setup` on and start manually. At the configured `browser_origin`, as administrator select **Open Web UI → Start setup**. Use one setup window; it expires after 15 minutes.
2. Inside the panel view, sign in as the **non-admin panel user** with **Keep me logged in** checked. Select **user avatar → Profile → This browser → Always hide the sidebar**. Confirm it is checked, close dialogs, press **Escape** and select **Finish setup**.
3. In the trusted App logs for this run, require `guition leaf-sha256=` followed by 64 lowercase hex digits, then `guition setup enrolled`. Save just the digits. Never take the fingerprint from the connection being checked.
4. Once stopped, turn `setup` off, save and select **Start**. Wait for a fresh `guition kiosk ready` in this run’s logs.
5. Select **Stop** and wait for a full stop. Keep the same account and profile, leave `setup` off and select **Start** manually. Require a second fresh `guition kiosk ready` without setup or sign-in. This checks the App, not the physical display or touch.

**If installation, enrollment or either start fails, stop the App and do not flash.** Report only the failed step, versions, architecture, which markers appeared and a redacted error. Never share full logs, credentials, private URLs, profiles or secrets.

## Pair separately obtained firmware

After both checks pass, set these quoted strings in the private firmware’s `secrets.yaml` beside its ESPHome configuration. Keep secrets and built images private.

| Firmware key | Value |
|---|---|
| `wifi_ssid` | Panel Wi-Fi network name |
| `wifi_password` | Panel Wi-Fi password |
| `remote_host` | Exact App `remote_host`, without port |
| `remote_panel_id` | App `panel_id` |
| `remote_user` | App `login`, not `user_id` |
| `remote_password` | That panel account’s password |
| `remote_leaf_sha256` | The 64 digits from trusted enrollment logs |

Use original credentials, not URL-encoded text. The panel username and password must be nonempty, contain no NUL and total at most 3,400 characters after percent encoding. The firmware must verify the SHA-256 leaf certificate pin before sending HTTP or credentials. Follow the firmware’s own build and restore instructions. Flash only your verified local image. Check the full 1280×800 landscape view, hidden sidebar and single taps on harmless controls.

## Updates and rollback

- When Home Assistant offers an update, read the changelog first. Supervisor rebuilds from source. Keep `setup` off and repeat both normal starts.
- The App requests backup exclusion for its browser profile. If login is revoked or a restore lacks the profile, enroll the same account again. Investigate unexpected certificate changes. After confirmed replacement, repeat enrollment and update the pin. Rebuild and reflash privately if the pin or password changes.
- **Roll back:** stop the repository App, disable automatic start and remove its port mapping. Restore the previous configuration and restart only the previous App if applicable. If flashed, restore the matching known-good panel image and verify the previous dashboard and touch.
