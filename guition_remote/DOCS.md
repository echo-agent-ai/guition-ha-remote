# Set up Guition Remote Dashboard

**Already running with `setup: true`?** As administrator, select **Open Web UI → Start setup**. Keep the panel off and continue at step 2 of **Enroll once** below. Do not paste the example over saved settings.

**First time?** Start below. **Already enrolled?** Leave `setup: false` and see **Updates and rollback**.

## First installation

- Use an **amd64** Supervisor host. Match the firmware to your hardware: the **original JC8012P4A1** (pre-v3 ESP32-P4 rev 1.3, not V2) and **V3** require different images. Keep a known-good panel image, configuration and restore instructions. Leave the panel off until both App starts pass.
- Require administrator-only **Open Web UI** through Supervisor Ingress. The App must reach Core at `http://homeassistant:8123` on one private IPv4 address. Allow only the panel to reach the mapped port on your trusted network. Never publish Ingress port 8099.
- Stop any local copy and disable its automatic start. The repository App needs its own enrollment. Do not copy browser profiles or assume the old certificate still applies.

If not installed, open **Settings → Apps → Install app → ⋮ → Repositories**. Add the full URL below, then select **Guition Remote Dashboard → Install**. Leave **Start on boot** and **Watchdog** off for now.

```text
https://github.com/echo-agent-ai/guition-ha-remote#stable
```

## Configure the App

As administrator, open **Settings → People → Users** and add a dedicated user with **Administrator** off. Use a native Home Assistant username and password that work without another challenge. Select the panel user’s row. Copy the 32 hexadecimal characters beside **ID** under the name, not the person ID.

In **Settings → Dashboards**, create a dashboard this user can open. Save a view with harmless test controls. Open the view and copy just its path, for example `/dashboard-panel/home`. You can edit the view later without changing that path.

With the App stopped, open **Settings → Apps → Guition Remote Dashboard → Configuration**. If only **Info** and **Documentation** appear, refresh and reopen the installed App. In the **Options** card (not **Controls**), choose **⋮ → Edit in YAML**. Replace the editor contents with this example. Do not add an `options:` wrapper, password or token.

```yaml
setup: true
browser_origin: "https://ha.example.org"
remote_host: "panel-host.example.org"
panel_id: "guition-01"
login: "guition"
user_id: "0123456789abcdef0123456789abcdef"
dashboard_path: "/dashboard-panel/home"
```

**Replace** `browser_origin`, `remote_host`, `user_id` and `dashboard_path`. Keep `guition-01` and `guition` only if they match your panel ID and username. Leave `setup: true` for first enrollment. Select **Save** under **Options**.

| Option | Value |
|---|---|
| `setup` | `true` for enrollment only; `false` for normal starts. |
| `browser_origin` | Required for setup. Exact trusted Home Assistant origin in the administrator’s browser: scheme, host and non-default port if present. Prefer HTTPS. No path, wildcard or trailing slash. |
| `remote_host` | App host as reached by the panel: private IPv4 address or ASCII DNS name resolving privately. No scheme, port, path or trailing dot. |
| `panel_id` | Stable ID distinct from `user_id`. Use 1–64 ASCII letters, digits or `.` `_` `~` `-`, starting with a letter or digit. |
| `login` | Panel username, not display name. Up to 128 UTF-8 bytes; no surrounding whitespace, control characters, slash or backslash. |
| `user_id` | Panel user’s 32 lowercase hexadecimal ID digits, not a person ID. |
| `dashboard_path` | Starting view for enrollment and each fresh App start. Use an exact path starting with `/` and nonempty segments of ASCII letters, digits, `_` or `-`. No origin, query, fragment or trailing slash. |

First setup binds `panel_id`, `login`, `user_id` and `dashboard_path`. If they conflict later, restore the matching values. Setup cannot overwrite the binding.

### Match the panel port

In **Configuration → Network → Panel WSS** (`3000/tcp`), the editable value is the **host** port. Match it to the TCP destination compiled into your firmware:

