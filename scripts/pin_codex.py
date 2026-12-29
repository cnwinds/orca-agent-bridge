"""仅供维护者更新版本。核验官方 npm 包，生成固定文件清单，运行插件不需要 Python。"""
import argparse
import base64
import concurrent.futures
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = "https://registry.npmjs.org/"
TARGETS = {"linux": "unknown-linux-musl", "darwin": "apple-darwin", "win32": "pc-windows-msvc"}
ARCHES = {"x64": "x86_64", "arm64": "aarch64"}


def metadata(version):
    with urlopen(REGISTRY + "@openai%2fcodex/" + version, timeout=45) as response:
        data = json.load(response)
    if data["name"] != "@openai/codex" or data["version"] != version:
        raise ValueError("npm 包名或版本不符")
    return data


def pin(version, platform, arch):
    key = platform + "-" + arch
    pkg = version + "-" + key
    info = metadata(pkg)
    dist = info["dist"]
    url = REGISTRY + "@openai/codex/-/codex-" + pkg + ".tgz"
    if dist["tarball"] != url or info["os"] != [platform] or info["cpu"] != [arch]:
        raise ValueError("平台或来源不符 " + key)
    prefix = f"package/vendor/{ARCHES[arch]}-{TARGETS[platform]}/"
    ext = ".exe" if platform == "win32" else ""
    paths = {"codex-package.json", "bin/codex"+ext, "bin/codex-code-mode-host"+ext,
             "codex-path/rg"+ext}
    if platform == "win32":
        paths.update({"codex-resources/codex-command-runner.exe",
                      "codex-resources/codex-windows-sandbox-setup.exe"})
    if platform == "linux":
        paths.add("codex-resources/bwrap")
    files = []
    with tempfile.TemporaryFile() as archive:
        digest = hashlib.sha512()
        with urlopen(url, timeout=90) as response:
            if response.geturl() != url:
                raise ValueError("不允许重定向")
            while chunk := response.read(1024 * 1024):
                archive.write(chunk)
                digest.update(chunk)
                if archive.tell() > 256 * 1024 * 1024:
                    raise ValueError("安装包超过限制")
        size = archive.tell()
        if "sha512-" + base64.b64encode(digest.digest()).decode() != dist["integrity"]:
            raise ValueError("官方完整性检查失败")
        archive.seek(0)
        with tarfile.open(mode="r|gz", fileobj=archive) as bundle:
            for member in bundle:
                if not member.name.startswith(prefix):
                    continue
                path = member.name[len(prefix):]
                if path not in paths:
                    if not path.startswith("codex-resources/voice/"):
                        print("未选用", key, path, flush=True)
                    continue
                if not member.isfile():
                    raise ValueError("非普通文件 " + path)
                paths.remove(path)
                with bundle.extractfile(member) as stream:
                    sha = hashlib.file_digest(stream, "sha256").hexdigest()
                files.append(dict(path=path, offset=member.offset_data, size=member.size, sha256=sha))
    if paths:
        raise ValueError("缺少文件 " + key + repr(paths))
    print("已核验", key, size, len(files), flush=True)
    return key, dict(integrity=dist["integrity"], size=size, files=files)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    args = argparse.ArgumentParser()
    args.add_argument("version")
    args.add_argument("--output", type=Path, help="只生成候选兼容清单，保留内置版本")
    options = args.parse_args()
    version = options.version
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("请指定稳定版本")
    aliases = metadata(version)["optionalDependencies"]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        futures = []
        for platform in TARGETS:
            for arch in ARCHES:
                key = platform + "-" + arch
                if aliases.get("@openai/codex-" + key) != "npm:@openai/codex@" + version + "-" + key:
                    raise ValueError("平台包别名不符 " + key)
                futures.append(pool.submit(pin, version, platform, arch))
        releases = dict(f.result() for f in futures)
    if options.output:
        entries = [dict(id="codex", version=version, pkg="@openai/codex", channel="stable",
                        platform=k, **v) for k, v in releases.items()]
        options.output.write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
        return
    text = "// scripts/pin_codex.py 从官方 npm 平台包生成。升级时审查差异并重新联调。\n"
    text += f"export const CODEX_VERSION = '{version}'\n"
    text += "export const RELEASES = " + json.dumps(releases, indent=2) + " as const\n"
    (ROOT / "src/core/releases.ts").write_text(text, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
