/** Only rules that catch real mistakes; layout and style are left to the reviewer. */
import hooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config({
  files: ["**/*.{ts,tsx}"],
  extends: [tseslint.configs.base],
  plugins: { "react-hooks": hooks },
  linterOptions: { reportUnusedDisableDirectives: "off" },
  rules: {
    "react-hooks/rules-of-hooks": "error",
    "react-hooks/exhaustive-deps": "warn",
    "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true }],
    "no-self-assign": "error",
    "no-dupe-else-if": "error",
    "no-unsafe-finally": "error",
    "no-constant-binary-expression": "error",
    eqeqeq: ["error", "smart"],
  },
});
