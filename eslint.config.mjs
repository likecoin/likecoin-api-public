import { defineConfig, globalIgnores } from 'eslint/config';
import { FlatCompat } from '@eslint/eslintrc';
import acrocase from 'eslint-plugin-acrocase';
import tseslint from 'typescript-eslint';

// airbnb-base only ships an eslintrc config, so it is loaded through FlatCompat.
const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

export default defineConfig(
  globalIgnores(['dist/']),
  {
    files: ['**/*.ts', '**/*.js'],
    extends: [
      ...compat.extends('airbnb-base'),
      ...tseslint.configs.recommended,
    ],
    plugins: { acrocase },
    settings: {
      'import/parsers': {
        '@typescript-eslint/parser': ['.ts', '.tsx'],
      },
      'import/resolver': {
        node: {
          extensions: ['.js', '.jsx', '.ts', '.tsx'],
        },
      },
    },
    rules: {
      // Warn only until the existing names are renamed. Property names are
      // skipped: many are API and Firestore fields that cannot change.
      'acrocase/acrocase': [
        'warn',
        {
          acronyms: ['DID', 'EPUB', 'EVM', 'ISCN', 'NFT', 'TTS', 'UTM'],
          properties: 'never',
        },
      ],
      'import/extensions': [
        'error',
        'ignorePackages',
        {
          js: 'never',
          jsx: 'never',
          ts: 'never',
          tsx: 'never',
        },
      ],
      'no-console': 'error',
      'no-await-in-loop': 'off',
      // typescript-eslint 8 reports unused catch bindings by default;
      // v6 did not, and the codebase relies on `catch (err)` placeholders.
      '@typescript-eslint/no-unused-vars': ['error', { caughtErrors: 'none' }],
      '@typescript-eslint/no-explicit-any': 'off',
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ForInStatement',
          message: 'for..in loops iterate over the entire prototype chain, which is virtually never what you want. Use Object.{keys,values,entries}, and iterate over the resulting array.',
        },
        {
          selector: 'LabeledStatement',
          message: 'Labels are a form of GOTO; using them makes code confusing and hard to maintain and understand.',
        },
        {
          selector: 'WithStatement',
          message: '`with` is disallowed in strict mode because it makes code impossible to predict and optimize.',
        },
      ],
    },
  },
);
