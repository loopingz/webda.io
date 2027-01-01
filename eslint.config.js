import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";
import unusedImports from "eslint-plugin-unused-imports";
import jsdoc from "eslint-plugin-jsdoc";

const webdaPluginPath = new URL("./packages/eslint-plugin/lib/index.js", import.meta.url);
const webdaPluginSrcDir = fileURLToPath(new URL("./packages/eslint-plugin/src", import.meta.url));
function pluginNeedsBuild() {
  if (!existsSync(webdaPluginPath)) return true;
  const builtMtime = statSync(webdaPluginPath).mtimeMs;
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (walk(full)) return true;
      } else if (
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".spec.ts") &&
        statSync(full).mtimeMs > builtMtime
      ) {
        return true;
      }
    }
    return false;
  };
  return walk(webdaPluginSrcDir);
}
if (pluginNeedsBuild()) {
  const lockDir = new URL("./packages/eslint-plugin/.build-lock", import.meta.url);
  let acquired = false;
  try {
    mkdirSync(lockDir);
    acquired = true;
  } catch {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    const deadline = Date.now() + 30000;
    while (existsSync(lockDir) && Date.now() < deadline) {
      Atomics.wait(view, 0, 0, 50);
    }
  }
  if (acquired) {
    try {
      if (pluginNeedsBuild()) {
        const tscBin = fileURLToPath(
          new URL("./packages/eslint-plugin/node_modules/typescript/bin/tsc", import.meta.url)
        );
        const tsConfig = fileURLToPath(new URL("./packages/eslint-plugin/tsconfig.json", import.meta.url));
        execFileSync(process.execPath, [tscBin, "-p", tsConfig], { stdio: "inherit" });
      }
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  }
}
const { default: webdaPlugin } = await import(webdaPluginPath.href);

export default [
  ...tseslint.configs.recommended,
  {
    ignores: [
      "**/node_modules/**",
      "**/lib/**",
      "**/reports/**",
      "**/coverage/**",
      "**/vendor/**",
      "packages/debug/webui/**",
      "packages/debug-ui/dist/**",
      "packages/compiler/test/**",
      "packages/content-mapper/test/**",
      "packages/compiler/other.ts",
      "**/.webda.d.ts",
      "**/.webda/module.d.ts",
      "packages/cloudevents/src/models/filters/sql/CESQL*.ts",
      "packages/ql/src/WebdaQL*.ts",
      "docs/**"
    ]
  },
  {
    plugins: {
      "unused-imports": unusedImports,
      jsdoc
    },
    files: ["**/*.ts", "**/*.tsx"],
    ignores: [
      "**/*.spec.ts",
      "**/*.spec.tsx",
      "**/*.typecheck.ts",
      "**/src/test/**",
      "sample-apps/*/test/**",
      "test/**"
    ],
    rules: {
      "unused-imports/no-unused-imports": "error",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-declaration-merging": "off",
      "@typescript-eslint/no-unused-vars": ["off", { varsIgnorePattern: "^_", argsIgnorePattern: "^_" }],
      "@typescript-eslint/no-empty-object-type": [
        "error",
        { allowInterfaces: "with-single-extends", allowObjectTypes: "always" }
      ],
      "@typescript-eslint/no-unsafe-function-type": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "no-useless-escape": "off",
      "no-console": "off",
      "func-names": ["error", "always"],
      strict: ["error", "global"],
      "jsdoc/require-jsdoc": [
        "error",
        {
          require: {
            ClassDeclaration: true,
            MethodDefinition: true,
            FunctionDeclaration: true,
            FunctionExpression: true
          },
          contexts: [
            "TSInterfaceDeclaration",
            "TSTypeAliasDeclaration",
            "TSEnumDeclaration",
            "PropertyDefinition",
            "TSInterfaceBody > TSPropertySignature",
            "TSInterfaceBody > TSMethodSignature"
          ],
          checkConstructors: true,
          checkGetters: true,
          checkSetters: true
        }
      ],
      "jsdoc/require-description": ["error", { contexts: ["any"], descriptionStyle: "any", exemptedBy: ["override"] }],
      "jsdoc/require-param": ["error", { exemptedBy: ["override"] }],
      "jsdoc/require-param-description": "error",
      "jsdoc/require-returns": ["error", { exemptedBy: ["override"] }],
      "jsdoc/require-returns-description": "error"
    }
  },
  {
    plugins: {
      "unused-imports": unusedImports
    },
    files: ["**/*.spec.ts", "**/*.spec.tsx", "**/*.typecheck.ts", "**/src/test/**", "sample-apps/*/test/**", "test/**"],
    rules: {
      "unused-imports/no-unused-imports": "error",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-declaration-merging": "off",
      "@typescript-eslint/no-unused-vars": ["off", { varsIgnorePattern: "^_", argsIgnorePattern: "^_" }],
      "@typescript-eslint/no-empty-object-type": [
        "error",
        { allowInterfaces: "with-single-extends", allowObjectTypes: "always" }
      ],
      "@typescript-eslint/no-unsafe-function-type": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "no-useless-escape": "off",
      "no-console": "off",
      "func-names": ["error", "always"],
      strict: ["error", "global"]
    }
  },
  {
    // React components receive one `props` object: documenting it as a whole is enough
    files: ["**/*.tsx"],
    ignores: ["**/*.spec.tsx"],
    rules: {
      "jsdoc/require-param": ["error", { checkDestructured: false, enableFixer: false, checkTypesPattern: "^$" }]
    }
  },
  {
    ...webdaPlugin.configs.recommended,
    files: ["**/*.ts", "**/*.tsx"],
    ignores: [
      "**/*.spec.ts",
      "**/*.spec.tsx",
      "**/*.typecheck.ts",
      "**/src/test/**",
      "sample-apps/*/test/**",
      "test/**"
    ]
  },
  // Must stay last: turns off any rule that conflicts with Prettier
  eslintConfigPrettier
];
