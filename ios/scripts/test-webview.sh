#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
[[ -f web/out/mobile-assets.json ]] || { echo 'Build web/out before running WebKit tests' >&2; exit 1; }
output="${1:-ios/build/WebViewCI}"
[[ ! -e "$output" ]] || { echo "Output already exists: $output" >&2; exit 1; }
mkdir -p "$output"
node ios/scripts/prepare-webview-fixture.mjs
simulator="${UCHI_SIMULATOR_ID:-}"
device_type="${UCHI_SIMULATOR_DEVICE_TYPE:-com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro}"
created=false
cleanup() {
  if [[ "$created" == true ]]; then
    xcrun simctl shutdown "$simulator" >/dev/null 2>&1 || true
    xcrun simctl delete "$simulator" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
xcrun simctl list runtimes --json > "$output/runtimes.json"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-version)"
runtime_args=(--runtimes "$output/runtimes.json" --sdk "$sdk" --device-type "$device_type")
if [[ -n "${UCHI_SIMULATOR_RUNTIME_BUILD:-}" ]]; then
  runtime_args+=(--build "$UCHI_SIMULATOR_RUNTIME_BUILD")
fi
if [[ -n "$simulator" ]]; then
  xcrun simctl list devices --json > "$output/devices.json"
  runtime_args+=(--simulator "$simulator" --devices "$output/devices.json")
fi
runtime="$(python3 ios/scripts/select-simulator-runtime.py "${runtime_args[@]}")"
if [[ -z "$simulator" ]]; then
  simulator="$(xcrun simctl create 'Uchiyomi CI' "$device_type" "$runtime")"
  created=true
fi
xcrun simctl bootstatus "$simulator" -b
if [[ "$created" == true ]]; then
  # The first boot performs data migration. On hosted iOS 27.2 simulators,
  # ScreenTimeSettingsAgent can remain blocked on the background scheduler
  # afterward and exhaust the app's cooperative threads during WebKit tests.
  # Restart those services before tests, after the initial migration attempt.
  # Only restart our disposable simulator; leave caller-owned devices untouched.
  xcrun simctl shutdown "$simulator"
  xcrun simctl bootstatus "$simulator" -b
fi
# Keep simulator signing enabled: the Keychain fixture needs it. No Apple team is needed.
build_args=(-project ios/Uchiyomi.xcodeproj -scheme Uchiyomi -configuration Debug
  -destination "platform=iOS Simulator,id=$simulator"
  -derivedDataPath "$output/DerivedData"
  -test-timeouts-enabled YES -default-test-execution-time-allowance 300 -maximum-test-execution-time-allowance 600
  ONLY_ACTIVE_ARCH=YES
  DEVELOPMENT_TEAM= CODE_SIGN_IDENTITY=- UCHI_APP_BUNDLE_IDENTIFIER=org.uchiyomi.ci
  UCHI_TEST_BUNDLE_IDENTIFIER=org.uchiyomi.ci.tests)
# Hosted WebKit helpers can outlive a WKWebView and stall another fixture in the
# same app process. Each test configuration launches a fresh app on this simulator.
# Build once and let one XCTest session run all configurations sequentially.
xcodebuild "${build_args[@]}" build-for-testing 2>&1 | tee "$output/test.log"
products="$output/DerivedData/Build/Products"
runs=("$products"/*.xctestrun)
[[ ${#runs[@]} -eq 1 && -f "${runs[0]}" ]] || { echo 'Expected one built XCTest run' >&2; exit 1; }
destination=(-destination "platform=iOS Simulator,id=$simulator")
xcodebuild -xctestrun "${runs[0]}" "${destination[@]}" -enumerate-tests \
  -test-enumeration-style flat -test-enumeration-format json -test-enumeration-output-path "$output/test-list.json" \
  -resultBundlePath "$output/DerivedData/enumeration.xcresult" test-without-building 2>&1 | tee -a "$output/test.log"
# __TESTROOT__ in the built run is relative to the run file's directory.
python3 ios/scripts/isolate-webview-tests.py "${runs[0]}" "$output/test-list.json" "$products/Isolated.xctestrun"
xcodebuild -xctestrun "$products/Isolated.xctestrun" "${destination[@]}" -parallel-testing-enabled NO \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 300 -maximum-test-execution-time-allowance 600 \
  -resultBundlePath "$output/tests.xcresult" test-without-building 2>&1 | tee -a "$output/test.log"
xcrun xcresulttool get test-results summary --path "$output/tests.xcresult" --compact > "$output/summary.json"
python3 - "$output/test-list.json" "$output/summary.json" <<'PY'
import json
from pathlib import Path
import sys

planned = len(json.loads(Path(sys.argv[1]).read_text())["values"][0]["enabledTests"])
reported = json.loads(Path(sys.argv[2]).read_text())["totalTestCount"]
if reported != planned:
    raise SystemExit(f"XCTest reported {reported} of {planned} discovered tests")
PY
