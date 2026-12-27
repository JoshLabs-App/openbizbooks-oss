// 用途：iOS 薄原生宿主 App 入口与锁屏遮罩。
import SwiftUI

@main
struct OpenBizBooksApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var lock = AppLock()

    var body: some Scene {
        WindowGroup {
            ZStack {
                WebShell()
                    .ignoresSafeArea(.container, edges: .bottom)
                if lock.isLocked {
                    LockOverlay(lock: lock)
                }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .background { lock.lockIfEnabled() }
                if phase == .active { lock.unlockIfNeeded() }
            }
        }
    }
}