- **Default:** host `3000` → container `3000`. Use the standard 3000 firmware.
- **If 3000 is occupied:** leave the other service running. Set the host port to `13000` if free and select **Save** under **Network**. Host `13000` → container `3000` requires firmware compiled for TCP `13000`.

Both variants send the same WebSocket authority, `Host: <remote_host>:3000`. Never append a port to `remote_host` or change `browser_origin` to match this mapping. There is no firmware YAML port option.

You can enroll and check both normal starts on either mapping. **Ingress does not test the panel port.** Repeat both checks after any mapping change. Keep the panel off and do not flash or connect until the firmware matches the host port.

## Enroll once

1. With `setup` on, select **Info → Start**. At the configured `browser_origin`, as administrator select **Open Web UI → Start setup**. Use one setup window; it expires after 15 minutes.
2. Inside the panel view, sign in as the **non-admin panel user** with **Keep me logged in** checked. Select **user avatar → Profile → This browser → Always hide the sidebar**. Confirm it is checked, close dialogs, press **Escape** and select **Finish setup**.
3. Open the App’s **Log** tab. In the trusted logs for this run, require `guition leaf-sha256=` followed by 64 lowercase hex digits, then `guition setup enrolled`. Save just the digits. Never take the fingerprint from the connection being checked.

## Check two normal starts

1. Once the App has stopped, open **Configuration → Options → ⋮ → Edit in YAML**. Change only `setup: true` to `setup: false` and **Save**. Select **Info → Start**. Wait for a fresh `guition kiosk ready` in **Log**.
2. Select **Stop** and wait for a full stop. Keep the same account and profile, leave `setup` off and select **Start** manually. Require a second fresh `guition kiosk ready` without setup or sign-in. This checks the App, not the physical display or touch.

3. After both starts pass, turn on **Start on boot** and **Watchdog** under **Info**. The App then starts with the host, and Home Assistant restarts it after a serious fault. **Turn both off while troubleshooting**, so that a restart does not hide the first error.

**If installation, enrollment or either start fails, stop the App and do not flash.** Report only the failed step, versions, architecture, which markers appeared and a redacted error. Never share full logs, credentials, private URLs, profiles or secrets.

### Read the startup error

In **Log**, use the latest line from the failed start:

| Message | What to check |
|---|---|
| `guition startup rejected: environment` | Check for a stable App update. Do not enter tokens manually. |
| `guition startup rejected: options` | Check all seven settings against the table, including the origin and bare host. |
| `guition startup rejected: binding` | Check the four bound values against first setup. Do not delete or edit private App data. |
| `guition startup rejected: tls` | Certificate creation or verification failed. Do not replace the trusted fingerprint without investigating. |
| `guition startup rejected: kiosk` | Browser or setup listener startup failed. Check internal Core availability and administrator-only Ingress. After a crash, this can also mean a **leftover profile lock** that the App would not take over. See **Leftover lock** below. |

### What to expect when the panel connects

You can navigate within Home Assistant wherever the panel account has access. The App does not restrict navigation to a list of dashboards or views. A brief disconnect keeps the current page; restarting the App returns to `dashboard_path`.

With matching V3 navigation firmware, opening the menu leaves the display on. Selecting another page keeps the panel connected to the same signed-in browser. The screen goes dark while the new page loads instead of showing **Connecting…**. Legacy v1 firmware still works but may show **Connecting…** while the App replaces the display stream.

The App sends the initial image, waits for the second heartbeat exchange, then pauses briefly. It sends updates in order, one at a time, leaving room for heartbeats and touch. The App queues up to 256 KiB of update data and pauses reading from the renderer as the queue fills.

Busy dashboards may lag. The App cannot tell how much space the panel has left or whether it has drawn an update. A slow panel can still disconnect.

### What the App recovers from

Since 0.1.11, a lost connection no longer stops the App. It keeps its browser running and waits for the panel without a limit. A `guition kiosk connection lost:` line in **Log** is then normal and needs no action.

