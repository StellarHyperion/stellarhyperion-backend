import json
import tempfile
import unittest
from pathlib import Path

from check_dependencies import npm_packages, pnpm_packages, cargo_packages, scan, lockfile_paths

INTEGRITY = "sha512-" + "A" * 86 + "=="


class DependencyChecks(unittest.TestCase):
    def test_all_pnpm_documents_are_scanned(self):
        document = "packages:\n  package@1.2.3:\n    resolution: {integrity: " + INTEGRITY + "}\nsnapshots:\n"
        text = document + "---\n" + document.replace("package@", "@scope/second@")
        self.assertEqual(pnpm_packages(text), {("npm", "package", "1.2.3"), ("npm", "@scope/second", "1.2.3")})

    def test_npm_package_lock_scans_registry_packages_and_local_hyperion_tarball(self):
        document = {
            "lockfileVersion": 3,
            "packages": {
                "": {"version": "0.1.0"},
                "node_modules/package": {"version": "1.2.3", "resolved": "https://registry.npmjs.org/package/-/package-1.2.3.tgz", "integrity": INTEGRITY},
                "node_modules/@scope/first/node_modules/second": {"version": "2.0.0-beta.1", "resolved": "https://registry.npmjs.org/second/-/second-2.0.0-beta.1.tgz", "integrity": INTEGRITY},
                "node_modules/@hyperion/protocol": {"version": "0.1.0", "resolved": "file:hyperion-protocol-0.1.0.tgz", "integrity": INTEGRITY},
            },
        }
        self.assertEqual(npm_packages(json.dumps(document)), {("npm", "package", "1.2.3"), ("npm", "second", "2.0.0-beta.1")})

    def test_missing_weak_integrity_and_floating_versions_are_rejected(self):
        for text in ("packages:\n  package@1.2.3:\n    resolution: {}\n",
                     "packages:\n  package@1.2.3:\n    resolution: {integrity: sha1-AAAA}\n",
                     "packages:\n  package@latest:\n    resolution: {integrity: " + INTEGRITY + "}\n"):
            with self.assertRaises(ValueError):
                npm_packages(text)
        base = {"lockfileVersion": 3, "packages": {
            "node_modules/package": {"version": "1.2.3", "resolved": "https://registry.npmjs.org/package/-/package-1.2.3.tgz", "integrity": INTEGRITY}}}
        for mutate in (
            lambda p: p["packages"]["node_modules/package"].pop("integrity"),
            lambda p: p["packages"]["node_modules/package"].update(integrity="sha1-AAAA"),
            lambda p: p["packages"]["node_modules/package"].update(version="latest"),
            lambda p: p["packages"]["node_modules/package"].update(resolved="https://evil.example/package.tgz"),
        ):
            document = json.loads(json.dumps(base))
            mutate(document)
            with self.assertRaises(ValueError):
                npm_packages(json.dumps(document))

    def test_local_file_npm_package_outside_hyperion_is_rejected(self):
        document = {"lockfileVersion": 3, "packages": {
            "node_modules/other": {"version": "1.2.3", "resolved": "file:other.tgz", "integrity": INTEGRITY}}}
        with self.assertRaises(ValueError):
            npm_packages(json.dumps(document))

    def test_cargo_registry_checksums_and_git_revisions_are_required(self):
        prefix = '[[package]]\nname="package"\nversion="1.2.3"\n'
        checksum = 'checksum="' + 'a' * 64 + '"\n'
        text = prefix + 'source="registry+https://github.com/rust-lang/crates.io-index"\n' + checksum
        self.assertEqual(cargo_packages(text), {("crates.io", "package", "1.2.3")})
        with self.assertRaises(ValueError):
            cargo_packages(text.replace(checksum, ""))
        with self.assertRaises(ValueError):
            cargo_packages(text + prefix + 'source="git+https://example.com/repo#main"\n')

    def test_discovery_skips_dependency_dirs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "package-lock.json").write_text("{}")
            (root / "node_modules" / "x").mkdir(parents=True)
            (root / "node_modules" / "x" / "package-lock.json").write_text("{}")
            self.assertEqual(lockfile_paths(root), [root / "package-lock.json"])

    def test_malware_records_and_aliases_block(self):
        for identifier, advisory in [("MAL-2026-1", None),
                                     ("GHSA-example", {"id": "GHSA-example", "aliases": ["MAL-2026-1"]}),
                                     ("RUSTSEC-2026-1", {"id": "RUSTSEC-2026-1", "summary": "Malicious package"})]:
            def request(path, body=None):
                return {"results": [{"vulns": [{"id": identifier}]}]} if path == "querybatch" else advisory
            with self.assertRaisesRegex(ValueError, "malicious"):
                scan({("npm", "package", "1.2.3")}, request)

    def test_missing_results_and_unavailable_service_fail_closed(self):
        for request in (lambda *args: {"results": []}, lambda *args: (_ for _ in ()).throw(OSError("offline"))):
            with self.assertRaises((ValueError, OSError)):
                scan({("npm", "package", "1.2.3")}, request)

    def test_clean_scan_checks_each_exact_package_version(self):
        seen = []
        def request(path, body=None):
            seen.extend(body["queries"])
            return {"results": [{} for _ in body["queries"]]}
        self.assertEqual(scan({("npm", "package", "1.2.3")}, request), 1)
        self.assertEqual(seen[0]["version"], "1.2.3")


if __name__ == "__main__":
    unittest.main()
