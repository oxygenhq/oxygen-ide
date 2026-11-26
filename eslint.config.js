const js = require('@eslint/js');
const babelParser = require('@babel/eslint-parser');
const { fixupPluginRules } = require('@eslint/compat');
const globals = require('globals');
const compat = require('eslint-plugin-compat');
const promise = require('eslint-plugin-promise');
// eslint-plugin-flowtype doesn't officially support ESLint 9 - fixupPluginRules() provides the removed APIs it may
// still use (see also "overrides" in package.json)
const flowtype = fixupPluginRules(require('eslint-plugin-flowtype'));
const importPlugin = require('eslint-plugin-import');
const react = require('eslint-plugin-react');

module.exports = [
    {
        ignores: [
            '**/coverage/**',
            '**/.grunt/**',
            'build/Release/**',
            '**/node_modules/**',
            'flow-typed/npm/*',
            '!flow-typed/npm/module_vx.x.x.js',
            'app/main/main.prod.js',
            '**/dist/**',
            '**/dll/**',
            '**/main.js',
            '**/__snapshots__/**',
            'browser-extensions/**',
        ],
    },
    js.configs.recommended,
    {
        files: ['**/*.{js,jsx}'],
        linterOptions: {
            reportUnusedDisableDirectives: 'off',
        },
        languageOptions: {
            parser: babelParser,
            sourceType: 'module',
            parserOptions: {
                allowImportExportEverywhere: true,
                requireConfigFile: false,
                babelOptions: {
                    configFile: './.babelrc',
                },
            },
            globals: {
                ...globals.browser,
                ...globals.node,
            },
        },
        plugins: { flowtype, import: importPlugin, promise, compat, react },
        settings: {
            react: {
                createClass: 'createReactClass',
                pragma: 'React',
                version: 'detect',
            },
        },
        rules: {
            ...react.configs.recommended.rules,
            'template-curly-spacing': 'off',
            'indent': 'off',
            'quotes': ['error', 'single', { avoidEscape: true }],
            'semi': ['error', 'always'],
            'semi-spacing': ['error', { before: false, after: true }],
            'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
            // were part of eslint:recommended in ESLint 8
            'no-extra-semi': 'error',
            'no-mixed-spaces-and-tabs': 'error',
            'no-inner-declarations': 'error',
            'global-require': 'off',
            'no-lonely-if': 'off',
            'linebreak-style': 'off',
            'no-param-reassign': ['error', { props: false }],
            'function-paren-newline': 'off',
            'arrow-parens': 'off',
            'compat/compat': 'error',
            'consistent-return': 'off',
            'comma-dangle': 'off',
            'generator-star-spacing': 'off',
            'import/no-unresolved': 'error',
            'import/no-extraneous-dependencies': 'off',
            'react/require-default-props': 'off',
            'react/forbid-prop-types': 'off',
            'no-console': 'off',
            'no-use-before-define': 'off',
            'no-multi-assign': 'off',
            'promise/param-names': 'error',
            'promise/always-return': 'off',
            'promise/catch-or-return': 'off',
            'promise/no-native': 'off',
            'react/sort-comp': ['error', {
                order: ['type-annotations', 'static-methods', 'lifecycle', 'everything-else', 'render'],
            }],
            'react/jsx-no-bind': 'off',
            'react/jsx-filename-extension': ['error', { extensions: ['.js', '.jsx'] }],
            'react/prefer-stateless-function': 'off',
            'keyword-spacing': ['error', { before: true, after: true }],
            'space-before-blocks': ['error'],
        },
    },
    {
        files: ['app/**/*.{js,jsx}'],
        languageOptions: {
            globals: {
                monaco: 'readonly',
            },
        },
        rules: {
            'no-prototype-builtins': 'off',
            'no-restricted-globals': 'off',
            'no-case-declarations': 'off',
            'flowtype/boolean-style': ['error', 'boolean'],
            // only declares Flow type names for no-undef - has to be 'error' since --quiet does not run 'warn' rules
            'flowtype/define-flow-type': 'error',
            'flowtype/delimiter-dangle': ['error', 'never'],
            'flowtype/generic-spacing': ['error', 'never'],
            'flowtype/no-primitive-constructor-types': 'error',
            'flowtype/no-weak-types': ['error', { any: false, Object: false, Function: false }],
            'flowtype/object-type-delimiter': ['error', 'comma'],
            'flowtype/require-parameter-type': 'off',
            'flowtype/require-return-type': 'off',
            'flowtype/require-valid-file-annotation': 'off',
            'flowtype/semi': ['error', 'always'],
            'flowtype/space-after-type-colon': ['error', 'always'],
            'flowtype/space-before-generic-bracket': ['error', 'never'],
            'flowtype/space-before-type-colon': ['error', 'never'],
            'flowtype/union-intersection-spacing': ['error', 'always'],
            'flowtype/use-flow-type': 'error',
            'flowtype/valid-syntax': 'error',
        },
    },
];
