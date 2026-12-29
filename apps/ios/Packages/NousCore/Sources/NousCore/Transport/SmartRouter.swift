import Foundation
import Network

public typealias DirectTransportFactory = @Sendable (URL, String, @escaping @Sendable (String) -> Void) -> any HubTransport
public typealias RelayTransportFactory = @Sendable (PairingQrRelayInfo, NousIdentity, Bool, @escaping @Sendable (String) -> Void) throws -> any HubTransport

public enum NetworkInterfaceKind: String, Sendable, Equatable {
    case wifi
    case wiredEthernet
    case cellular
    case other
}

/// Intelligent Happy Eyeballs Transport Router with Layer 5 `intranet_only` Hard Guard:
/// - **Layer 5 Client Hard Guard**: when `hub.networkBoundary == .intranetOnly`, NEVER instantiates,
///   dials, or falls back to `RelayTransport`.
/// - **Happy Eyeballs Staggered Race**: probes Direct URLs with a 300ms head-start; automatically
///   falls back to E2EE Blind Relay if Direct is unreachable or times out.
/// - **Seamless Hot-Switch**: monitors `NWPathMonitor` network transitions and silently probes Direct
///   when currently on Relay to upgrade back to LAN/VPN without interrupting UI state.
public actor SmartRouter {
    public static let defaultDirectHeadStartMs: UInt64 = 300

    public let hub: HubProfile
    private let deviceToken: String
    private let identity: NousIdentity?
    private let directHeadStartMs: UInt64
    private let directFactory: DirectTransportFactory
    private let relayFactory: RelayTransportFactory
    private let onStatusChanged: (@Sendable (ConnectionStatus) -> Void)?
    private var onTransportChanged: (@Sendable (any HubTransport, ConnectionStatus) -> Void)?
    private var onRevoked: (@Sendable (String) -> Void)?

    private var activeTransport: (any HubTransport)?
    private var currentStatus: ConnectionStatus = ConnectionStatus(badge: .offline)
    private var lastInterfaceKind: NetworkInterfaceKind?
    private var pathMonitor: NWPathMonitor?
    private let monitorQueue = DispatchQueue(label: "org.nous.ios.smartrouter.net")
    private var hasStartedResolving = false
    private var inFlightResolveTask: Task<any HubTransport, Error>?
    private var resolveEpoch: Int = 0
    private var isTransitionProbing = false

    public init(
        hub: HubProfile,
        deviceToken: String,
        identity: NousIdentity?,
        directHeadStartMs: UInt64 = SmartRouter.defaultDirectHeadStartMs,
        enablePathMonitor: Bool = true,
        directFactory: @escaping DirectTransportFactory = { url, token, onRevoked in
            DirectTransport(
                baseUrl: url,
                deviceToken: token,
                transportKind: DirectTransport.inferBadge(for: url),
                onRevoked: onRevoked
            )
        },
        relayFactory: @escaping RelayTransportFactory = { relayInfo, identity, allowInsecure, onRevoked in
            try RelayTransport(
                relayUrl: relayInfo.url,
                roomId: relayInfo.roomId,
                peerIdentity: identity,
                hubPublicKeyPem: relayInfo.hubPublicKeyPem,
                allowLocalInsecureWs: allowInsecure,
                onRevoked: onRevoked
            )
        },
        onStatusChanged: (@Sendable (ConnectionStatus) -> Void)? = nil,
        onTransportChanged: (@Sendable (any HubTransport, ConnectionStatus) -> Void)? = nil,
        onRevoked: (@Sendable (String) -> Void)? = nil
    ) {
        self.hub = hub
        self.deviceToken = deviceToken
        self.identity = identity
        self.directHeadStartMs = directHeadStartMs
        self.directFactory = directFactory
        self.relayFactory = relayFactory
        self.onStatusChanged = onStatusChanged
        self.onTransportChanged = onTransportChanged
        self.onRevoked = onRevoked

        if enablePathMonitor {
            Task { [weak self] in
                await self?.startPathMonitor()
            }
        }
    }

    public func setOnTransportChanged(_ callback: (@Sendable (any HubTransport, ConnectionStatus) -> Void)?) {
        self.onTransportChanged = callback
    }

    public func setOnRevoked(_ callback: (@Sendable (String) -> Void)?) {
        self.onRevoked = callback
    }

    public var status: ConnectionStatus {
        currentStatus
    }

    public var isRelayPermitted: Bool {
        hub.networkBoundary != .intranetOnly && hub.relay != nil && identity != nil
    }

    public func currentTransport() -> (any HubTransport)? {
        activeTransport
    }

    private func updateStatus(_ next: ConnectionStatus) {
        currentStatus = next
        onStatusChanged?(next)
    }

    private func startPathMonitor() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else {
                Task { await self?.markOfflineIfNeeded() }
                return
            }
            let kind: NetworkInterfaceKind
            if path.usesInterfaceType(.wifi) {
                kind = .wifi
            } else if path.usesInterfaceType(.wiredEthernet) {
                kind = .wiredEthernet
            } else if path.usesInterfaceType(.cellular) {
                kind = .cellular
            } else {
                kind = .other
            }
            Task { await self?.handleNetworkTransition(interfaceKind: kind) }
        }
        monitor.start(queue: monitorQueue)
        self.pathMonitor = monitor
    }

    public func markOfflineIfNeeded() async {
        resolveEpoch &+= 1
        inFlightResolveTask?.cancel()
        inFlightResolveTask = nil
        if let stale = activeTransport {
            activeTransport = nil
            await stale.close()
        }
        updateStatus(ConnectionStatus(badge: .offline))
    }

    /// Resolves the best reachable transport using Happy Eyeballs (300ms Direct head-start).
    /// Coalesces concurrent calls behind a single in-flight probe so duplicate transports never race.
    public func resolveTransport(forceReconnect: Bool = false) async throws -> any HubTransport {
        hasStartedResolving = true
        if !forceReconnect, let existing = activeTransport {
            return existing
        }
        if !forceReconnect, let inFlight = inFlightResolveTask {
            return try await inFlight.value
        }
        if forceReconnect {
            inFlightResolveTask?.cancel()
            inFlightResolveTask = nil
        }

        resolveEpoch &+= 1
        let myEpoch = resolveEpoch
        let task = Task<any HubTransport, Error> {
            try await self.performResolveTransport()
        }
        inFlightResolveTask = task
        defer {
            if resolveEpoch == myEpoch {
                inFlightResolveTask = nil
            }
        }
        return try await task.value
    }

    private func performResolveTransport() async throws -> any HubTransport {
        updateStatus(ConnectionStatus(badge: .connecting))

        let directUrls = hub.directUrls.compactMap { URL(string: $0) }
        let revokedHandler: @Sendable (String) -> Void = { [weak self] reason in
            Task { await self?.handleRevocation(reason: reason) }
        }

        // Layer 5 Client Hard Guard: `intranet_only` NEVER opens or falls back to RelayTransport
        if hub.networkBoundary == .intranetOnly {
            guard !directUrls.isEmpty else {
                updateStatus(ConnectionStatus(badge: .offline))
                throw HubTransportError.relayForbiddenByBoundary
            }
            let (transport, rtt) = try await probeFirstDirect(urls: directUrls, revokedHandler: revokedHandler)
            await setActiveTransport(transport, rttMs: rtt)
            return transport
        }

        let relayInfo = hub.effectiveRelay
        guard let relayInfo, let identity else {
            // Direct-only profile (no relay configured)
            guard !directUrls.isEmpty else {
                updateStatus(ConnectionStatus(badge: .offline))
                throw HubTransportError.disconnected("No Hub endpoints configured")
            }
            let (transport, rtt) = try await probeFirstDirect(urls: directUrls, revokedHandler: revokedHandler)
            await setActiveTransport(transport, rttMs: rtt)
            return transport
        }

        if directUrls.isEmpty {
            let relay = try relayFactory(relayInfo, identity, hub.allowLocalInsecureRelayWs, revokedHandler)
            let rtt = try await relay.ping(timeoutSeconds: 8)
            await setActiveTransport(relay, rttMs: rtt)
            return relay
        }

        // Happy Eyeballs staggered race: give Direct a 300ms head-start before launching Relay
        let headStartNs = directHeadStartMs * 1_000_000
        let allowInsecure = hub.allowLocalInsecureRelayWs
        let rFactory = relayFactory

        let winner: (transport: any HubTransport, rttMs: Int) = try await withThrowingTaskGroup(
            of: (transport: any HubTransport, rttMs: Int)?.self
        ) { group in
            group.addTask { [self] in
                do {
                    let result = try await self.probeFirstDirect(urls: directUrls, revokedHandler: revokedHandler)
                    if Task.isCancelled {
                        await result.0.close()
                        return nil
                    }
                    return result
                } catch let err as HubTransportError where err.triggersSelfDestruct {
                    throw err
                } catch {
                    return nil
                }
            }

            group.addTask {
                try? await Task.sleep(nanoseconds: headStartNs)
                if Task.isCancelled { return nil }
                do {
                    let relay = try rFactory(relayInfo, identity, allowInsecure, revokedHandler)
                    if Task.isCancelled {
                        await relay.close()
                        return nil
                    }
                    let rtt = try await relay.ping(timeoutSeconds: 8)
                    if Task.isCancelled {
                        await relay.close()
                        return nil
                    }
                    return (relay, rtt)
                } catch let err as HubTransportError where err.triggersSelfDestruct {
                    throw err
                } catch {
                    return nil
                }
            }

            var selected: (transport: any HubTransport, rttMs: Int)?
            for try await candidate in group {
                if let candidate {
                    if selected == nil {
                        selected = candidate
                        group.cancelAll()
                    } else {
                        await candidate.transport.close()
                    }
                }
            }
            if let selected {
                return selected
            }
            throw HubTransportError.disconnected("Both Direct and E2EE Relay transports are unreachable")
        }

        await setActiveTransport(winner.transport, rttMs: winner.rttMs)
        return winner.transport
    }

    /// Handles network path transitions cleanly in BOTH directions:
    /// - When on Direct LAN/VPN and transitioning off Wi-Fi/Ethernet -> Cellular (or interface change),
    ///   immediately probes Direct and fails over to E2EE Relay instead of hanging 25–50s on a dead LAN socket.
    /// - When on Relay or Offline, silently probes Direct and hot-switches back to LAN/VPN without dropping UI state.
    public func handleNetworkTransition(interfaceKind: NetworkInterfaceKind? = nil) async {
        let previousInterface = lastInterfaceKind
        if let interfaceKind {
            lastInterfaceKind = interfaceKind
        }
        guard hasStartedResolving else { return }
        guard inFlightResolveTask == nil, !isTransitionProbing else { return }

        let revokedHandler: @Sendable (String) -> Void = { [weak self] reason in
            Task { await self?.handleRevocation(reason: reason) }
        }

        // Fast Wi-Fi/Ethernet -> Cellular failover off a dead Direct LAN socket
        let isCurrentlyDirect = (currentStatus.badge == .directLan || currentStatus.badge == .directVpn)
        let leftLanInterface = (previousInterface == .wifi || previousInterface == .wiredEthernet)
            && (interfaceKind == .cellular)
        let switchedToCellularWhileOnDirect = isCurrentlyDirect
            && (leftLanInterface || (previousInterface == nil && interfaceKind == .cellular))

        if switchedToCellularWhileOnDirect {
            isTransitionProbing = true
            defer { isTransitionProbing = false }

            // Fast probe of current Direct transport; if still reachable (e.g. Tailscale/VPN over cellular), keep it
            if let existing = activeTransport, (try? await existing.ping(timeoutSeconds: 1.5)) != nil {
                return
            }
            // Direct is dead on Cellular — immediately fail over to E2EE Relay when permitted
            guard isRelayPermitted, let relayInfo = hub.effectiveRelay, let identity else {
                await markOfflineIfNeeded()
                return
            }
            if let relay = try? relayFactory(relayInfo, identity, hub.allowLocalInsecureRelayWs, revokedHandler),
               let rtt = try? await relay.ping(timeoutSeconds: 8) {
                guard hasStartedResolving, inFlightResolveTask == nil else {
                    await relay.close()
                    return
                }
                await setActiveTransport(relay, rttMs: rtt, notifyHotSwitch: true)
            } else {
                await markOfflineIfNeeded()
            }
            return
        }

        guard currentStatus.badge == .e2eeRelay || currentStatus.badge == .offline else { return }
        let directUrls = hub.directUrls.compactMap { URL(string: $0) }
        let canProbeRelay = (currentStatus.badge == .offline) && isRelayPermitted && hub.effectiveRelay != nil && identity != nil
        guard !directUrls.isEmpty || canProbeRelay else { return }

        isTransitionProbing = true
        defer { isTransitionProbing = false }

        if !directUrls.isEmpty,
           let (direct, rtt) = try? await probeFirstDirect(urls: directUrls, revokedHandler: revokedHandler) {
            guard hasStartedResolving,
                  inFlightResolveTask == nil,
                  (currentStatus.badge == .e2eeRelay || currentStatus.badge == .offline) else {
                await direct.close()
                return
            }
            await setActiveTransport(direct, rttMs: rtt, notifyHotSwitch: true)
            return
        }

        // When currently offline and Direct is unreachable (or directUrls is empty, e.g. cellular recovery away from LAN),
        // also probe E2EE Relay when permitted by network boundary & paired identity.
        if currentStatus.badge == .offline,
           isRelayPermitted,
           let relayInfo = hub.effectiveRelay,
           let identity {
            do {
                let relay = try relayFactory(relayInfo, identity, hub.allowLocalInsecureRelayWs, revokedHandler)
                do {
                    let rtt = try await relay.ping(timeoutSeconds: 8)
                    guard hasStartedResolving,
                          inFlightResolveTask == nil,
                          currentStatus.badge == .offline else {
                        await relay.close()
                        return
                    }
                    await setActiveTransport(relay, rttMs: rtt, notifyHotSwitch: true)
                } catch let err as HubTransportError where err.triggersSelfDestruct {
                    await relay.close()
                    await handleRevocation(reason: err.localizedDescription)
                } catch {
                    await relay.close()
                }
            } catch {
                // Relay unavailable; stay offline until next retry or network change
            }
        }
    }

    /// Explicit assertion helper enforcing Layer 5 `intranet_only` guard before any direct relay dial.
    public func openRelayTransportExplicitly() throws -> any HubTransport {
        guard hub.networkBoundary != .intranetOnly else {
            throw HubTransportError.relayForbiddenByBoundary
        }
        guard let relayInfo = hub.effectiveRelay, let identity else {
            throw HubTransportError.disconnected("Relay is not configured for this Hub")
        }
        let revokedHandler: @Sendable (String) -> Void = { [weak self] reason in
            Task { await self?.handleRevocation(reason: reason) }
        }
        return try relayFactory(relayInfo, identity, hub.allowLocalInsecureRelayWs, revokedHandler)
    }

    private func probeFirstDirect(
        urls: [URL],
        revokedHandler: @escaping @Sendable (String) -> Void
    ) async throws -> (any HubTransport, Int) {
        var lastError: Error = HubTransportError.disconnected("No direct URL reachable")
        for url in urls {
            let candidate = directFactory(url, deviceToken, revokedHandler)
            do {
                let rtt = try await candidate.ping(timeoutSeconds: 2.5)
                return (candidate, rtt)
            } catch let err as HubTransportError where err.triggersSelfDestruct {
                await candidate.close()
                throw err
            } catch {
                await candidate.close()
                lastError = error
            }
        }
        throw lastError
    }

    private func setActiveTransport(
        _ transport: any HubTransport,
        rttMs: Int,
        notifyHotSwitch: Bool = false
    ) async {
        let old = activeTransport
        activeTransport = transport
        let nextStatus = ConnectionStatus(
            badge: transport.transportKind,
            rttMs: rttMs,
            endpointDescription: transport.endpointDescription
        )
        updateStatus(nextStatus)
        if notifyHotSwitch {
            onTransportChanged?(transport, nextStatus)
        }
        if let old {
            await old.close()
        }
    }

    private func handleRevocation(reason: String) async {
        await stop()
        onRevoked?(reason)
    }

    public func stop() async {
        hasStartedResolving = false
        resolveEpoch &+= 1
        inFlightResolveTask?.cancel()
        inFlightResolveTask = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        if let existing = activeTransport {
            activeTransport = nil
            await existing.close()
        }
        updateStatus(ConnectionStatus(badge: .offline))
    }
}
