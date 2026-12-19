"""Check immutable lockfiles and known malicious dependencies through OSV."""

import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request

NAME = re.compile(r"(?:@[a-z0-9._-]+/)?[a-z0-9._-]+")
VERSION = re.compile(r"\d+\.\d+\.\d+(?:[-+][\w.-]+)?")


def pnpm_packages(text):
    packages = set()
    blocks = re.findall(r"(?m)^packages:\n(.*?)(?=^\S|\Z)", text, re.DOTALL)
    if not blocks:
        raise ValueError("pnpm lockfile has no packages section")
    for block in blocks:
        for match in re.finditer(r"(?m)^  ([^\n]+):\n(.*?)(?=^  \S|\Z)", block, re.DOTALL):
            key, record = match[1].strip("'\""), match[2]
            name, separator, version = key.rpartition("@")
            if not separator or not NAME.fullmatch(name):
                raise ValueError("Unsupported locked npm package: " + key)
            integrity = re.search(r"\bintegrity:\s*(sha512-[A-Za-z0-9+/=]+)", record)
            if not integrity or len(base64.b64decode(integrity[1][7:], validate=True)) != 64:
                raise ValueError("Locked npm package requires SHA-512 integrity: " + key)
            if version.startswith("file:") and name.startswith("@hyperion/"):
                continue
            if not VERSION.fullmatch(version):
                raise ValueError("Locked npm package requires an exact version: " + key)
            packages.add(("npm", name, version))
    if not packages:
        raise ValueError("pnpm lockfile has no registry packages")
    return packages


def npm_lock_packages(text):
    try:
        document = json.loads(text)
    except json.JSONDecodeError as error:
        raise ValueError("Invalid npm package-lock.json") from error
    if document.get("lockfileVersion") not in {2, 3}:
        raise ValueError("Unsupported npm lockfile version")
    records = document.get("packages")
    if not isinstance(records, dict) or not records:
        raise ValueError("npm lockfile has no packages section")
    packages = set()
    for key in sorted(records):
        if not key:
            continue
        record = records[key]
        if not isinstance(record, dict):
            raise ValueError("Invalid locked npm package record: " + key)
        if "node_modules/" not in key:
            raise ValueError("Unsupported locked npm package: " + key)
        name = key.rsplit("node_modules/", 1)[-1]
        if not NAME.fullmatch(name):
            raise ValueError("Unsupported locked npm package: " + key)
        if record.get("link") is True:
            raise ValueError("Unsupported linked npm package: " + key)
        version = record.get("version")
        if not isinstance(version, str) or not VERSION.fullmatch(version):
            raise ValueError("Locked npm package requires an exact version: " + key)
        integrity = record.get("integrity")
        if not isinstance(integrity, str) or not integrity.startswith("sha512-"):
            raise ValueError("Locked npm package requires SHA-512 integrity: " + key)
        try:
            digest = base64.b64decode(integrity[7:], validate=True)
        except ValueError as error:
            raise ValueError("Locked npm package requires SHA-512 integrity: " + key) from error
        if len(digest) != 64:
            raise ValueError("Locked npm package requires SHA-512 integrity: " + key)
        resolved = record.get("resolved", "")
        if isinstance(resolved, str) and resolved.startswith("file:"):
            if not name.startswith("@hyperion/"):
                raise ValueError("Unsupported local npm package: " + key)
            continue
        if not isinstance(resolved, str) or not resolved.startswith("https://registry.npmjs.org/"):
            raise ValueError("Unsupported npm package source: " + key)
        packages.add(("npm", name, version))
    if not packages:
        raise ValueError("npm lockfile has no registry packages")
    return packages


def npm_packages(text):
    if text.lstrip().startswith("{"):
        return npm_lock_packages(text)
    return pnpm_packages(text)


