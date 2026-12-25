import { build } from 'esbuild'

// 已安装的旧版本只接受固定的发布文件清单，多出文件会使自动更新失败。
// 面板源码按页面拆分，发布时合并回清单中的 src/panel.tsx。
export async function bundlePanel(root) {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ['src/panel.tsx'],
    outfile: 'panel.tsx',
    write: false,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    jsx: 'preserve',
    charset: 'utf8',
    external: ['orca']
  })
  // esbuild 的路径注释随平台变化，去掉后同一份源码在各平台得到相同内容。
  return Buffer.from(outputFiles[0].text.replace(/^\/\/ src\/.*\n/gm, ''))
}
