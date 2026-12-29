"""Isolate WebKit fixtures in fresh app hosts and keep one XCTest result bundle."""

import json
from pathlib import Path
import plistlib
import sys


built_path, listing_path, output_path = map(Path, sys.argv[1:])
built = plistlib.loads(built_path.read_bytes())
listing = json.loads(listing_path.read_text())
metadata = built["__xctestrun_metadata__"]
if metadata["FormatVersion"] != 1 or len(listing["values"]) != 1 or listing["errors"]:
    raise SystemExit("Expected a single scheme configuration with an enumerated XCTest target")

groups = {}
for test in listing["values"][0]["enabledTests"]:
    target, method = test["identifier"].split("/", 1)
    # Xcode prints Swift method identifiers with (), while the run file uses XCTest selectors.
    selector = method.removesuffix("()")
    # DownloadTrackingTests uses a fresh tracker per test and never opens WebKit.
    # Share one app launch for that suite. All other fixtures stay isolated.
    suite = selector.partition("/")[0]
    host = suite if suite == "DownloadTrackingTests" else selector
    groups.setdefault((target, host), []).append(selector)

configs = []
for (target, host), selectors in groups.items():
    configs.append({
        "Name": f"{target}.{host.replace('/', '.')}",
        "IsEnabled": True,
        "TestTargets": [{**built[target], "OnlyTestIdentifiers": selectors}],
    })
if not configs:
    raise SystemExit("No WebKit tests were discovered")

output_path.write_bytes(plistlib.dumps({
    "__xctestrun_metadata__": {**metadata, "FormatVersion": 2},
    "TestConfigurations": configs,
}))
