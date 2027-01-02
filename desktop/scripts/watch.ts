// Runs Bun with the given arguments, and again whenever a source file changes.
// `bun test --watch` follows only files that Bun loads by itself, so an edit to
// a .vue file, which vue-test-plugin.ts compiles, would not start a new run.
import { watch } from "node:fs";
import { join } from "node:path";

let current: Bun.Subprocess | undefined;
function run() {
  current?.kill();
  current = Bun.spawn([process.execPath, ...process.argv.slice(2)], { stdio: ["ignore", "inherit", "inherit"] });
}

// One save can report several events, and editors write temporary files beside
// the source.
let timer: Timer | undefined;
watch(join(import.meta.dir, "../src"), { recursive: true }, (_event, file) => {
  if (!file || !/\.(vue|ts|css)$/.test(file)) return;
  clearTimeout(timer);
  timer = setTimeout(run, 100);
});
run();
