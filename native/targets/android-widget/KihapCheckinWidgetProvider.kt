package com.kihap.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.widget.RemoteViews
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class KihapCheckinWidgetProvider : AppWidgetProvider() {
  companion object {
    private const val PREFS_NAME = "kihap_widget_prefs"
    private const val STORAGE_KEY = "kihap_widget_data"
    private const val ACTION_UPDATE_WIDGET = "com.kihap.app.ACTION_UPDATE_WIDGET"
    private const val MEDIUM_MIN_WIDTH_DP = 210

    private val COLOR_CANVAS = Color.parseColor("#111111")
    private val COLOR_GOLD = Color.parseColor("#FACC15")
    private val COLOR_INK = Color.parseColor("#F8F7F4")
    private val COLOR_MUTED = Color.parseColor("#9CA3AF")
    private val honorificPrefixes = setOf(
      "mr", "mrs", "ms", "miss", "sr", "sra", "dr", "dra",
      "prof", "profa", "mestre", "mestra", "master", "grão-mestre", "grao-mestre", "gm"
    )

    private fun formatDisplayName(rawName: String): String {
      val trimmed = rawName.trim()
      val words = trimmed.split(Regex("\\s+")).filter { it.isNotEmpty() }
      val first = words.firstOrNull() ?: return "Aluno"
      val normalizedFirst = first.trim('.', ':').lowercase(Locale.ROOT)
      return if (words.size >= 2 && honorificPrefixes.contains(normalizedFirst)) {
        "$first ${words[1]}"
      } else {
        first
      }
    }
  }

  override fun onReceive(context: Context, intent: Intent) {
    super.onReceive(context, intent)
    if (intent.action == ACTION_UPDATE_WIDGET || intent.action == AppWidgetManager.ACTION_APPWIDGET_UPDATE) {
      val manager = AppWidgetManager.getInstance(context)
      val ids = manager.getAppWidgetIds(ComponentName(context, KihapCheckinWidgetProvider::class.java))
      if (ids.isNotEmpty()) {
        onUpdate(context, manager, ids)
      }
    }
  }

  override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    for (widgetId in appWidgetIds) {
      val options = appWidgetManager.getAppWidgetOptions(widgetId)
      updateSingleWidget(context, appWidgetManager, widgetId, options)
    }
  }

  override fun onAppWidgetOptionsChanged(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetId: Int,
    newOptions: Bundle
  ) {
    super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions)
    updateSingleWidget(context, appWidgetManager, appWidgetId, newOptions)
  }

  private fun updateSingleWidget(
    context: Context,
    appWidgetManager: AppWidgetManager,
    widgetId: Int,
    options: Bundle
  ) {
    val minWidth = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 110)
    val isMedium = minWidth >= MEDIUM_MIN_WIDTH_DP
    val layoutId = if (isMedium) R.layout.widget_kihap_checkin_medium else R.layout.widget_kihap_checkin_small

    val views = RemoteViews(context.packageName, layoutId)
    val state = resolveState(context)

    views.setInt(R.id.widget_emblem, "setColorFilter", if (state.checkedInToday) COLOR_GOLD else COLOR_INK)
    views.setInt(
      R.id.widget_emblem_container,
      "setBackgroundResource",
      if (state.checkedInToday) R.drawable.widget_kihap_emblem_bg_done else R.drawable.widget_kihap_emblem_bg
    )

    views.setTextViewText(R.id.widget_streak_value, state.streak.toString())
    views.setTextColor(
      R.id.widget_streak_value,
      if (state.streak > 0 || state.checkedInToday) COLOR_GOLD else COLOR_INK
    )

    if (isMedium) {
      views.setTextViewText(R.id.widget_student_name, state.firstName.uppercase(Locale.getDefault()))
      views.setTextViewText(
        R.id.widget_streak_label,
        if (state.streak == 1) "OFENSIVA ATIVA" else "AULAS SEGUIDAS"
      )
      views.setTextViewText(
        R.id.widget_section_tag,
        when {
          state.checkedInToday -> "PRESENÇA HOJE"
          state.hasTodayClass -> "AULA DE HOJE"
          else -> "PRÓXIMA AULA"
        }
      )
      views.setTextViewText(R.id.widget_headline, state.headline)
      views.setTextViewText(R.id.widget_subline, state.subline)
      views.setTextViewText(R.id.widget_cta, state.ctaMedium)
    } else {
      views.setTextViewText(
        R.id.widget_streak_label,
        if (state.streak == 1) "AULA" else "AULAS"
      )
      views.setTextViewText(R.id.widget_headline, state.headline)
      views.setTextViewText(R.id.widget_subline, state.subline)
      views.setTextColor(R.id.widget_subline, if (state.checkedInToday) COLOR_GOLD else COLOR_MUTED)
      views.setTextViewText(R.id.widget_cta, state.ctaSmall)
    }

    when {
      state.checkedInToday -> {
        views.setInt(R.id.widget_cta, "setBackgroundResource", R.drawable.widget_kihap_btn_done)
        views.setTextColor(R.id.widget_cta, COLOR_GOLD)
      }
      state.hasTodayClass -> {
        views.setInt(R.id.widget_cta, "setBackgroundResource", R.drawable.widget_kihap_btn_amber)
        views.setTextColor(R.id.widget_cta, COLOR_CANVAS)
      }
      else -> {
        views.setInt(R.id.widget_cta, "setBackgroundResource", R.drawable.widget_kihap_btn_neutral)
        views.setTextColor(R.id.widget_cta, COLOR_INK)
      }
    }

    val deepLinkIntent = Intent(Intent.ACTION_VIEW, Uri.parse("native://checkin")).apply {
      setPackage(context.packageName)
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val pendingIntent = PendingIntent.getActivity(
      context,
      0,
      deepLinkIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    views.setOnClickPendingIntent(R.id.widget_root, pendingIntent)
    views.setOnClickPendingIntent(R.id.widget_cta, pendingIntent)

    appWidgetManager.updateAppWidget(widgetId, views)
  }

  private data class WidgetUiState(
    val isLoggedIn: Boolean,
    val firstName: String,
    val streak: Int,
    val checkedInToday: Boolean,
    val hasTodayClass: Boolean,
    val headline: String,
    val subline: String,
    val ctaSmall: String,
    val ctaMedium: String
  )

  private fun resolveState(context: Context): WidgetUiState {
    val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val raw = prefs.getString(STORAGE_KEY, null) ?: return unloggedState()

    val json = try {
      JSONObject(raw)
    } catch (_: Throwable) {
      return unloggedState()
    }

    if (!json.optBoolean("isLoggedIn", false)) {
      return unloggedState()
    }

    val fullName = json.optString("studentName", "Aluno").trim()
    val firstName = formatDisplayName(fullName)
    val streak = maxOf(0, json.optInt("currentStreak", 0))

    val now = Date()
    val todayStr = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(now)
    val todayShort = SimpleDateFormat("dd/MM", Locale.US).format(now)

    val snapshotDate = json.optString("snapshotDate", "")
    val checkedInDate = json.optString("checkedInDate", "")
    val isSameSnapshotDay = snapshotDate.isEmpty() || snapshotDate == todayStr
    val checkedToday = json.optBoolean("isCheckedInToday", false) && checkedInDate == todayStr

    val todayClassName = json.optString("todayClassName", "").takeIf { it.isNotEmpty() && it != "null" }
    val todayClassTime = json.optString("todayClassTime", "").takeIf { it.isNotEmpty() && it != "null" }
    val eligibleTodayCount = json.optInt("eligibleTodayCount", 0)

    val nextClassName = json.optString("nextClassName", "").takeIf { it.isNotEmpty() && it != "null" }
    val nextClassTime = json.optString("nextClassTime", "").takeIf { it.isNotEmpty() && it != "null" }
    val nextClassDayLabel = json.optString("nextClassDayLabel", "").takeIf { it.isNotEmpty() && it != "null" }
    val nextClassDateLabel = json.optString("nextClassDateLabel", "").takeIf { it.isNotEmpty() && it != "null" }

    if (checkedToday) {
      val subline = if (todayClassTime != null) "Check-in confirmado • $todayClassTime" else "Check-in confirmado"
      return WidgetUiState(
        isLoggedIn = true,
        firstName = firstName,
        streak = streak,
        checkedInToday = true,
        hasTodayClass = false,
        headline = todayClassName ?: "Presença hoje",
        subline = subline,
        ctaSmall = "FEITO HOJE ✓",
        ctaMedium = "CHECK-IN FEITO ✓"
      )
    }

    if (isSameSnapshotDay && json.optBoolean("hasClassToday", false)) {
      val subline = if (todayClassTime != null) "Hoje às $todayClassTime" else "Disponível hoje"
      return WidgetUiState(
        isLoggedIn = true,
        firstName = firstName,
        streak = streak,
        checkedInToday = false,
        hasTodayClass = true,
        headline = todayClassName ?: "Aula de hoje",
        subline = subline,
        ctaSmall = "CHECK-IN →",
        ctaMedium = "FAZER CHECK-IN →"
      )
    }

    if (!isSameSnapshotDay && nextClassDateLabel != null && nextClassDateLabel == todayShort) {
      val subline = if (nextClassTime != null) "Hoje às $nextClassTime" else "Disponível hoje"
      return WidgetUiState(
        isLoggedIn = true,
        firstName = firstName,
        streak = streak,
        checkedInToday = false,
        hasTodayClass = true,
        headline = nextClassName ?: "Aula de hoje",
        subline = subline,
        ctaSmall = "CHECK-IN →",
        ctaMedium = "FAZER CHECK-IN →"
      )
    }

    val headline = nextClassName ?: "Sem aula hoje"
    val subline = if (nextClassName != null) {
      val dayPart = nextClassDayLabel ?: "Próxima aula"
      if (nextClassTime != null) "$dayPart • $nextClassTime" else dayPart
    } else {
      "Toque para ver horários"
    }

    return WidgetUiState(
      isLoggedIn = true,
      firstName = firstName,
      streak = streak,
      checkedInToday = false,
      hasTodayClass = false,
      headline = headline,
      subline = subline,
      ctaSmall = "VER AULAS",
      ctaMedium = "VER HORÁRIOS →"
    )
  }

  private fun unloggedState(): WidgetUiState {
    return WidgetUiState(
      isLoggedIn = false,
      firstName = "Kihap",
      streak = 0,
      checkedInToday = false,
      hasTodayClass = false,
      headline = "Check-in na aula",
      subline = "Toque para entrar no app",
      ctaSmall = "ENTRAR",
      ctaMedium = "ABRIR APP →"
    )
  }
}
