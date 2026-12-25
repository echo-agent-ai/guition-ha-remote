# Guition Remote Dashboard

Display a Home Assistant dashboard on the original Guition JC8012P4A1 and send touches back to the browser. Edit the same view in Home Assistant without rebuilding the panel firmware.

Supervisor builds this App from source on **amd64** using the pinned Grovety 1.2.5 renderer. You need administrator-only Ingress, a dedicated non-admin panel account and separately obtained compatible firmware.

Leave **Start on boot** and **Watchdog** off until enrollment and two clean starts pass. Open **Documentation** for [setup, restart checks and rollback](DOCS.md). Review the [changelog](CHANGELOG.md) before applying updates.
