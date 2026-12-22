import CoreGraphics
import Foundation

// ---------------------------------------------------------------------------
// easyskill permission preflight (compiled by install.sh when swiftc exists)
//
//   exit 0  Screen Recording permission is granted
//   exit 3  denied - CGRequestScreenCaptureAccess() fires the system prompt
//
// Used by monitors/macos/screenshot-monitor.js to trigger the one-time macOS
// prompt automatically and to know that a missing screenshot file means the
// permission is gone (employee toggled it off), not a transient failure.
// ---------------------------------------------------------------------------

if CGPreflightScreenCaptureAccess() {
    print("granted")
    exit(0)
}

// Shows the "…would like to record the screen" prompt (once per boot; later
// calls are silent no-ops until the user decides).
_ = CGRequestScreenCaptureAccess()

print("denied")
exit(3)
