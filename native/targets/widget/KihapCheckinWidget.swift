import WidgetKit
import SwiftUI

struct KihapWidgetData: Codable {
    let isLoggedIn: Bool
    let studentName: String
    let unitName: String
    let currentStreak: Int
    let isCheckedInToday: Bool
    let checkedInDate: String?
    let snapshotDate: String?
    let hasClassToday: Bool
    let todayClassName: String?
    let todayClassTime: String?
    let eligibleTodayCount: Int
    let nextClassDayLabel: String?
    let nextClassDateLabel: String?
    let nextClassName: String?
    let nextClassTime: String?
    let updatedAt: String?

    static let placeholder = KihapWidgetData(
        isLoggedIn: true,
        studentName: "Aluno",
        unitName: "Kihap",
        currentStreak: 5,
        isCheckedInToday: false,
        checkedInDate: nil,
        snapshotDate: nil,
        hasClassToday: true,
        todayClassName: "Treino Kihap",
        todayClassTime: "18:30",
        eligibleTodayCount: 1,
        nextClassDayLabel: nil,
        nextClassDateLabel: nil,
        nextClassName: nil,
        nextClassTime: nil,
        updatedAt: nil
    )
}

struct KihapWidgetEntry: TimelineEntry {
    let date: Date
    let data: KihapWidgetData?
}

struct KihapProvider: TimelineProvider {
    private static let appGroupId = "group.com.kihap.app"
    private static let storageKey = "kihap_widget_data"

    func placeholder(in context: Context) -> KihapWidgetEntry {
        KihapWidgetEntry(date: Date(), data: .placeholder)
    }

    func getSnapshot(in context: Context, completion: @escaping (KihapWidgetEntry) -> Void) {
        let data = Self.loadData() ?? .placeholder
        completion(KihapWidgetEntry(date: Date(), data: data))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<KihapWidgetEntry>) -> Void) {
        let now = Date()
        let entry = KihapWidgetEntry(date: now, data: Self.loadData())

        let calendar = Calendar.current
        let nextMidnight = calendar.startOfDay(for: calendar.date(byAdding: .day, value: 1, to: now) ?? now)
        let timeline = Timeline(entries: [entry], policy: .after(nextMidnight))
        completion(timeline)
    }

    private static func loadData() -> KihapWidgetData? {
        guard let defaults = UserDefaults(suiteName: appGroupId),
              let rawJson = defaults.string(forKey: storageKey),
              let rawData = rawJson.data(using: .utf8) else {
            return nil
        }
        return try? JSONDecoder().decode(KihapWidgetData.self, from: rawData)
    }
}

private extension Color {
    static let kihapCanvas = Color(red: 17 / 255, green: 17 / 255, blue: 17 / 255)
    static let kihapSurface = Color(red: 28 / 255, green: 25 / 255, blue: 21 / 255)
    static let kihapBorder = Color(red: 56 / 255, green: 51 / 255, blue: 44 / 255)
    static let kihapGold = Color(red: 250 / 255, green: 204 / 255, blue: 21 / 255)
    static let kihapAmber = Color(red: 255 / 255, green: 152 / 255, blue: 0 / 255)
    static let kihapAmberBright = Color(red: 255 / 255, green: 179 / 255, blue: 0 / 255)
    static let kihapInk = Color(red: 248 / 255, green: 247 / 255, blue: 244 / 255)
    static let kihapMuted = Color(red: 196 / 255, green: 191 / 255, blue: 182 / 255)
}

private struct KihapWidgetBackgroundModifier: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 17.0, *) {
            content.containerBackground(Color.kihapCanvas, for: .widget)
        } else {
            content.background(Color.kihapCanvas)
        }
    }
}

private extension View {
    func kihapWidgetBackground() -> some View {
        modifier(KihapWidgetBackgroundModifier())
    }
}

struct KihapEmblemBadge: View {
    let isCheckedInToday: Bool
    let size: CGFloat

    var body: some View {
        ZStack {
            Circle()
                .fill(isCheckedInToday ? Color.kihapGold.opacity(0.16) : Color.kihapSurface)
                .overlay(
                    Circle().stroke(isCheckedInToday ? Color.kihapGold : Color.kihapBorder, lineWidth: 1.5)
                )

            Image("KihapEmblem")
                .resizable()
                .renderingMode(.template)
                .scaledToFit()
                .padding(size * 0.16)
                .foregroundColor(isCheckedInToday ? .kihapGold : .kihapInk)
        }
        .frame(width: size, height: size)
    }
}

private let studentHonorificPrefixes: Set<String> = [
    "mr", "mrs", "ms", "miss", "sr", "sra", "dr", "dra",
    "prof", "profa", "mestre", "mestra", "master", "grão-mestre", "grao-mestre", "gm"
]

private func formatDisplayName(_ rawName: String) -> String {
    let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
    let words = trimmed.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    guard let first = words.first, !first.isEmpty else {
        return "Aluno"
    }
    let normalizedFirst = first
        .trimmingCharacters(in: CharacterSet(charactersIn: ".:"))
        .lowercased()
    if words.count >= 2 && studentHonorificPrefixes.contains(normalizedFirst) {
        return "\(first) \(words[1])"
    }
    return first
}

