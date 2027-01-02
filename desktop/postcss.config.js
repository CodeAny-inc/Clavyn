import tailwindcss from "@tailwindcss/postcss";

// WebKit, the webview on macOS and Linux, needs its prefix for `user-select`
// and for underline styles. Vite adds prefixes while minifying, which the dev
// server doesn't do.
const webkitPrefixes = {
  postcssPlugin: "webkit-prefixes",
  OnceExit(root) {
    root.walkDecls(/^(user-select|text-decoration)$/, (decl) => {
      const prop = `-webkit-${decl.prop}`;
      if (decl.prop === "text-decoration" && !/double|wavy|dotted|dashed/.test(decl.value)) return;
      if (!decl.parent.some((other) => other.prop === prop)) decl.cloneBefore({ prop });
    });
  },
};

export default { plugins: [tailwindcss, webkitPrefixes] };
