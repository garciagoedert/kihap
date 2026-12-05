Pod::Spec.new do |s|
  s.name           = 'KihapWidget'
  s.version        = '1.0.0'
  s.summary        = 'Shared App Group bridge and timeline reloader for Kihap iOS Widget'
  s.description    = 'Exposes KihapWidgetModule to save check-in/streak state into App Group UserDefaults and reload WidgetKit timelines.'
  s.author         = 'Kihap'
  s.homepage       = 'https://kihap.com.br'
  s.license        = { :type => 'MIT' }
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '*.swift'
end
