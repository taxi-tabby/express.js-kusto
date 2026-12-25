const js = require('@eslint/js');
const tseslint = require('typescript-eslint');
const prettier = require('eslint-config-prettier');
const globals = require('globals');

module.exports = tseslint.config(
    {
        ignores: [
            'dist/**',
            'coverage/**',
            'node_modules/**',
            '.kusto/**',
            'src/app/db/*/client/**',
        ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    prettier,
    {
        rules: {
            '@typescript-eslint/no-unused-vars': [
                'error',
                {
                    argsIgnorePattern: '^_',
                    varsIgnorePattern: '^_',
                    caughtErrorsIgnorePattern: '^_',
                },
            ],
            '@typescript-eslint/no-explicit-any': 'off',
            // 서버 코드는 `import { log } from '@ext/winston'` 의 로거를 쓴다.
            'no-console': 'error',
        },
    },
    {
        files: ['**/*.js'],
        languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
        rules: { '@typescript-eslint/no-require-imports': 'off', 'no-console': 'off' },
    },
    {
        files: ['tests/**'],
        languageOptions: { globals: { ...globals.jest, ...globals.node } },
        rules: { 'no-console': 'off' },
    },
);
