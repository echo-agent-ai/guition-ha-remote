FROM grovety/crow-ws-server@sha256:c1fd63e81d5e7dfef478c66d5f85ba393dbb03308a6a0ba8421ed0208865143c

WORKDIR /app
COPY policy.cjs launcher.cjs app-options.cjs app-tls.cjs panel-setup.cjs product-binding.cjs product-page.cjs product-controller.cjs product-private-attempt.cjs product-display.cjs product-input.cjs product-screen.cjs gateway-native.cjs gateway-upgrade.cjs gateway-challenge.cjs surface.cjs ha-page.cjs ha-proof.cjs ha-transport.cjs renderer-kiosk.cjs renderer-display.cjs x11-authority.cjs /opt/guition/

# Bind the wrapper to the unmodified Grovety 1.2.5 launcher and AMD64 bridge.
RUN node -e 'const fs = require("node:fs"); \
    const sha = path => require("node:crypto").createHash("sha256").update(fs.readFileSync(path)).digest("hex"); \
    const script = ["/app/run.sh", "/run.sh"].find(path => fs.existsSync(path) && \
        sha(path) === "745679c6b1fde12b04acb56ab4479a7a5ea9626ce935115c94dbc7da67d75997"); \
    if (!script || process.arch !== "x64" || \
        sha("/app/bridge") !== "30f5848d9c611731e2868590b8b0c7d5a8ad019fd09ded3b489c21f03eb88139") \
        throw new Error("Unexpected Grovety image"); \
    fs.accessSync("/app/bridge", fs.constants.X_OK); \
    fs.symlinkSync(script, "/opt/guition/stock-run");'

LABEL io.hass.name="Guition Remote Dashboard" \
      io.hass.type="addon" \
      io.hass.arch="amd64" \
      io.hass.version="0.1.11"

ENTRYPOINT ["node","/opt/guition/launcher.cjs"]
CMD []
