const { withAppBuildGradle } = require('@expo/config-plugins');

/**
 * Configures Android release signing in android/app/build.gradle using native/credentials.json.
 * Falls back cleanly to debug signing only when credentials.json is absent.
 */
module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (modConfig) => {
    let contents = modConfig.modResults.contents;

    if (!contents.includes('import groovy.json.JsonSlurper')) {
      contents = `import groovy.json.JsonSlurper\n\n${contents}`;
    }

    if (!contents.includes('def credsFile = rootProject.file')) {
      contents = contents.replace(
        /(signingConfigs\s*\{\s*\n\s*debug\s*\{[\s\S]*?\n\s*\})/,
        `$1
        release {
            def credsFile = rootProject.file('../credentials.json')
            if (credsFile.exists()) {
                def creds = new JsonSlurper().parse(credsFile)
                def ks = creds?.android?.keystore
                if (ks?.keystorePath) {
                    storeFile rootProject.file('../' + ks.keystorePath)
                    storePassword ks.keystorePassword
                    keyAlias ks.keyAlias
                    keyPassword ks.keyPassword
                }
            }
        }`
      );
    }

    contents = contents.replace(
      /(buildTypes\s*\{[\s\S]*?\brelease\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/,
      `$1signingConfig signingConfigs.release.storeFile != null ? signingConfigs.release : signingConfigs.debug`
    );

    modConfig.modResults.contents = contents;
    return modConfig;
  });
};
