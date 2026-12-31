// swift-tools-version: 6.0
// PrismKit — the shared Swift package under the Omni app (macOS + iOS).
// Benjamin Life. No third-party dependencies.
import PackageDescription

let package = Package(
    name: "PrismKit",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "PrismKit", targets: ["PrismAuth", "PrismTransport", "PrismSSE", "PrismModels", "OmniClient", "CommsClient"]),
        .library(name: "PrismAuth", targets: ["PrismAuth"]),
        .library(name: "PrismTransport", targets: ["PrismTransport"]),
        .library(name: "PrismSSE", targets: ["PrismSSE"]),
        .library(name: "PrismModels", targets: ["PrismModels"]),
        .library(name: "OmniClient", targets: ["OmniClient"]),
        .library(name: "CommsClient", targets: ["CommsClient"]),
        .library(name: "WatchControls", targets: ["WatchControls"]),
    ],
    targets: [
        .target(name: "PrismAuth"),
        .target(name: "PrismTransport", dependencies: ["PrismAuth", "PrismModels"]),
        .target(name: "PrismSSE"),
        .target(name: "PrismModels"),
        .target(name: "OmniClient", dependencies: ["PrismTransport", "PrismSSE", "PrismModels"]),
        .target(name: "CommsClient", dependencies: ["PrismTransport", "PrismSSE", "PrismModels"]),
        // Settings → Watch, one screen for Omni and Comms.
        .target(name: "WatchControls", dependencies: ["PrismModels", "PrismTransport"]),

        .target(name: "PrismTestSupport", dependencies: ["PrismAuth"], path: "Tests/PrismTestSupport"),
        .testTarget(name: "PrismAuthTests", dependencies: ["PrismAuth", "PrismTestSupport"]),
        .testTarget(name: "PrismTransportTests", dependencies: ["PrismTransport", "PrismTestSupport"]),
        .testTarget(name: "PrismSSETests", dependencies: ["PrismSSE"]),
        .testTarget(name: "PrismModelsTests", dependencies: ["PrismModels"], resources: [.copy("Fixtures")]),
        .testTarget(name: "OmniClientTests", dependencies: ["OmniClient", "PrismTestSupport"]),
        .testTarget(name: "CommsClientTests", dependencies: ["CommsClient", "PrismTestSupport"]),
        .testTarget(name: "WatchControlsTests", dependencies: ["WatchControls", "OmniClient", "CommsClient", "PrismTestSupport"]),
    ],
    swiftLanguageModes: [.v6]
)
