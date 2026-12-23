import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Boundary rule (F-10 and F-12 enforce it in CI as well): this repo never imports Marketplace code.
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ regex: '^@kiorly/marketplace(/|$)', message: 'Provider Sites must not depend on Marketplace code.' }] }],
    },
  },
);
