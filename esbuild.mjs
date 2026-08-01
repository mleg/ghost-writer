import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

const context = await esbuild.context({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  external: ["vscode"],
  platform: "node",
  format: "cjs",
  target: "node20",
  sourcemap: production ? false : "inline",
  minify: production,
  treeShaking: production,
  logLevel: "info"
});

if (watch) {
  await context.watch();
  console.log("Ghost Writer: watching for changes...");
} else {
  await context.rebuild();
  await context.dispose();
}
