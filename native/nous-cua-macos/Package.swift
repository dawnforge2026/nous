// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "NousCuaMacOS",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .library(
            name: "NousCuaCore",
            targets: ["NousCuaCore"]
        ),
        .executable(
            name: "nous-cua-macos",
            targets: ["NousCuaMacOS"]
        )
    ],
    targets: [
        .target(
            name: "NousCuaCore",
            path: "Sources/NousCuaCore"
        ),
        .executableTarget(
            name: "NousCuaMacOS",
            dependencies: ["NousCuaCore"],
            path: "Sources/NousCuaMacOS"
        ),
        .testTarget(
            name: "NousCuaCoreTests",
            dependencies: ["NousCuaCore"],
            path: "Tests/NousCuaCoreTests"
        )
    ]
)