private struct ResolvedWidgetState {
    let isLoggedIn: Bool
    let displayName: String
    let streak: Int
    let checkedInToday: Bool
    let hasTodayClass: Bool
    let headline: String
    let subline: String
    let ctaLabel: String

    init(entry: KihapWidgetEntry) {
        guard let data = entry.data, data.isLoggedIn else {
            self.isLoggedIn = false
            self.displayName = "Kihap"
            self.streak = 0
            self.checkedInToday = false
            self.hasTodayClass = false
            self.headline = "Check-in na aula"
            self.subline = "Toque para entrar no app"
            self.ctaLabel = "ABRIR APP"
            return
        }

        self.isLoggedIn = true
        self.displayName = formatDisplayName(data.studentName)
        self.streak = max(0, data.currentStreak)

        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        let todayStr = formatter.string(from: entry.date)

        let isSameSnapshotDay = (data.snapshotDate == nil || data.snapshotDate == todayStr)
        let checkedToday = data.isCheckedInToday && data.checkedInDate == todayStr
        self.checkedInToday = checkedToday

        if checkedToday {
            self.hasTodayClass = false
            self.headline = data.todayClassName ?? "Presença hoje"
            if let time = data.todayClassTime, !time.isEmpty {
                self.subline = "Check-in confirmado • \(time)"
            } else {
                self.subline = "Check-in confirmado"
            }
            self.ctaLabel = "CHECK-IN FEITO"
            return
        }

        if isSameSnapshotDay && data.hasClassToday {
            self.hasTodayClass = true
            self.headline = data.todayClassName ?? "Aula de hoje"
            if let time = data.todayClassTime, !time.isEmpty {
                self.subline = "Hoje às \(time)"
            } else {
                self.subline = "Disponível hoje"
            }
            self.ctaLabel = "FAZER CHECK-IN"
            return
        }

        if !isSameSnapshotDay,
           let nextDate = data.nextClassDateLabel,
           !nextDate.isEmpty {
            let shortFmt = DateFormatter()
            shortFmt.locale = Locale(identifier: "en_US_POSIX")
            shortFmt.dateFormat = "dd/MM"
            if nextDate == shortFmt.string(from: entry.date) {
                self.hasTodayClass = true
                self.headline = data.nextClassName ?? "Aula de hoje"
                self.subline = data.nextClassTime.map { "Hoje às \($0)" } ?? "Disponível hoje"
                self.ctaLabel = "FAZER CHECK-IN"
                return
            }
        }

        self.hasTodayClass = false
        if let nextName = data.nextClassName, !nextName.isEmpty {
            self.headline = nextName
            let dayPart = data.nextClassDayLabel ?? "Próxima aula"
            if let time = data.nextClassTime, !time.isEmpty {
                self.subline = "\(dayPart) • \(time)"
            } else {
                self.subline = dayPart
            }
        } else {
            self.headline = "Sem aula hoje"
            self.subline = "Toque para ver horários"
        }
        self.ctaLabel = "VER HORÁRIOS"
    }
}

