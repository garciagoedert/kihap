/** @type {import('@bacons/apple-targets/app.plugin').Config} */
module.exports = {
  type: 'widget',
  name: 'KihapCheckinWidget',
  displayName: 'Check-in Kihap',
  bundleIdentifier: '.widget',
  deploymentTarget: '16.0',
  appleTeamId: 'V3V35QPH9K',
  icon: '../../assets/images/icon.png',
  entitlements: {
    'com.apple.security.application-groups': ['group.com.kihap.app'],
  },
  colors: {
    $accent: '#FACC15',
    $widgetBackground: '#111111',
  },
};