| What happens | What the App does |
|---|---|
| Panel loses power or Wi-Fi | Cancels a held touch, closes the connection and waits. Old touches are never replayed. After a longer absence, the panel may take up to 30 seconds extra to return. |
| Home Assistant restarts or is absent at App start | Reloads the page with pauses of 1–30 seconds and checks the account again before showing it. |
| Page is slow, empty or keeps loading | Shows the new page after about 3 seconds, or reloads it once if it cannot tell that the page is new. |
| The App itself keeps refusing the panel | Checks the page again and reloads it after every fifth refusal. |
| Another device sends a bad request | Closes only that connection. A device that keeps connecting can still delay the panel. |
| App or browser crashed earlier | Checks the leftover profile lock at the next start and continues if no other browser can be using the profile. |

**Leftover lock:** if the App cannot prove that the profile is unused, it stops and changes nothing. The log then ends with `guition startup rejected: kiosk`, the same line as for other browser startup failures. Stop the App fully and start it once more. If that fails too, leave it stopped and report the line. **Never delete the lock or the browser profile by hand.** Never share App data between two containers.

**Wrong panel password:** after each refusal, new logins from that address wait longer: 1, 2, 4, 8, 16, then 30 seconds. A successful login or five quiet minutes resets this. The wait only **postpones** a Home Assistant IP ban: with a limit of five failures, a wrong password reaches it in about 15 seconds. The ban would hit the App’s own address and block its browser too. Turn the panel off until its password is correct.

**The App still stops** when its browser or display is lost, the account or page is wrong, a certificate or setting is unusable, or an internal fault occurs. It also stops when it cannot confirm that a login was removed, after about two minutes when the page itself hangs, or when it keeps refusing the panel quickly itself: at least 20 times, over at least ten minutes without a picture. Wrong passwords, lost connections and slow answers do not count. With **Watchdog** on, Home Assistant then starts it again.

**If the log says `guition login may still be valid; remove it in the panel user profile in Home Assistant`:** sign in to Home Assistant **as the panel user**, not as administrator, and open that user’s profile to remove the login. Take care: the App’s own browser has a login there with the same address. If you remove that one, the panel is signed out and you must repeat enrollment.

**If the log says `guition panel is not signed in; enable setup and restart the App`:** repeat enrollment with the same account.

### If the App stops after `guition kiosk ready`

In **Settings → Apps → Guition Remote Dashboard → Log**, find `guition kiosk ready` for the affected run. **Share only the first `guition kiosk failure:` line after it**, if present. An abrupt stop may leave no line. Keep the rest of the log and your settings private.

`elapsed_ms` measures time since the App was ready. The other fields below describe one display connection. Heartbeat and event times start when the App finishes writing its first Pong reply (Pong 1).

| Field | What the App observed |
|---|---|
| `pong1_age_ms` | Milliseconds from Pong 1 to failure. |
| `update_messages`, `update_bytes` | Outgoing screen updates the App finished writing after Pong 1 and their total payload bytes. These counts exclude the initial image and do not confirm panel receipt. |
| `ping2_seen_ms` | Milliseconds to the first complete frame that could be Ping 2, before validation. |
| `ping2_valid_ms` | Milliseconds from Pong 1 to Ping 2’s arrival if it passed the initial sequence-2 checks. This does not confirm a second Pong. |
| `first_event`, `event_source`, `direction`, `event_ms` | The first close, error or local shutdown trigger, where the App observed it, its apparent direction and when it happened in milliseconds. These observations alone cannot establish the cause. |
| `check` | The first check that failed. |
| `queue_bytes`, `peak_bytes`, `inflight_bytes` | Current and highest queued update bytes, both including any write in progress. The third value is the size of that write. |
| `private_unread_bytes` | Bytes waiting for the App to read from the renderer, separate from the update queue. |
| `paused`, `pause_count`, `pause_ms` | Whether reading is paused, how often the App paused and total milliseconds paused, including any current pause. |
| `write_ms` | Milliseconds since the current update write began, or the duration of the last completed update write. |

`0` is a measured value. `none` means no matching event or write, `unknown` means the App could not tell, and `unavailable` means there was no connection or no completed Pong 1 for a time measured from it.

