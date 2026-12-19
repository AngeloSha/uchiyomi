"""Run each discovered XCTest method in its own app host, in one result bundle."""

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

configs = []
for test in listing["values"][0]["enabledTests"]:
    target, method = test["identifier"].split("/", 1)
    # Xcode prints Swift method identifiers with (), while the run file uses XCTest selectors.
    selector = method.removesuffix("()")
    configs.append({
        "Name": f"{target}.{selector.replace('/', '.')}",
        "IsEnabled": True,
        "TestTargets": [{**built[target], "OnlyTestIdentifiers": [selector]}],
    })
if not configs:
    raise SystemExit("No WebKit tests were discovered")

output_path.write_bytes(plistlib.dumps({
    "__xctestrun_metadata__": {**metadata, "FormatVersion": 2},
    "TestConfigurations": configs,
}))
