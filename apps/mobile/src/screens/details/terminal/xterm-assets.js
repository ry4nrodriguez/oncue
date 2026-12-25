// The terminal page's copy of xterm and its fit addon, from the app's own
// node_modules. Metro replaces this file's contents at build time
// (`scripts/xterm-transformer.js`), so the page needs no network; under Jest
// it stays empty and the tests pass their own assets.
module.exports = { script: "", fitScript: "", css: "" };
