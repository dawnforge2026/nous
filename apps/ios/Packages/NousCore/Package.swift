// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "NousCore",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "NousCore",
            targets: ["NousCore"]
        ),
    ],
    dependencies: [],
    targets: [
        .target(
            name: "NousCore",
            dependencies: [],
            resources: [
                .copy("PrivacyInfo.xcprivacy"),
            ],
            linkerSettings: [
                .linkedLibrary("sqlite3"),
                .linkedLibrary("z"),
            ]
        ),
        .testTarget(
            name: "NousCoreTests",
            dependencies: ["NousCore"]
        ),
    ]
)
