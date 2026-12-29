// scripts/pin_codex.py 从官方 npm 平台包生成。升级时审查差异并重新联调。
export const CODEX_VERSION = '0.177.4'
export const RELEASES = {
  'linux-x64': {
    integrity:
      'sha512-DRvCCqRt4krDATyxcEYVHHniCshGkSlDOAyZXp0APe1y9F3ZFlDnNKZSnGVtQVUPhjR/h5t4GeT8jCp/kUnfFw==',
    size: 156572468,
    files: [
      {
        path: 'codex-resources/bwrap',
        offset: 512,
        size: 492984,
        sha256: '512b7d47b27de10e13e86525a03d43c1a85422021b013bb15dc6384ae51f6425'
      },
      {
        path: 'bin/codex',
        offset: 494080,
        size: 300694200,
        sha256: '3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f'
      },
      {
        path: 'bin/codex-code-mode-host',
        offset: 301189120,
        size: 58927640,
        sha256: '474a5207b4124f527318bf391460727269e56a9654238f412009926824e62052'
      },
      {
        path: 'codex-path/rg',
        offset: 401875968,
        size: 5220648,
        sha256: 'a60f4ad2206cb0234c077d9789231fd8a0f9895ff2e2dbbb3d2c944dc14b2613'
      },
      {
        path: 'codex-package.json',
        offset: 417444352,
        size: 205,
        sha256: 'ecde7ae5cf3fc1181f1931c1df9b51326c4c1199679554cf15455c815b47d103'
      }
    ]
  },
  'linux-arm64': {
    integrity:
      'sha512-vjnkpPe0ZsQRgJSin3gjQ7pxkwXwjNKl6JCVna1aATurelz76ezktRGvjhkZY+T8GK/bGsjFiBgVAtOXt1nM1Q==',
    size: 158903045,
    files: [
      {
        path: 'codex-resources/bwrap',
        offset: 512,
        size: 529304,
        sha256: '0d784834f1674ff02aee25b42f2cbcfd27c5305863806cd6475d0eac8e33c378'
      },
      {
        path: 'bin/codex',
        offset: 530432,
        size: 296758304,
        sha256: '8258eb0e4ebc1e36afd199f9f043b3b7c81fd3bbd164f497838d5a3c0566c8a5'
      },
      {
        path: 'bin/codex-code-mode-host',
        offset: 297289728,
        size: 61991256,
        sha256: 'd7103ea32f0af0482bae6e53e8d1f8ba5926c08ec76dd1f44dcb9dabbb1c45f3'
      },
      {
        path: 'codex-path/rg',
        offset: 402957824,
        size: 4400648,
        sha256: 'f27e3e91d65cb9c31bbc607444a9d315ad5657ac4f2794991832d5d1f9e8b2f7'
      },
      {
        path: 'codex-package.json',
        offset: 418545664,
        size: 206,
        sha256: '2897d825ec65d74049bc3bd471d5d74705eb5c99a4a1f60a42dd5e3ac9893b8c'
      }
    ]
  },
  'darwin-x64': {
    integrity:
      'sha512-bOV0V5q7fUYrZngA2WTbhifGigA1OR4ihub5oBkiokG8uBtoeBoZm7cg4icYQPhqpcB/tuR2doKMa9xZKSFpuQ==',
    size: 152270085,
    files: [
      {
        path: 'bin/codex',
        offset: 512,
        size: 306394736,
        sha256: 'bad17514757c689e7cec0f0a62af85b6e7fc19890e3f2b6c12a0cebe8b9c91d2'
      },
      {
        path: 'bin/codex-code-mode-host',
        offset: 306396160,
        size: 62408864,
        sha256: 'aae7871d4add57d8d2fc736506b7707c143fb4138b1f32c8bcfed46091221818'
      },
      {
        path: 'codex-path/rg',
        offset: 379700736,
        size: 4273072,
        sha256: '7cbcb0a746e2423b63cd3cab002ab8ccec392ea3a78e8a5d1ca82fe2933d0f61'
      },
      {
        path: 'codex-package.json',
        offset: 395194880,
        size: 199,
        sha256: '0d8e7dbc1bfaf9caf1b7784abfb81b2252bbb68fa50fa965444e9025b3dc0bd1'
      }
    ]
  },
  'darwin-arm64': {
    integrity:
      'sha512-3oTLmYi96o82dAFaxdxj0k1csY1Jw4if54aIrYUB1rE5UWNPv/mLzCQW9R4HjsVkuAOn4PUltYc41IJMDBh/9Q==',
    size: 141431477,
    files: [
      {
        path: 'bin/codex',
        offset: 512,
        size: 287628112,
        sha256: '6d04966587a2a8e4673cb93d1e2ea42c750b272b30abfa03c69e70a32012dd53'
      },
      {
        path: 'bin/codex-code-mode-host',
        offset: 287629312,
        size: 59679344,
        sha256: '16d0dfeb115d4fbbf1b9a8c99ed212346088289fb77441c7aead25d3ea6b9ad5'
      },
      {
        path: 'codex-path/rg',
        offset: 357622272,
        size: 3849760,
        sha256: '6ee849f90ba4bdca249522719381f1f04213842bf0dbb9265de53c75e8e64f3f'
      },
      {
        path: 'codex-package.json',
        offset: 373062656,
        size: 200,
        sha256: 'fb2c0b590a27c12009dae9d8716a0bb37deb22e9bc47d3c056c98a15b4e3a6ca'
      }
    ]
  },
  'win32-x64': {
    integrity:
      'sha512-DYswDG//5F6E1/a5g16ymZV5lx5/zdhiY0tIMGqj2mYOD2/LO3/ymubqjP/HFdMfYv3Lx30mYrz8Fx/YscL+dg==',
    size: 165918406,
    files: [
      {
        path: 'bin/codex-code-mode-host.exe',
        offset: 10255360,
        size: 67977520,
        sha256: '62e3c8308cdfdb0bfe300108b10ca33fbd8ca1dc9bd6bf8c9d408501f1a85be6'
      },
      {
        path: 'codex-resources/codex-command-runner.exe',
        offset: 78233600,
        size: 2278192,
        sha256: 'b5933ab6a17e6226f36ad45631aa387ae6951d0935a2ab1eeb94f05d23b08a8b'
      },
      {
        path: 'codex-resources/codex-windows-sandbox-setup.exe',
        offset: 89761280,
        size: 8750896,
        sha256: 'f136a2e50461c972a9fd5547aa9a29e5387db9657a4f7088acec691ff3c6a123'
      },
      {
        path: 'bin/codex.exe',
        offset: 98512896,
        size: 389464880,
        sha256: 'a7e945068d6eee4c2f6ffbaf0e7532fb1f2fbee787f87c967c0303d81a19b03b'
      },
      {
        path: 'codex-path/rg.exe',
        offset: 487978496,
        size: 4074496,
        sha256: 'a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64'
      },
      {
        path: 'codex-package.json',
        offset: 492053504,
        size: 206,
        sha256: 'df2a86a9e92a784b587b1a28211cd24e8a4d50b18f0dff900b5b267548d80174'
      }
    ]
  },
  'win32-arm64': {
    integrity:
      'sha512-c4edkyME8PO+dq1lz5W9KsEqjcnGG3YpOS/lHKqgw0G9N9YMiRkAxHGlXVcA8xpVyl1rO3hYeLrN4vDWHNdAhg==',
    size: 154281269,
    files: [
      {
        path: 'bin/codex-code-mode-host.exe',
        offset: 10392064,
        size: 63572272,
        sha256: '5e33eec8896399668e67c6899ee00df7f18df7e1a3bf2241b4e138e0c02eb18a'
      },
      {
        path: 'codex-resources/codex-command-runner.exe',
        offset: 73965056,
        size: 1999664,
        sha256: 'f49a2fb02215508ead703813ec0a07ba3d3e19c9ba71f744b3a5037b1aedafed'
      },
      {
        path: 'codex-resources/codex-windows-sandbox-setup.exe',
        offset: 84103168,
        size: 7694128,
        sha256: '802e6d8ad86b94e0e51fa824a9326e5e53708988c972af2aea892fb52bbd1ded'
      },
      {
        path: 'bin/codex.exe',
        offset: 91798016,
        size: 328849200,
        sha256: 'c47721f18544b3b6c55f1a8da2ef9844ed5f7a47ca55882e4e8fb43818e46d43'
      },
      {
        path: 'codex-path/rg.exe',
        offset: 420647936,
        size: 3816448,
        sha256: 'ce4647f65e8b7470eff4915df928d4a1760b5f6ed0a35e24d3b1e28b5db61eb9'
      },
      {
        path: 'codex-package.json',
        offset: 424464896,
        size: 207,
        sha256: '081662d3256896d149b0b6fbe416fa3277253d1379f0922cecf364a494125b5b'
      }
    ]
  }
} as const
