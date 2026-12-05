import ExpoModulesCore
import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

public class KihapWidgetModule: Module {
  private static let appGroupId = "group.com.kihap.app"
  private static let storageKey = "kihap_widget_data"

  public func definition() -> ModuleDefinition {
    Name("KihapWidget")

    AsyncFunction("setWidgetData") { (jsonPayload: String) -> Bool in
      guard let defaults = UserDefaults(suiteName: Self.appGroupId) else {
        return false
      }
      defaults.set(jsonPayload, forKey: Self.storageKey)
      defaults.synchronize()
      Self.reloadTimelines()
      return true
    }

    AsyncFunction("clearWidgetData") { () -> Bool in
      guard let defaults = UserDefaults(suiteName: Self.appGroupId) else {
        return false
      }
      defaults.removeObject(forKey: Self.storageKey)
      defaults.synchronize()
      Self.reloadTimelines()
      return true
    }
  }

  private static func reloadTimelines() {
    #if canImport(WidgetKit)
    if #available(iOS 14.0, *) {
      WidgetCenter.shared.reloadAllTimelines()
    }
    #endif
  }
}
