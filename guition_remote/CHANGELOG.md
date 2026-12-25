# Changelog

## 0.1.11

- The App keeps running when the panel loses power or Wi-Fi, when Home Assistant restarts and when a device sends a bad request. It waits for the panel without a limit and checks the page and account again before showing them.
- A new page that is slow, empty or keeps loading appears after about 3 seconds, or is reloaded once. Moving content, such as a clock, no longer makes the screen check fail.
- After a crash or cut-off stop, the next start checks the leftover browser profile lock and continues if the profile is unused. Never delete the lock or profile by hand.
- A wide sideways swipe no longer makes the browser go back a page, which interrupted the picture or stopped the App. Long swipes no longer overload the connection.
- Going back to an earlier page, or opening another before the first has loaded, no longer stops the App or leaves the panel without a picture.
- If the App itself keeps refusing the panel, it reloads the page. It stops only after at least 20 refusals and 10 minutes without a picture.
- First-time setup no longer closes while you sign in because the page changes.
- Fixed an occasional stop right after the App starts, with `guition startup rejected: kiosk` or `guition kiosk lost` in the log. The App also starts and keeps waiting when Home Assistant accepts connections but does not answer yet.
- After a wrong panel password, new logins from that address wait 1 to 30 seconds. This postpones a Home Assistant IP ban but does not prevent it.
- The App may now take up to 30 seconds to stop cleanly.
- Turn the panel off and update the App in place. Keep your settings, port mapping, enrollment and V3 navigation firmware. No reflash is needed. After two clean starts, turn on **Start on boot** and **Watchdog**. See **What the App recovers from** in Documentation.

## 0.1.10

- Fixed a screen that could stay dark when navigating to or from Home Assistant’s Home dashboard, including through the sidebar or an area card.
- Turn the panel off and update the App in place. Keep your port mapping, enrollment and 0.1.9 V3 navigation firmware. No reflash is needed.
- Rolling back to App 0.1.9 also keeps that firmware. For an earlier App, restore its matching panel image first. See **Updates and rollback** in Documentation.

## 0.1.9

- The App accepts late page changes and partial repaints after the first complete image. Legacy v1 firmware remains supported and may still show **Connecting…** on page changes.
- With matching V3 navigation firmware, the panel stays connected to the same signed-in browser. The screen goes dark while the new page loads. Lift your finger and tap again once the page appears.
- Turn the panel off and update the App in place **before** building and flashing the new V3 firmware. Keep the previous pair for rollback. See **Updates and rollback** in Documentation.

## 0.1.8

- When a page changes or a connection closes during a tap, the App no longer cancels a release the browser has already acknowledged. Interrupted or uncertain touches still receive a cancellation.
- Recovery logs identify the first affected link. If cleanup fails, the failure line names the step and retains the old connection’s observations.
- Update in place with the panel off. Keep the port mapping and enrollment settings. Page changes can still briefly show **Connecting…**.

## 0.1.7

- `dashboard_path` sets the starting view for enrollment and each fresh App start. You can then navigate within Home Assistant wherever the panel account has access. The App adds no dashboard or view restrictions.
- A brief disconnect keeps the current page. Opening a new page may briefly show **Connecting…**.
- Update in place with the panel off. Keep your settings, port mapping, browser profile and firmware. If enrolled, leave `setup: false` and check both normal starts before powering the panel.

## 0.1.6

- After the initial image, the App waits for the second heartbeat exchange before sending screen updates. It sends queued updates in order, leaving time for heartbeats and touch. Busy dashboards may take longer to catch up.
- The first `guition kiosk failure:` line now includes the failed check, queue size and timing. These details do not confirm what appeared on the panel.
- Update in place with the panel off. Keep your settings, port mapping, profile and firmware. If enrolled, leave `setup: false` and check both normal starts before powering the panel.

## 0.1.5

- The `guition kiosk failure:` line now shows what the App observed around the first Pong reply: outgoing updates, the next Ping and the first sign of a disconnect. This diagnostic update does not fix unexpected stops.
- Update the installed App in place. If enrolled, leave `setup: false` and keep your settings, browser profile and panel firmware. If the App stops after it’s ready, share only the first `guition kiosk failure:` line from that run, if present.

## 0.1.4

- After `guition kiosk ready`, the App now logs the first failure that forces it to stop as `guition kiosk failure:`. This helps diagnose unexpected stops but does not fix them.
- Update the installed App in place to keep your settings and browser profile. See **Documentation** for what to share if the App stops.

## 0.1.3

- Updated the setup guide with copyable YAML and instructions for matching the host port to the panel firmware.
- Documentation only. The App runtime is unchanged from 0.1.2.

## 0.1.2

- Fixes startup when Supervisor supplies the same access token under both its current and legacy names. No token belongs in App options.
- Startup errors now identify the failing stage without logging private values. See **Documentation** for setup and recovery steps.
- Update the installed App in Home Assistant. Keep existing settings and profiles. The panel still requires TCP 3000.

## 0.1.1

- Supervisor builds the App from source on amd64 using the pinned Grovety 1.2.5 renderer.
- Set up a dedicated non-admin browser session through administrator-only Ingress. Normal starts reuse the saved profile.
- Moving from a local App requires fresh enrollment. Check the new certificate fingerprint and two normal starts before flashing separately obtained panel firmware.
