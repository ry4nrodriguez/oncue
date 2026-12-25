// Metro's configuration for the app: Expo's defaults, plus one rule. The
// shared client package keeps its own React for its tests, so a bare `react`
// imported from its source would find that copy beside it. Every import of
// React, React DOM, or React Native is resolved from this app instead, so the
// bundle holds exactly one of each; `scripts/check-one-react.mjs` proves it.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

/** Packages the app must hold one copy of, whoever imports them. */
const SINGLETONS = ["react", "react-dom", "react-native"];
const APP_ORIGIN = path.join(__dirname, "package.json");

function isSingleton(moduleName) {
  return SINGLETONS.some((name) => moduleName === name || moduleName.startsWith(`${name}/`));
}

const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = upstream ?? context.resolveRequest;
  if (isSingleton(moduleName)) {
    return resolve({ ...context, originModulePath: APP_ORIGIN }, moduleName, platform);
  }
  return resolve(context, moduleName, platform);
};

// The terminal page's xterm is inlined into the bundle at build time
// (`scripts/xterm-transformer.js`); every other file goes to Expo's transformer.
config.transformer.babelTransformerPath = require.resolve("./scripts/xterm-transformer.js");

module.exports = config;
