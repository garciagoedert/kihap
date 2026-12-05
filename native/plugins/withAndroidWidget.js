const fs = require('fs');
const path = require('path');
const { withAndroidManifest, withDangerousMod } = require('expo/config-plugins');

const RECEIVER_NAME = '.KihapCheckinWidgetProvider';
const ACTION_UPDATE = 'com.kihap.app.ACTION_UPDATE_WIDGET';

function copyFileSync(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDirXmls(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    const srcPath = path.join(srcDir, entry);
    if (fs.statSync(srcPath).isFile()) {
      fs.copyFileSync(srcPath, path.join(destDir, entry));
    }
  }
}

const withAndroidWidgetFiles = (config) => {
  return withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const projectRoot = modConfig.modRequest.projectRoot;
      const platformRoot = modConfig.modRequest.platformProjectRoot;

      const templatesRoot = path.join(projectRoot, 'targets', 'android-widget');
      const javaDest = path.join(
        platformRoot,
        'app/src/main/java/com/kihap/app/KihapCheckinWidgetProvider.kt'
      );
      const resRoot = path.join(platformRoot, 'app/src/main/res');

      copyFileSync(path.join(templatesRoot, 'KihapCheckinWidgetProvider.kt'), javaDest);
      copyDirXmls(path.join(templatesRoot, 'layout'), path.join(resRoot, 'layout'));
      copyDirXmls(path.join(templatesRoot, 'drawable'), path.join(resRoot, 'drawable'));
      copyDirXmls(path.join(templatesRoot, 'xml'), path.join(resRoot, 'xml'));

      const emblemSrc = path.join(projectRoot, 'assets/images/notification-icon.png');
      const emblemDest = path.join(resRoot, 'drawable/widget_kihap_emblem.png');
      copyFileSync(emblemSrc, emblemDest);

      return modConfig;
    },
  ]);
};

const withAndroidWidgetManifest = (config) => {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    const application = manifest.application?.[0];
    if (!application) return modConfig;

    application.receiver = application.receiver || [];
    const alreadyExists = application.receiver.some(
      (r) => r.$?.['android:name'] === RECEIVER_NAME
    );

    if (!alreadyExists) {
      application.receiver.push({
        $: {
          'android:name': RECEIVER_NAME,
          'android:exported': 'true',
          'android:label': 'Check-in Kihap',
        },
        'intent-filter': [
          {
            action: [
              { $: { 'android:name': 'android.appwidget.action.APPWIDGET_UPDATE' } },
              { $: { 'android:name': ACTION_UPDATE } },
            ],
          },
        ],
        'meta-data': [
          {
            $: {
              'android:name': 'android.appwidget.provider',
              'android:resource': '@xml/kihap_checkin_widget_info',
            },
          },
        ],
      });
    }

    return modConfig;
  });
};

module.exports = function withAndroidWidget(config) {
  config = withAndroidWidgetFiles(config);
  config = withAndroidWidgetManifest(config);
  return config;
};
