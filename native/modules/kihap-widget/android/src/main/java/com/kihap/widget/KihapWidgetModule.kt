package com.kihap.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class KihapWidgetModule : Module() {
  companion object {
    private const val PREFS_NAME = "kihap_widget_prefs"
    private const val STORAGE_KEY = "kihap_widget_data"
    private const val WIDGET_PROVIDER_CLASS = "com.kihap.app.KihapCheckinWidgetProvider"
    private const val ACTION_UPDATE_WIDGET = "com.kihap.app.ACTION_UPDATE_WIDGET"
  }

  override fun definition() = ModuleDefinition {
    Name("KihapWidget")

    AsyncFunction("setWidgetData") { jsonPayload: String ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().putString(STORAGE_KEY, jsonPayload).apply()
      triggerWidgetUpdate(context)
      return@AsyncFunction true
    }

    AsyncFunction("clearWidgetData") { ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().remove(STORAGE_KEY).apply()
      triggerWidgetUpdate(context)
      return@AsyncFunction true
    }
  }

  private fun triggerWidgetUpdate(context: Context) {
    try {
      val appWidgetManager = AppWidgetManager.getInstance(context)
      val componentName = ComponentName(context.packageName, WIDGET_PROVIDER_CLASS)
      val ids = appWidgetManager.getAppWidgetIds(componentName)
      if (ids.isNotEmpty()) {
        val intent = Intent(context, Class.forName(WIDGET_PROVIDER_CLASS)).apply {
          action = AppWidgetManager.ACTION_APPWIDGET_UPDATE
          putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
        }
        context.sendBroadcast(intent)
      } else {
        val customIntent = Intent(ACTION_UPDATE_WIDGET).apply {
          setPackage(context.packageName)
        }
        context.sendBroadcast(customIntent)
      }
    } catch (_: Throwable) {
      // Silencioso caso o provider ainda não esteja registrado em builds parciais
    }
  }
}
