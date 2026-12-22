// Runs vue-tsc on Bun. vue-tsc teaches TypeScript about .vue files by patching
// fs.readFileSync while it require()s the compiler. Bun's module loader does
// not read through node:fs, so the patch never applies and every .vue import
// fails with TS2307. A loader plugin hands the same patched source to Bun.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const vueTsc = createRequire(Bun.resolveSync("vue-tsc/package.json", process.cwd()));
const volar = createRequire(vueTsc.resolve("@volar/typescript/package.json"));
const { transformTscContent } = volar("./lib/quickstart/runTsc");
const proxyApi = volar.resolve("./lib/node/proxyCreateProgram");

Bun.plugin({
  name: "vue-tsc",
  setup(build) {
    build.onLoad({ filter: /[\\/]typescript[\\/]lib[\\/]_tsc\.js$/ }, ({ path }) => ({
      contents: transformTscContent(readFileSync(path, "utf8"), proxyApi, [".vue"], []),
      loader: "js",
    }));
  },
});
vueTsc("./index.js").run();
// Outside watch mode the compiler ends the process itself. Bun 1.4 never starts it and would
// leave here with exit code 0 and nothing checked.
if (!process.argv.some((arg) => arg === "-w" || arg === "--watch")) {
  throw new Error(`vue-tsc did not start on Bun ${Bun.version}: use the version in package.json`);
}
