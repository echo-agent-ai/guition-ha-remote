# Changelog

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
