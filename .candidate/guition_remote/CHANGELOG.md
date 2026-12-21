# Changelog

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
