// Lint setup matching the Obsidian community plugin review (eslint-plugin-obsidianmd recommended).
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  globalIgnores(["node_modules", ".test-out", "main.js", "esbuild.config.mjs", "scripts", "test", "i18n-src", "LICENSES"]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.*"] },
      },
    },
  },
]);