struct KihapCheckinWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: KihapWidgetEntry

    private var deepLinkUrl: URL? {
        URL(string: "native://checkin")
    }

    var body: some View {
        let state = ResolvedWidgetState(entry: entry)
        Group {
            switch family {
            case .systemMedium:
                mediumView(state: state)
            default:
                smallView(state: state)
            }
        }
        .kihapWidgetBackground()
        .widgetURL(deepLinkUrl)
    }

    @ViewBuilder
    private func smallView(state: ResolvedWidgetState) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                KihapEmblemBadge(isCheckedInToday: state.checkedInToday, size: 36)
                Spacer(minLength: 4)
                VStack(alignment: .trailing, spacing: 1) {
                    Text("\(state.streak)")
                        .font(.system(size: 18, weight: .black, design: .rounded))
                        .foregroundColor(state.streak > 0 || state.checkedInToday ? .kihapGold : .kihapInk)
                    Text(state.streak == 1 ? "AULA" : "AULAS")
                        .font(.system(size: 8, weight: .bold))
                        .tracking(0.8)
                        .foregroundColor(.kihapMuted)
                }
            }

            Spacer(minLength: 2)

            Text(state.headline)
                .font(.system(size: 13, weight: .bold))
                .foregroundColor(.kihapInk)
                .lineLimit(2)
                .minimumScaleFactor(0.85)

            Text(state.subline)
                .font(.system(size: 11, weight: .medium))
                .foregroundColor(state.checkedInToday ? .kihapGold : .kihapMuted)
                .lineLimit(1)

            statusBadgeSmall(state: state)
        }
        .padding(14)
    }

    @ViewBuilder
    private func statusBadgeSmall(state: ResolvedWidgetState) -> some View {
        if state.checkedInToday {
            HStack(spacing: 4) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 10, weight: .bold))
                Text("FEITO HOJE")
                    .font(.system(size: 10, weight: .black))
                    .tracking(0.5)
            }
            .foregroundColor(.kihapGold)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .background(Color.kihapSurface)
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.kihapGold, lineWidth: 1))
            .cornerRadius(8)
        } else if state.hasTodayClass {
            HStack(spacing: 4) {
                Text("CHECK-IN")
                    .font(.system(size: 10, weight: .black))
                    .tracking(0.5)
                    .lineLimit(1)
                Image(systemName: "arrow.right")
                    .font(.system(size: 9, weight: .black))
            }
            .foregroundColor(.kihapCanvas)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .padding(.horizontal, 8)
            .background(
                LinearGradient(
                    colors: [.kihapAmber, .kihapAmberBright],
                    startPoint: .leading,
                    endPoint: .trailing
                )
            )
            .cornerRadius(8)
        } else {
            Text(state.isLoggedIn ? "VER AULAS" : "ENTRAR")
                .font(.system(size: 10, weight: .bold))
                .tracking(0.6)
                .lineLimit(1)
                .foregroundColor(.kihapInk)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .padding(.horizontal, 8)
                .background(Color.kihapSurface)
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.kihapBorder, lineWidth: 1))
                .cornerRadius(8)
        }
    }

    @ViewBuilder
    private func mediumView(state: ResolvedWidgetState) -> some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    KihapEmblemBadge(isCheckedInToday: state.checkedInToday, size: 34)
                    Text("KIHAP")
                        .font(.system(size: 11, weight: .black))
                        .tracking(0.9)
                        .foregroundColor(.kihapGold)
                }

                Text(state.displayName.uppercased())
                    .font(.system(size: 11, weight: .bold))
                    .tracking(0.5)
                    .foregroundColor(.kihapInk)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)

                Spacer(minLength: 2)

                VStack(alignment: .leading, spacing: 2) {
                    Text("\(state.streak)")
                        .font(.system(size: 24, weight: .black, design: .rounded))
                        .foregroundColor(state.streak > 0 || state.checkedInToday ? .kihapGold : .kihapInk)
                    Text(state.streak == 1 ? "OFENSIVA ATIVA" : "AULAS SEGUIDAS")
                        .font(.system(size: 9, weight: .bold))
                        .tracking(0.6)
                        .foregroundColor(.kihapMuted)
                        .lineLimit(1)
                }
            }
            .frame(width: 118, alignment: .leading)
            .padding(10)
            .background(Color.kihapSurface)
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.kihapBorder, lineWidth: 1))
            .cornerRadius(12)

            VStack(alignment: .leading, spacing: 6) {
                Text(state.checkedInToday ? "PRESENÇA HOJE" : (state.hasTodayClass ? "AULA DE HOJE" : "PRÓXIMA AULA"))
                    .font(.system(size: 9, weight: .black))
                    .tracking(0.9)
                    .foregroundColor(.kihapGold)

                Text(state.headline)
                    .font(.system(size: 15, weight: .bold))
                    .foregroundColor(.kihapInk)
                    .lineLimit(2)
                    .minimumScaleFactor(0.85)

                Text(state.subline)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundColor(.kihapMuted)
                    .lineLimit(1)

                Spacer(minLength: 4)

                mediumActionButton(state: state)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(14)
    }

    @ViewBuilder
    private func mediumActionButton(state: ResolvedWidgetState) -> some View {
        if state.checkedInToday {
            HStack(spacing: 5) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 11, weight: .bold))
                Text(state.ctaLabel)
                    .font(.system(size: 11, weight: .black))
                    .tracking(0.5)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .foregroundColor(.kihapGold)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
            .padding(.horizontal, 10)
            .background(Color.kihapSurface)
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.kihapGold, lineWidth: 1.2))
            .cornerRadius(10)
        } else if state.hasTodayClass {
            HStack(spacing: 5) {
                Text(state.ctaLabel)
                    .font(.system(size: 11, weight: .black))
                    .tracking(0.5)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Image(systemName: "arrow.right")
                    .font(.system(size: 10, weight: .black))
            }
            .foregroundColor(.kihapCanvas)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
            .padding(.horizontal, 10)
            .background(
                LinearGradient(
                    colors: [.kihapAmber, .kihapAmberBright],
                    startPoint: .leading,
                    endPoint: .trailing
                )
            )
            .cornerRadius(10)
        } else {
            HStack(spacing: 5) {
                Text(state.ctaLabel)
                    .font(.system(size: 11, weight: .bold))
                    .tracking(0.5)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Image(systemName: "arrow.right")
                    .font(.system(size: 10, weight: .bold))
            }
            .foregroundColor(.kihapInk)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
            .padding(.horizontal, 10)
            .background(Color.kihapSurface)
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.kihapBorder, lineWidth: 1))
            .cornerRadius(10)
        }
    }
}

@main
struct KihapCheckinWidgetBundle: WidgetBundle {
    var body: some Widget {
        KihapCheckinWidget()
    }
}

struct KihapCheckinWidget: Widget {
    let kind: String = "KihapCheckinWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: KihapProvider()) { entry in
            KihapCheckinWidgetView(entry: entry)
        }
        .configurationDisplayName("Check-in Kihap")
        .description("Veja sua ofensiva, próxima aula e faça check-in em 1 toque.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
