import Foundation
import Security

protocol OfflineTransferGrants {
    func put(_ grant: String, for job: OfflineTransferStore.Job) throws
    func grant(for job: OfflineTransferStore.Job) -> String?
    func remove(_ job: OfflineTransferStore.Job) throws
    func removeProfile(_ id: UUID) throws
}

/// A relaunch may receive an HTTP challenge before the web reader opens. Keep just the short-lived
/// chapter capability in the device-only keychain until the transfer is terminal or cancelled.
struct KeychainTransferGrants: OfflineTransferGrants {
    private func query(_ profile: UUID, _ attempt: UUID? = nil) -> [String: Any] {
        var result: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "uchiyomi.offline-transfer." + profile.uuidString]
        if let attempt { result[kSecAttrAccount as String] = attempt.uuidString }
        return result
    }
    func put(_ grant: String, for job: OfflineTransferStore.Job) throws {
        var item = query(job.profile, job.attempt)
        item[kSecValueData as String] = Data(grant.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw CocoaError(.fileWriteNoPermission) }
    }
    func grant(for job: OfflineTransferStore.Job) -> String? {
        var item = query(job.profile, job.attempt)
        item[kSecReturnData as String] = true
        item[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(item as CFDictionary, &result) == errSecSuccess, let bytes = result as? Data else { return nil }
        return String(data: bytes, encoding: .utf8)
    }
    func remove(_ job: OfflineTransferStore.Job) throws { try delete(query(job.profile, job.attempt)) }
    func removeProfile(_ id: UUID) throws { try delete(query(id)) }
    private func delete(_ item: [String: Any]) throws {
        let status = SecItemDelete(item as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CocoaError(.fileWriteNoPermission) }
    }
}
