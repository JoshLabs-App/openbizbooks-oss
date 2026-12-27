// 用途：iOS 宿主 Google Drive（drive.file）系统浏览器 PKCE 授权与 Keychain 刷新令牌托管。
import AuthenticationServices
import CryptoKit
import Foundation
import Security
import UIKit

/// Google Drive (drive.file) authorization for the iOS shell. Google blocks OAuth inside
/// WKWebView, so this uses ASWebAuthenticationSession + PKCE with the iOS client of project
/// `openbizbooks` (D-21; no client secret on iOS). The refresh token lives in the Keychain; the
/// short-lived access token is handed to the web page's `google-drive.mjs` via the bridge.
final class GoogleAuth: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let clientId = "765649870515-43o28skjr1rhknll1ld9cvi1u75186ae.apps.googleusercontent.com"
    static let scope = "https://www.googleapis.com/auth/drive.file"
    static var redirectScheme: String { "com.googleusercontent.apps." + clientId.replacingOccurrences(of: ".apps.googleusercontent.com", with: "") }
    static var redirectURI: String { "\(redirectScheme):/oauth2redirect" }
    private static let keychainAccount = "google-drive-refresh-token"

    private var session: ASWebAuthenticationSession?
    weak var anchor: UIWindow?

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        anchor ?? ASPresentationAnchor()
    }

    /// Returns (accessToken, expiresIn). Silent refresh when a refresh token exists; otherwise
    /// shows Google's consent page in the system browser sheet.
    func accessToken(interactive: Bool, completion: @escaping (Result<(String, Int), Error>) -> Void) {
        if let refresh = Self.loadRefreshToken() {
            exchange(["grant_type": "refresh_token", "refresh_token": refresh, "client_id": Self.clientId]) { result in
                switch result {
                case .success: completion(result)
                case .failure where interactive:
                    Self.deleteRefreshToken()
                    self.authorize(completion: completion)
                case .failure: completion(result)
                }
            }
            return
        }
        guard interactive else { completion(.failure(Self.err("DRIVE_NOT_CONNECTED", "还没连接 Google Drive"))); return }
        authorize(completion: completion)
    }

    func disconnect() {
        Self.deleteRefreshToken()
    }

    private func authorize(completion: @escaping (Result<(String, Int), Error>) -> Void) {
        let verifier = Self.randomURLSafe(64)
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
        let state = Self.randomURLSafe(24)
        var comps = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")!
        comps.queryItems = [
            URLQueryItem(name: "client_id", value: Self.clientId),
            URLQueryItem(name: "redirect_uri", value: Self.redirectURI),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: Self.scope),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "access_type", value: "offline"),
            URLQueryItem(name: "prompt", value: "consent"),
        ]
        let s = ASWebAuthenticationSession(url: comps.url!, callbackURLScheme: Self.redirectScheme) { url, error in
            if let error { completion(.failure(error)); return }
            let items = URLComponents(url: url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard items.first(where: { $0.name == "state" })?.value == state,
                  let code = items.first(where: { $0.name == "code" })?.value else {
                let reason = items.first(where: { $0.name == "error" })?.value ?? "no authorization code"
                completion(.failure(Self.err("AUTH_FAILED", reason)))
                return
            }
            self.exchange([
                "grant_type": "authorization_code", "code": code, "client_id": Self.clientId,
                "redirect_uri": Self.redirectURI, "code_verifier": verifier,
            ], completion: completion)
        }
        s.presentationContextProvider = self
        s.prefersEphemeralWebBrowserSession = false
        session = s
        DispatchQueue.main.async { s.start() }
    }

    private func exchange(_ form: [String: String], completion: @escaping (Result<(String, Int), Error>) -> Void) {
        var req = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.httpBody = form.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")" }
            .joined(separator: "&").data(using: .utf8)
        URLSession.shared.dataTask(with: req) { data, _, error in
            if let error { completion(.failure(error)); return }
            guard let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let token = obj["access_token"] as? String else {
                let reason = (try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any])?["error"] as? String
                completion(.failure(Self.err("TOKEN_FAILED", reason ?? "token exchange failed")))
                return
            }
            if let refresh = obj["refresh_token"] as? String { Self.saveRefreshToken(refresh) }
            let granted = (obj["scope"] as? String ?? Self.scope).split(separator: " ").map(String.init)
            guard granted.contains(Self.scope) else {
                completion(.failure(Self.err("SCOPE_DENIED", "没有勾选 Drive 文件权限")))
                return
            }
            completion(.success((token, obj["expires_in"] as? Int ?? 3600)))
        }.resume()
    }

    // MARK: helpers

    private static func err(_ code: String, _ message: String) -> NSError {
        NSError(domain: "GoogleAuth", code: 1, userInfo: [NSLocalizedDescriptionKey: message, "code": code])
    }

    private static func randomURLSafe(_ n: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: n)
        _ = SecRandomCopyBytes(kSecRandomDefault, n, &bytes)
        return Data(bytes).base64URL
    }

    private static func keychainQuery() -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.openbizbooks.app", kSecAttrAccount as String: keychainAccount]
    }

    static func saveRefreshToken(_ token: String) {
        SecItemDelete(keychainQuery() as CFDictionary)
        var q = keychainQuery()
        q[kSecValueData as String] = Data(token.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }

    static func loadRefreshToken() -> String? {
        var q = keychainQuery()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func deleteRefreshToken() {
        SecItemDelete(keychainQuery() as CFDictionary)
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