def cargo_packages(text):
    packages = set()
    document = tomllib.loads(text)
    entries = document.get("package")
    if not isinstance(entries, list):
        raise ValueError("Cargo lockfile has no package section")
    for package in entries:
        source = package.get("source", "")
        if source.startswith("registry+"):
            if not re.fullmatch(r"[0-9a-f]{64}", package.get("checksum", "")):
                raise ValueError("Registry crate requires SHA-256 checksum: " + package["name"])
            packages.add(("crates.io", package["name"], package["version"]))
        elif source.startswith("git+"):
            if not re.search(r"#[0-9a-f]{40}$", source):
                raise ValueError("Git crate requires immutable revision: " + package["name"])
        elif source:
            raise ValueError("Unsupported Cargo source: " + source)
    if not packages:
        raise ValueError("Cargo lockfile has no registry packages")
    return packages


def lockfile_paths(root):
    paths = []
    for directory, dirs, files in os.walk(root):
        dirs[:] = sorted(name for name in dirs if name not in {".git", "node_modules", "target"})
        for filename in sorted(files):
            if filename in {"pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "Cargo.lock"}:
                paths.append(Path(directory) / filename)
    return paths


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("OSV redirect refused")


def osv(path, body=None):
    payload = json.dumps(body).encode() if body is not None else None
    for attempt in range(3):
        request = urllib.request.Request("https://api.osv.dev/v1/" + path, data=payload,
                                        headers={"Content-Type": "application/json", "User-Agent": "hyperion-dependency-check"})
        try:
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=25) as response:
                return json.load(response)
        except (urllib.error.URLError, TimeoutError):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
    raise RuntimeError("OSV dependency check unavailable")


def malicious(advisory):
    identifiers = [advisory["id"], *advisory.get("aliases", [])]
    return (any(identifier.startswith("MAL-") for identifier in identifiers)
            or "CWE-506" in json.dumps(advisory.get("database_specific", {}))
            or bool(re.search(r"\bmalware\b|\bmalicious (?:package|dependency|code|crate)\b",
                              advisory.get("summary", ""), re.IGNORECASE)))


def scan(packages, request=osv):
    packages = sorted(packages)
    identifiers = set()
    for start in range(0, len(packages), 100):
        queries = [{"package": {"ecosystem": ecosystem, "name": name}, "version": version}
                   for ecosystem, name, version in packages[start:start + 100]]
        results = request("querybatch", {"queries": queries})["results"]
        if len(results) != len(queries):
            raise ValueError("OSV returned incomplete dependency results")
        for result in results:
            identifiers.update(item["id"] for item in result.get("vulns", []))
    if any(not re.fullmatch(r"[A-Za-z0-9-]+", identifier) for identifier in identifiers):
        raise ValueError("Invalid OSV advisory identifier")
    blocked = {identifier for identifier in identifiers if identifier.startswith("MAL-")}
    other = sorted(identifiers - blocked)
    with ThreadPoolExecutor(max_workers=8) as pool:
        for advisory in pool.map(lambda identifier: request("vulns/" + urllib.parse.quote(identifier, safe="")), other):
            if malicious(advisory):
                blocked.add(advisory["id"])
    if blocked:
        raise ValueError("Known malicious dependencies detected: " + ", ".join(sorted(blocked)))
    return len(packages)


def main():
    root = Path(__file__).resolve().parents[2]
    paths = lockfile_paths(root)
    packages = set()
    for path in paths:
        text = path.read_text()
        if path.name in {"package-lock.json", "npm-shrinkwrap.json"}:
            packages |= npm_packages(text)
        elif path.name == "pnpm-lock.yaml":
            packages |= pnpm_packages(text)
        elif path.name == "Cargo.lock":
            packages |= cargo_packages(text)
    if not packages:
        raise ValueError("No supported dependency lockfile found")
    count = scan(packages)
    print(f"PASS: immutable lockfile integrity and known-malware advisory checks for {count} dependencies across {len(paths)} lockfiles")


if __name__ == "__main__":
    main()
