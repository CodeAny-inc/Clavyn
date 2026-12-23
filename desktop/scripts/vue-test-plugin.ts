// Lets `bun test` import .vue files. bunfig.toml preloads this for the unit
// tests; the app itself is compiled by Vite. It covers what the components
// here use, `<script setup lang="ts">`, an inline template and scoped styles,
// and refuses the rest, so a component is never tested half compiled.
import { plugin } from "bun";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CACHE = join(ROOT, "node_modules/.cache/vue-test-plugin");
const sha256 = (...parts: string[]) => new Bun.CryptoHasher("sha256").update(parts.join("\0")).digest("hex");
// A new compiler or a change to this file makes every cached result stale.
const VERSION = sha256(
  readFileSync(join(ROOT, "node_modules/@vue/compiler-sfc/package.json"), "utf8"),
  readFileSync(import.meta.path, "utf8"),
);

function compile(path: string, source: string) {
  const { compileScript, compileTemplate, parse, registerTS } =
    require("vue/compiler-sfc") as typeof import("vue/compiler-sfc");
  // The compiler asks for TypeScript only to follow props types into other files.
  registerTS(() => require("typescript"));

  const { descriptor, errors } = parse(source, { filename: path });
  if (errors.length) throw new Error(`${path}: ${errors[0]!.message}`);
  const { scriptSetup, slotted, styles, template } = descriptor;
  if (scriptSetup?.lang !== "ts" || !template || template.src || template.lang || styles.some(style => style.module)) {
    throw new Error(`${path}: scripts/vue-test-plugin.ts only compiles <script setup lang="ts"> with an inline HTML template and no CSS modules`);
  }

  const id = sha256(relative(ROOT, path)).slice(0, 8);
  const scoped = styles.some(style => style.scoped);
  // Not inlined, so `wrapper.vm` reaches the variables of <script setup>.
  const script = compileScript(descriptor, { id, inlineTemplate: false, genDefaultAs: "component" });
  const render = compileTemplate({
    id,
    filename: path,
    source: template.content,
    ast: template.ast,
    scoped,
    slotted,
    compilerOptions: { bindingMetadata: script.bindings, expressionPlugins: ["typescript"] },
  });
  if (render.errors.length) throw new Error(`${path}: ${String(render.errors[0])}`);
  const code = [
    script.content,
    render.code.replace(/^export function render/m, "function render"),
    "component.render = render;",
    scoped && `component.__scopeId = "data-v-${id}";`,
    `component.__file = ${JSON.stringify(path)};`,
    "export default component;",
  ].filter(Boolean).join("\n");
  return { code, deps: script.deps ?? [] };
}

// Props can have types from other files, which decide how Vue checks and casts
// them. Those files and their digest are the first line of a cached result.
const digest = (files: string[]) => sha256(...files.map(file => readFileSync(file, "utf8")));
function readCached(file: string) {
  const cached = readFileSync(file, "utf8");
  const { deps, hash } = JSON.parse(cached.slice(2, cached.indexOf("\n")));
  if (digest(deps) !== hash) throw new Error("outdated");
  return cached;
}

plugin({
  name: "vue",
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      // Every test file runs with fresh modules, so without a cache the
      // compiler starts over for each of them.
      const cached = join(CACHE, `${sha256(VERSION, path, source)}.ts`);
      try {
        return { contents: readCached(cached), loader: "ts" };
      } catch {
        const { code, deps } = compile(path, source);
        const contents = `//${JSON.stringify({ deps, hash: digest(deps) })}\n${code}`;
        mkdirSync(CACHE, { recursive: true });
        // Test files run in parallel: a rename never shows a half-written file.
        const partial = `${cached}.${process.pid}`;
        writeFileSync(partial, contents);
        renameSync(partial, cached);
        return { contents, loader: "ts" };
      }
    });
  },
});
