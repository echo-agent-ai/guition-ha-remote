'use strict';

const fixed = {
  XVFB_W: '1280',
  XVFB_H: '800',
  XVFB_D: '24',
  SCREEN_COUNT: '1',
  WS_PORT: '3000',
  AUDIO_ENABLED: '0',
  MICROPHONE_ENABLED: '0',
  PANEL_AUTH: 'on',
  ALLOW_BROWSER_ORIGINS: 'false',
  ALLOWED_ORIGINS: '', // The bridge derives the allow-list from the resolved HA origin.
  AUTOLOGIN_GRACE_MS: '2147483647' // Delay only. The standalone launcher limits pilot lifetime.
};

const controls = [
  ...Object.keys(fixed),
  'HASSIO_TOKEN', 'HA_BASE', 'HA_USER', 'HA_PASS', 'TLS_DIR', 'TLS_CERT', 'TLS_KEY',
  'IPC_SOCKET', 'CROW_RUNTIME_DIR', 'FPS', 'TILE', 'QUALITY', 'FULL_FRAME_EVERY',
  'MAX_QUEUE', 'INPUT_BOOST_MS', 'INPUT_BOOST_FPS', 'ENCODE_NICE', 'JOBS', 'MIN_QUALITY',
  'REFINE_QUALITY', 'REFINE_IDLE_MS', 'REFINE_TILES', 'MAX_CLIENTS', 'MAX_MESSAGE_SIZE'
];

function reject() {
  throw new Error('configuration rejected');
}

function childEnv(env, optionsText) {
  if (controls.some(key => Object.hasOwn(env, key))) reject();
  const child = {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/root',
    LANG: 'C.UTF-8',
    ...fixed
  };
  if (env.GUITION_MODE === 'standalone') {
    if (env.URL_BASE !== 'http://homeassistant:8123' ||
        Object.hasOwn(env, 'SUPERVISOR_TOKEN') || optionsText !== undefined) reject();
    return { ...child, URL_BASE: env.URL_BASE };
  }

  // run.sh rereads /data/options.json and lets its values override the environment.
  if (Object.hasOwn(env, 'GUITION_MODE') || Object.hasOwn(env, 'URL_BASE') ||
      !env.SUPERVISOR_TOKEN?.trim() || !/^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(optionsText ?? ''))
    reject();
  return { ...child, SUPERVISOR_TOKEN: env.SUPERVISOR_TOKEN };
}

module.exports = { childEnv };
