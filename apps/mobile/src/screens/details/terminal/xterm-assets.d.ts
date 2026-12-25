/** xterm's script, its fit addon's script, and its stylesheet, inlined at build time. */
declare const assets: {
  readonly script: string;
  readonly fitScript: string;
  readonly css: string;
};
export = assets;
