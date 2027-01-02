"""将已通过 Node 验签的插件、无界面中心和说明文档打包，生成 GitHub Release 附件。"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
PLUGIN = DIST / "device-bridge"
DOCS = (
    "README.md", "docs/架构.md", "docs/联调与验收.md", "docs/工具接管方案.md",
    "docs/status/board.md", "docs/CLI运行环境.md", "docs/无头Orca.md", "docs/agents/dispatch.md",
    "docs/reviews/断开逻辑处理结果.md",
)
SIGNED = (
    "orca-plugin.json", "worker.mjs", "THIRD-PARTY-NOTICES.txt",
    "src/panel.tsx", "src/protocol.ts",
    "launchers/win32-x64.exe", "launchers/win32-arm64.exe",
    "launchers/darwin-x64", "launchers/darwin-arm64",
    "launchers/linux-x64", "launchers/linux-arm64",
)


def read_file(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or path.resolve(strict=True) != path
            or not 0 < info.st_size <= 8 * 1024 * 1024):
        raise ValueError(f"发布文件类型、链接或大小异常 {path.name}")
    data = path.read_bytes()
    # 依赖代码中包含 PEM 标头常量，同时检查后续的密钥内容。
    if re.search(rb"-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{32}", data.replace(b"\\n", b"\n")):
        raise ValueError(f"发布文件疑似包含私钥 {path.name}")
    return data


def collect(version):
    # 路径由白名单决定，绝不使用清单提供的路径读文件。
    names = (*SIGNED, "release.json")
    for prefix in ("", "src/", "launchers/"):
        directory = PLUGIN / prefix
        if directory.resolve(strict=True) != directory:
            raise ValueError("发布目录中存在链接")
        expected = {
            name.removeprefix(prefix).split("/")[0] for name in names if name.startswith(prefix)
        }
        if {p.name for p in directory.iterdir()} != expected:
            raise ValueError(f"发布目录存在额外或缺失文件 {directory.name}")

    plugin = {name: read_file(PLUGIN / name) for name in names}
    manifest = json.loads(plugin["orca-plugin.json"])
    if (manifest["id"], manifest["main"], manifest["version"]) != ("device-bridge", "worker.mjs", version):
        raise ValueError("插件标识、入口或版本不符")
    release = json.loads(plugin["release.json"])
    entries = [
        {"path": name, "size": len(plugin[name]), "sha256": hashlib.sha256(plugin[name]).hexdigest()}
        for name in SIGNED
    ]
    if (release["format"] != 1 or release["plugin"] != manifest["id"] or release["version"] != version
            or not release["signature"] or release["files"] != entries):
        raise ValueError("发布清单版本或文件摘要不符")

    return {
        **{"device-bridge/" + name: data for name, data in plugin.items()},
        "headless.mjs": read_file(DIST / "headless.mjs"),
        **{name: read_file(ROOT / name) for name in DOCS},
    }


def package(version):
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,7})(?:\.(?:0|[1-9][0-9]{0,7})){2}", version):
        raise ValueError("版本号必须是无 v 前缀的 x.y.z")
    files = collect(version)
    with TemporaryDirectory(dir=DIST) as temp:
        archive = Path(temp) / f"orca-agent-bridge-{version}.zip"
        with ZipFile(archive, "w") as z:
            for name, data in files.items():
                # 固定时间戳和权限，相同输入不会因构建机不同改变 ZIP 元数据。
                entry = ZipInfo(name)
                entry.create_system = 3
                mode = 0o755 if name.startswith("device-bridge/launchers/") else 0o644
                entry.external_attr = (stat.S_IFREG | mode) << 16
                z.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
        with ZipFile(archive) as z:
            if z.namelist() != list(files) or any(z.read(name) != data for name, data in files.items()):
                raise ValueError("压缩包回读校验失败")
        checksum = Path(temp) / "SHA256SUMS.txt"
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        checksum.write_text(f"{digest}  {archive.name}\n", encoding="ascii", newline="\n")
        for path in (archive, checksum):
            path.replace(DIST / path.name)
        print(f"{digest}  {archive.name}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="正式版本号，如 0.9.1")
    package(parser.parse_args().version)
