// Metro's transformer for the app: Expo's own, plus one file. The terminal
// page runs xterm inside a web view that may reach nothing but the session
// socket, so xterm's script and stylesheet are inlined into the bundle at
// build time in place of `src/screens/details/terminal/xterm-assets.js`.
// Every other file goes to Expo's transformer unchanged.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ASSETS_FILE = path.join("src", "screens", "details", "terminal", "xterm-assets.js");

function upstream() {
  const expo = require.resolve("expo/package.json", { paths: [__dirname] });
  return require(
    require.resolve("@expo/metro-config/babel-transformer", { paths: [path.dirname(expo)] }),
  );
}

/** @param {string} name */
function packageDir(name) {
  return path.dirname(require.resolve(`${name}/package.json`, { paths: [__dirname] }));
}

/** xterm's files, with the source-map comment dropped so the page asks for nothing. */
function readXtermAssets() {
  const xterm = packageDir("@xterm/xterm");
  const fit = packageDir("@xterm/addon-fit");
  const strip = (/** @type {string} */ text) =>
    text.replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n");
  return {
    script: strip(fs.readFileSync(path.join(xterm, "lib", "xterm.js"), "utf8")),
    fitScript: strip(fs.readFileSync(path.join(fit, "lib", "addon-fit.js"), "utf8")),
    css: fs.readFileSync(path.join(xterm, "css", "xterm.css"), "utf8"),
  };
}

/** @param {string} filename */
function isAssetsFile(filename) {
  return path.normalize(filename).endsWith(ASSETS_FILE);
}

module.exports = {
  readXtermAssets,
  isAssetsFile,
  /** @param {{ filename: string; src: string }} props */
  transform(props) {
    const src = isAssetsFile(props.filename)
      ? `module.exports = ${JSON.stringify(readXtermAssets())};\n`
      : props.src;
    return upstream().transform({ ...props, src });
  },
  // Metro keys its cache on this, so a new xterm or a change here rebuilds the page.
  getCacheKey() {
    const versions = ["@xterm/xterm", "@xterm/addon-fit"].map(
      (name) => require(path.join(packageDir(name), "package.json")).version,
    );
    const own = crypto.createHash("sha1").update(fs.readFileSync(__filename)).digest("hex");
    const inner = upstream().getCacheKey?.() ?? "";
    return [own, ...versions, inner].join(":");
  },
};
