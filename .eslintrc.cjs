module.exports = {
  root: true,
  env: { browser: true, es2020: true },
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:react-hooks/recommended',
  ],
  ignorePatterns: ['dist', '.eslintrc.cjs'],
  parser: '@typescript-eslint/parser',
  plugins: ['react-refresh'],
  rules: {
    'react-refresh/only-export-components': [
      'warn',
      { allowConstantExport: true },
    ],
    // 关闭“禁止使用 any 类型”的规则
    '@typescript-eslint/no-explicit-any': 'off',
    // 将“禁止未使用的变量”的规则，从“报错”降级为“警告”
    // 以下划线开头的参数/变量表示有意不使用（如 IPC 回调的 event）
    '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    // 允许 while (true) 这类循环，循环内部自行 break
    'no-constant-condition': ['error', { checkLoops: false }],
    "no-undef": "off",
  },
}
