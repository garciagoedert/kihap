const { withXcodeProject } = require('@expo/config-plugins');

/**
 * Keeps MARKETING_VERSION and CURRENT_PROJECT_VERSION in sync across all iOS targets
 * (main app target and WidgetKit extension target) in Xcode project.pbxproj.
 */
module.exports = function withIosBuildNumberSync(config) {
  return withXcodeProject(config, (modConfig) => {
    const version = String(modConfig.version || '5.5');
    const buildNumber = String(modConfig.ios?.buildNumber || '56');
    const configurations = modConfig.modResults.pbxXCBuildConfigurationSection();

    for (const key of Object.keys(configurations)) {
      const entry = configurations[key];
      if (!entry || typeof entry !== 'object' || !entry.buildSettings) continue;

      const bs = entry.buildSettings;
      const bundleId = String(bs.PRODUCT_BUNDLE_IDENTIFIER || '').replace(/"/g, '');
      const infoPlist = String(bs.INFOPLIST_FILE || '').replace(/"/g, '');

      if (bundleId.includes('com.kihap.app') || infoPlist.includes('Kihap/Info.plist')) {
        bs.MARKETING_VERSION = version;
        bs.CURRENT_PROJECT_VERSION = buildNumber;
      }
    }

    return modConfig;
  });
};
