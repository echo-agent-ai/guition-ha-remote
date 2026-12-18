# Guition Remote Dashboard

Use an editable Home Assistant dashboard on the **original Guition JC8012P4A1** touchscreen at **1280×800 landscape**. The App runs the browser on your amd64 Home Assistant host, such as a Ryzen PC. Compatible panel firmware is required separately.

## Install the stable App

[![Add the Guition Remote Dashboard repository to Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fecho-agent-ai%2Fguition-ha-remote%23stable)

1. Select the badge and confirm **Add**. Alternatively, open **Settings → Apps → Install app → ⋮ → Repositories** and paste the full URL below. Keep `#stable` for future updates.

   ```text
   https://github.com/echo-agent-ai/guition-ha-remote#stable
   ```

2. Stop any local copy and disable its automatic start. Select **Guition Remote Dashboard** from the added repository, check the version against the [changelog](https://github.com/echo-agent-ai/guition-ha-remote/blob/stable/guition_remote/CHANGELOG.md) and choose **Install**. Supervisor builds the App from source on your host.
3. Keep the panel off. Follow the [setup guide](https://github.com/echo-agent-ai/guition-ha-remote/blob/stable/guition_remote/DOCS.md) to enroll a dedicated account and check two normal starts before flashing. A local installation has a separate profile and certificate.

Home Assistant shows update notices when a newer App version reaches `stable`. Read the changelog before updating. App updates do not flash the panel.
