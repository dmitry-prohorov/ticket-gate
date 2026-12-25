// The import specifiers of a module's source (`from '…'`, `import('…')`, `import '…'`), comments
// left out. For the boundary tests, which assert what each package may import.
export const importsOf = (text) =>
  [
    ...text
      .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
      .matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm),
  ].map((m) => m[1]);
