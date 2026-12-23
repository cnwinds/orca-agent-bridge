// 开发时读取源码清单，正式构建在打包时写入实际发布版本。
import manifest from '../../orca-plugin.json' with { type: 'json' }

declare const __BRIDGE_VERSION__: string
export const pluginVersion =
  typeof __BRIDGE_VERSION__ === 'string' ? __BRIDGE_VERSION__ : manifest.version