## Pair separately obtained firmware

After both checks pass, paste this into `secrets.yaml` beside your private ESPHome configuration, **not into App options**. Replace every `REPLACE_…` value. Keep secrets and built images private.

```yaml
wifi_ssid: "REPLACE_WIFI_NAME"
wifi_password: "REPLACE_WIFI_PASSWORD"
remote_host: "REPLACE_APP_REMOTE_HOST_WITHOUT_PORT"
remote_panel_id: "REPLACE_APP_PANEL_ID"
remote_user: "REPLACE_APP_LOGIN"
remote_password: "REPLACE_PANEL_ACCOUNT_PASSWORD"
remote_leaf_sha256: "REPLACE_64_HEX_DIGITS_FROM_TRUSTED_ENROLLMENT"
```

Use the exact App `remote_host`, `panel_id` and `login` (not `user_id`) for `remote_host`, `remote_panel_id` and `remote_user`, respectively.

Use original credentials, not URL-encoded text. The panel username and password must be nonempty, contain no NUL and total at most 3,400 characters after percent encoding. The firmware must verify the SHA-256 leaf certificate pin before sending HTTP or credentials. Follow the firmware’s own build and restore instructions. Flash only your verified local image. Check the full 1280×800 landscape view, hidden sidebar and single taps on harmless controls.

## Updates and rollback

- **Update the App to 0.1.11 in place.** Turn the panel off. Keep the previous App, configuration and matching panel image for rollback. Preserve your port mapping and leave `setup: false` if enrolled. If you already use the 0.1.9 V3 navigation firmware, keep it. **No reflash is needed.**
- Keep the `#stable` repository, saved settings and browser profile. Do not uninstall. In **Settings → Apps**, select **↻ Check for updates**. Open **Guition Remote Dashboard → Info → Update** if offered. Review the changelog, select **Update** again and wait for the source build. Verify **Current version** matches the update you selected. If enrolled, keep `setup` off and repeat both normal starts.
- After both starts pass, power on the panel with its existing firmware. If you are switching from legacy firmware to connected page changes on V3 hardware for the first time, build and flash the separately supplied V3 navigation firmware only after these checks. Match your host port. Do not flash it on the original panel.
- On V3, open the menu and select another permitted page. Hold your finger through the switch, then lift it when the new page appears. Neither the hold nor the release should activate anything. Leave the screen untouched so the panel can detect idle, then make one fresh tap on a harmless control. Check that it acts exactly once.
- In the App log, `guition kiosk recovered` gives the recovery duration. `trigger` and `link` describe what the App noticed first: `page` for a page transition, `panel` for the panel connection or `private` for the internal renderer connection. They do not prove which side disconnected.
- If you see `reason=retirement-failed`, note `step` (the failed cleanup operation) and `pongs` (live confirmations on the old connection). On a failure line, `elapsed_ms` counts from the initial ready message, not the start of recovery.
- The App requests backup exclusion for its browser profile. If login is revoked or a restore lacks the profile, enroll the same account again. Investigate unexpected certificate changes. After confirmed replacement, repeat enrollment and update the pin. Rebuild and reflash privately if the pin or password changes.
- **Roll back to App 0.1.10:** keep the V3 navigation firmware. Lost connections can stop the App again.
- **Roll back to App 0.1.9:** keep the V3 navigation firmware. The Home dashboard fix will no longer apply.
- **Roll back to App 0.1.8 or earlier:** if using V3 navigation firmware, restore the matching legacy panel image first, while the current App still supports it. Earlier Apps do not accept the navigation request and the firmware does not fall back to v1.
- **For every rollback:** turn the panel off and turn **Start on boot** and **Watchdog** off. **If App 0.1.11 crashed, first start it once and wait for `guition kiosk ready`:** older versions cannot clear a leftover profile lock. Then stop the App normally, wait for a full stop and restore the previous version with its matching configuration and port mapping. If switching to a separate installation, disable automatic start and remove the outgoing App’s mapping first. Start only the previous App, repeat both normal starts, then power on the panel and verify the previous dashboard and touch.
