const esbuild = require("esbuild");
const watch = process.argv.includes("--watch");
const test = process.argv.includes("--test");
const options = {
  entryPoints: [test ? "test/unit.test.ts" : "src/extension.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  outfile: test ? "dist-test/unit.test.js" : "dist/extension.js",
  external: ["vscode"],
  loader: { ".py": "text" },
  sourcemap: true
};
if (watch) {
  esbuild.context(options).then(ctx => ctx.watch());
} else {
  esbuild.build(options).catch(() => process.exit(1));
}
