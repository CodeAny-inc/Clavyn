/// <reference types="vite/client" />
/// <reference types="bun-types/vitest" />

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}
