# Configuration

Every setting of the plugin, as in [`plugin/schema.json`](../plugin/schema.json). Change them in **Admin UI → Server → Plugin Config → Ocearo Core**; the server keeps them in `~/.signalk/plugin-config-data/ocearo-core.json`. The settings that matter most are introduced in the [README](../README.md#configuration).

## General

| Setting | Default | |
|---|---|---|
| `language` | `"fr"` | Language for voice assistant and reports. Values: `en`, `fr`. |
| `personality` | `"jarvis"` | Voice assistant tone. Values: `professional`, `jarvis`, `friend`, `sea dog`. |
| `mode` | `"sailing"` | Mode used when the automatic mode is disabled. With it enabled, the system starts moored (anchored if the anchor was down) and switches to sailing or motoring once the boat moves. Values: `sailing`, `anchored`, `motoring`, `moored`, `racing`. |

## Automatic mode

| Setting | Default | |
|---|---|---|
| `autoMode.enabled` | `true` | Enabled |
| `autoMode.movingSogKnots` | `1.5` | Under way above (knots) |
| `autoMode.movingSustainSeconds` | `45` | ...sustained for (s) |
| `autoMode.movingDistanceMeters` | `120` | ...or moved more than (m) |

## AI (LLM)

| Setting | Default | |
|---|---|---|
| `llm.enabled` | `true` | Enable or disable the AI assistant. |
| `llm.ollamaHost` | `"http://localhost:11434"` | Ollama server URL. |
| `llm.model` | `"gemma3n:e2b"` | Ollama model name. Best models for Raspberry Pi 5 (8GB). Recommended: gemma3n:e2b (best quality/speed ratio) or gemma3:1b (fastest, lightest). Values: `gemma3n:e2b`, `gemma3:1b`, `qwen3:1.7b`, `phi3:mini`, `llama3.2:3b`. |
| `llm.timeoutSeconds` | `30` | Maximum wait time for an AI response in seconds. |
| `llm.maxTokensSpeech` | `600` | Upper bound for a spoken answer. Small models stop well before it; reasoning models (qwen3, gpt-oss) think first and need several hundred tokens. |
| `llm.maxTokensText` | `1500` | Upper bound for a written answer (logbook, briefings). Raise it if the log reports that the token budget ran out. |

## Voice (TTS)

| Setting | Default | |
|---|---|---|
| `voice.enabled` | `true` | Enable voice announcements. |
| `voice.backend` | `"kokoro"` | `kokoro` = natural (Raspberry Pi 5), `piper` = good and fast, `espeak` = light, `console` = text in the log |
| `voice.kokoroVoiceEn` | `"af_heart"` | English Kokoro voice. Values: `af_heart`, `af_bella`, `am_adam`, `am_michael`, `bf_emma`, `bm_george`. |
| `voice.kokoroVoiceFr` | `"ff_siwis"` | French Kokoro voice. Values: `ff_siwis`. |
| `voice.kokoroSpeed` | `1.0` | Playback speed for Kokoro TTS. |
| `voice.piper.command` | `"piper"` | Path to the Piper executable. |
| `voice.piper.model` | `"fr_FR-tom-medium"` | Piper voice model name without .onnx. E.g. en_US-joe-medium or fr_FR-tom-medium. |
| `voice.piper.modelPath` | `"/opt/piper"` | Directory containing .onnx model files. |

## Logbook

| Setting | Default | |
|---|---|---|
| `logbook.author` | `"ocearo-core"` | Name shown for AI-generated logbook entries. |
| `logbook.logAnalysis` | `true` | Automatically log AI analyses to the logbook. |
| `logbook.includeVesselDataInAnalysis` | `true` | Attach vessel data (position, speed, wind) to analysis entries. |
| `logbook.logRecommendations` | `true` | Include AI recommendations in logbook entries. |

## Alerts

| Setting | Default | |
|---|---|---|
| `alerts.suppressionMinutes` | `5` | Delay before a lasting alarm is said again under way. Emergencies: every 2 minutes; warnings, and alarms alongside: 30 minutes at least |
| `alerts.speakAlarms` | `true` | Say Signal K alarms aloud |
| `alerts.depthWarn` | `3` | Depth (below the keel when known, else below the transducer) that triggers a warning. |
| `alerts.depthAlarm` | `2.5` | Depth that triggers the alarm. Keep it below the warning. |

## Analysis Schedules

| Setting | Default | |
|---|---|---|
| `schedules.alertCheck` | `30` | Alert check interval in seconds. |
| `schedules.weatherUpdate` | `300` | Weather update interval in seconds. |
| `schedules.sailAnalysis` | `120` | Sail analysis interval in seconds. |
| `schedules.aisCheck` | `15` | AIS monitoring interval in seconds. |
| `schedules.racingAdviceMinutes` | `10` | Interval in minutes between automatic tactical racing advice in racing mode. |

## Startup Analysis

| Setting | Default | |
|---|---|---|
| `startupAnalysis.enabled` | `true` | Run a full analysis on startup. |
| `startupAnalysis.delaySeconds` | `20` | Wait before briefing to let SignalK initialise. |
| `startupAnalysis.includeWeatherForecast` | `true` | Include weather forecast in the briefing. |
| `startupAnalysis.includeTides` | `true` | Include tide information in the briefing. |
| `startupAnalysis.includeSailRecommendations` | `true` | Include sail recommendations in the briefing. |
| `startupAnalysis.includeTankLevels` | `true` | Include fuel and water tank levels in the briefing. |
| `startupAnalysis.includeBatteryLevels` | `true` | Include battery status in the briefing. |
| `startupAnalysis.speakAnalysis` | `true` | Speak the startup briefing aloud. |

## Anchor Watch

| Setting | Default | |
|---|---|---|
| `anchor.defaultRadius` | `30` | Anchor alarm radius in metres, 500 at most. |
| `anchor.watchRadiusPercent` | `80` | Percentage of alarm radius triggering an early warning. |
| `anchor.positionUpdateInterval` | `2000` | Position check frequency in milliseconds. |

## AIS Collision Detection

| Setting | Default | |
|---|---|---|
| `ais.enabled` | `true` | Enable AIS collision risk detection. |
| `ais.dangerCPA` | `0.25` | CPA below which a DANGER alert is raised. |
| `ais.cautionCPA` | `0.5` | CPA triggering a CAUTION alert. |
| `ais.watchCPA` | `1.0` | CPA triggering a watch notification. |
| `ais.maxRange` | `5` | Maximum range for AIS target monitoring. |
| `ais.maxTCPA` | `30` | Maximum time to CPA considered in minutes. |
| `ais.announceCooldownMinutes` | `5` | Minimum delay between voice announcements for the same target. |

## Weather Provider

| Setting | Default | |
|---|---|---|
| `weatherProvider.timeoutSeconds` | `15` | Maximum timeout for weather API requests in seconds. |

## Tides

| Setting | Default | |
|---|---|---|
| `tidesProvider.enabled` | `true` | Enable tide data integration. |

## PlayStation Controller

| Setting | Default | |
|---|---|---|
| `controller.enabled` | `true` | Read the controller and let it command the autopilot. |
| `controller.engageHoldMs` | `1000` | How long the engage button must be held before the autopilot is engaged, so a controller knocked about in the cockpit cannot hand over the helm. Disengaging is always immediate. 0 disables the hold. |

## Bathymetry (SHOM)

| Setting | Default | |
|---|---|---|
| `bathymetry.enabled` | `true` | Serve SHOM bathymetry tiles |
| `bathymetry.autoDownload` | `true` | About 100 to 150 MB per model, once. |
| `bathymetry.radiusNm` | `30` | Area around the boat (NM) |

## In the file only

A few settings have no field in the Admin UI; add them to the `configuration` object of the file.

| Setting | Default | |
|---|---|---|
| `schedules.navPointMinutes` | `30` | Minutes between two navigation points |
| `schedules.speakNavPoint` | `true` | Say the navigation points |
| `schedules.hourlyLogbook` | `true` | Hourly logbook entry |
| `schedules.speakHourlyLog` | `false` | Say the hourly entry |
| `schedules.depthCheck` · `schedules.failureCheck` | `15` · `60` | Seconds between two depth and failure checks |

## Boat profile

Entered in Ocearo, **Settings → My boat**, and kept by the plugin in `ocearo-boat.json` (its data folder): type, dimensions, draft, polar. `GET` and `PUT /plugins/ocearo-core/boat` read and write it. There is no default boat: without a polar, the course and racing advice stay silent.

An install made before 1.5.0 used the Dufour 310 without saying so. It is asked once for its boat; the Dufour 310 can be chosen there.
