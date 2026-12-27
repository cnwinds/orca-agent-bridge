"""从上游元数据和压缩包核验文件。只生成候选清单，不安装、不运行、不签名。"""
import argparse
import base64
import concurrent.futures
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile
from urllib.request import urlopen

REGISTRY = "https://registry.npmjs.org/"
PLATFORMS = [os + "-" + arch for os in ["win32", "linux", "darwin"] for arch in ["x64", "arm64"]]
LIMIT = 256 * 1024 * 1024


def fetch(url, limit):
    with urlopen(url, timeout=45) as r:
        if r.geturl() != url:
            raise ValueError("下载发生跳转")
        result = r.read(limit + 1)
        if len(result) > limit:
            raise ValueError("超出大小限制")
        return result


def package(pkg, version):
    info = json.loads(fetch(REGISTRY + pkg.replace("/", "%2f") + "/" + version, 4194304))
    if info["name"] != pkg or info["version"] != version:
        raise ValueError("包名或版本不符")
    return info


def sha512(data):
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


def pin(agent, version, platform, cache=None):
    win = platform.startswith("win32-")
    suffix = ".exe" if win else ""
    target = "bin/" + agent + suffix
    if agent == "node":
        pkg = "node"
        base = "https://nodejs.org/dist/v" + version + "/"
        name = platform.replace("win32-", "win-") + "/node.exe" if win else "node-v" + version + "-" + platform + ".tar.gz"
        url = base + name
        sums = {line.split()[1]: line.split()[0] for line in fetch(base + "SHASUMS256.txt", 65536).decode().splitlines() if line.strip()}
        sha = sums[name]
        paths = {} if win else {name[:-7] + "/bin/node": target}
    else:
        if agent == "pi":
            pkg = "@earendil-works/pi-coding-agent"
            paths = {"package/package.json": "package.json"}
        else:
            if agent == "opencode":
                pkg = "opencode-" + platform.replace("win32-", "windows-") + ("-baseline" if platform.endswith("x64") else "")
                paths = {"package/" + target: target}
                parent = "opencode-ai"
            else:
                pkg = "@anthropic-ai/claude-code-" + platform
                paths = {"package/claude" + suffix: target}
                parent = "@anthropic-ai/claude-code"
            if package(parent, version)["optionalDependencies"].get(pkg) != version:
                raise ValueError("平台依赖不符")
        info = package(pkg, version)
        url = REGISTRY + pkg + "/-/" + pkg.split("/")[-1] + "-" + version + ".tgz"
        if info["dist"]["tarball"] != url:
            raise ValueError("安装包地址不符")
    file = cache / (agent + "-" + version + "-" + platform + ".bin") if cache else None
    data = file.read_bytes() if file and file.exists() else fetch(url, LIMIT)
    integrity = sha512(data)
    if agent == "node":
        if hashlib.sha256(data).hexdigest() != sha:
            raise ValueError("Node.js 摘要不符")
    elif integrity != info["dist"]["integrity"]:
        raise ValueError("npm 摘要不符")
    if file and not file.exists():
        file.write_bytes(data)
    files = []
    if agent == "node" and win:
        files.append(dict(path=target, size=len(data), offset=0, sha256=sha))
    else:
        import io
        with tarfile.open(mode="r|gz", fileobj=io.BytesIO(data)) as bundle:
            for item in bundle:
                if item.offset_data + item.size > 640 * 1024 * 1024:
                    raise ValueError("解包超限")
                if agent == "pi" and re.fullmatch(r"package/dist/bundle/(chunks/)?[A-Za-z0-9_.-]+\.js", item.name):
                    paths[item.name] = item.name[8:]
                if item.name not in paths:
                    if agent in ("claude", "opencode") and item.size > 100000:
                        print(item.name, item.size, file=sys.stderr)
                    continue
                if not item.isfile():
                    raise ValueError("不是普通文件")
                with bundle.extractfile(item) as stream:
                    digest = hashlib.file_digest(stream, "sha256").hexdigest()
                files.append(dict(path=paths.pop(item.name), size=item.size, offset=item.offset_data, sha256=digest))
        if paths:
            raise ValueError("缺少必需文件 " + str(paths))
    print("已核验", agent, platform, len(data), len(files), file=sys.stderr, flush=True)
    return dict(id=agent, version=version, platform=platform, channel="stable", pkg=pkg, integrity=integrity, size=len(data), files=files)


if __name__ == "__main__":
    sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("agent", choices=["node", "claude", "pi", "opencode"])
    parser.add_argument("version")
    parser.add_argument("--platform", choices=PLATFORMS)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"\d{1,8}\.\d{1,8}\.\d{1,8}", args.version):
        raise ValueError("请指定稳定版本")
    platforms = ["any"] if args.agent == "pi" else [args.platform] if args.platform else PLATFORMS
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        result = list(pool.map(lambda p: pin(args.agent, args.version, p, args.cache), platforms))
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8", newline="\n")
