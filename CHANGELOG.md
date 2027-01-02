# Changelog

All notable changes to this project will be documented in this file.

## [1.5.0] - 2027-01-02

### Added

- **Your boat, entered once**: draft, dimensions and polar are entered in Ocearo and used by the voice and every screen (`GET` / `PUT /boat`).

### Changed

- **No boat by default**: every boat got the polar of a Dufour 310 without knowing. Without your own polar, course and racing advice stay silent. The `boat` setting is gone: enter your boat in Ocearo, Settings, My boat.
- **The voice and the screens use the same polar**, and the same best angles worked out from it.
- **No sail trim advice on a motor boat.**

## [1.4.3] - 2026-12-29

### Changed

- **The safety watch runs on its own**: depth, collisions, distress beacons, alarms and failures no longer wait for the logbook, the weather or the AI model.
- **One collision calculation for the voice and the display**: they give the same closest point and the same right of way.
- **New name in the App Store**: "Ocearo Core – voice & collision watch".

### Fixed

- **A logbook that did not answer** kept the alarms from starting, or stopped the collision watch without a word.
- **A logbook or memory folder that cannot be used** (full disk, rights) kept the whole plugin, alarms included, from starting.
- **A vessel that sends her heading but no course** is now watched for collision.
- **Tidal coefficient** of signalk-tides with tide tables is read.
- **Tank names** are said in the language of the boat.
- **Anchor alarm radius limited to 500 m**: a mistyped radius left the drag alarm silent.

## [1.4.2] - 2026-12-28

### Added

- **A GPS or a sounder that goes silent is said**, under way: the collision or shallow water alerts are off until it comes back.
- **The barometer trend is known right after a restart**, from the last three hours kept by a Signal K history plugin, when there is one.
- **A distress beacon acknowledged on a display** is no longer repeated by the voice.

### Changed

- **Two sailing vessels, wind direction unknown**: cautious advice, never "stand on".
- **The gamepad turned off in the plugin settings stays off**, whatever was saved from the display.
- **The voice speaks French by default**, like the rest of the plugin.

### Fixed

- **A safety watch that keeps failing** (depth, collisions, alarms, engine, mode) is said, and shown in the plugin status and in `/health`, instead of stopping silently. An alarm that cannot be analysed is said as it came.
- **A new engine or battery failure, or a dangerous heel,** is said at once, without waiting for the language model to finish.
- **eSpeak stuck on the sound card** is given up after a moment instead of holding every message behind it, and a text starting with a dash is said.
- **A stopped vessel without a course** never makes the advice "stand on".
- **The displays know what the voice really says** (`speaks` in `/health`), and sound the rest themselves.
- **Last alerts before a collision** ("get ready", "act now") were dropped after two announcements.
- **Anchor**: choosing *anchored* sets the anchor where the boat is, also with the automatic mode off or when the mode was already *anchored*.
- **Alarms acknowledged or silenced on a display** are no longer said again.
- **An alarm that ends and comes back** is said again, instead of being taken for the first one.
- **Voice**: a sentence the sound card refused is said again, or by the other voice, instead of being counted as spoken.
- **Under engine without engine data**, the boat is a power-driven vessel when the crew says so.
- **Depth notification** cleared at the end of the alert at anchor, and when the plugin stops.
- **True wind** worked out from the apparent wind and the speed of the boat; the apparent wind is no longer given for it under way.
- **Racing and course advice**: pinching is judged on the angle of the boat, no tack advised onto the present tack, manoeuvre times read from the boat's file.
- **Without the language model**, the computed advice (reef, course, weather) is said instead of a made-up sail plan.
- **Barometer**: no more "falling fast" from a few minutes of sensor noise. **Battery**: no more repeats around the threshold.
- **Logbook**: an entry edited replaces the original.
- Waste tanks judged on the space left, a dangerous heel said in the "safety" do-not-disturb mode, "Value: null" and misread elisions in French.

## [1.4.1] - 2026-12-27

Fixes from the code review by Carlos Fernández Arco (Tunatunes).

### Added

- **Autopilot**: when the pilot does not take the heading hold after the stick is let go, it is said aloud.
- **Distress beacons** (AIS-SART, MOB, EPIRB): an emergency alarm at any range, with or without a position, at anchor and alongside too, repeated every two minutes, three times. A beacon under test is ignored.
- **AIS, vessels of unknown status**: a vessel that reports neither a status nor a clear type, pleasure craft included, is no longer taken for a power-driven vessel. She is never counted on to keep clear.
- **Anchor**: repositioning can be previewed (`preview`), given a bearing by hand (`bearing`, degrees true) and undone (`POST /navigation/anchor/reposition/undo`).
- **Shared right-of-way cases** (`plugin/test/fixtures/colregs-cases.json`), the same file as in ocearo-ui: both modules must give the same answers.

### Fixed

- **Autopilot from the gamepad**: letting go of the stick no longer sends the last heading of a compass that died; a command first accepted, then refused by the pilot (Raymarine, Simrad), is reported as failed; and an older command that succeeds late no longer hides a failed one.
- **AIS**: a vessel at anchor or moored is no longer said to have to keep clear of us, and a distress beacon (SART, MOB, EPIRB) is announced as such, without a right of way.
- **Anchor**: repositioning ignores a heading that is no longer updated.
- **Health check**: with the console voice, which nobody hears, `voice` is false, so that the display sounds the alarms itself.

## [1.4.0] - 2026-12-23

First release on npm: install it from the Signal K App Store. A full review of the plugin, centred on what the crew relies on: the alarms, the voice and the autopilot.

### Added

- **The anchor watch says when it is blind.** No GPS position for a minute raises an alarm; choosing *anchored* without a position is announced, and the drag alarm arms by itself once the position comes.
- **Depth thresholds in the settings** (`alerts.depthWarn`, `alerts.depthAlarm`), and depth and anchor messages in the boat's language.
- **A fallback voice**: when Kokoro or Piper does not work, eSpeak takes over if it is installed, and the message is said again.

### Fixed

- **With security on, the plugin refused everybody**, administrators included, and the server kept its routes for administrators. Accounts with write access can now use it all, read-only ones can read.
- **Alarms waited for the AI** (a minute or more on a Raspberry Pi) and were queued behind ordinary messages. Warnings and alarms are said at once, the most important first. An emergency is repeated every 2 minutes, and an alert that gets worse is always said.
- **"object Object" was said aloud** after a collision danger. The late AI comment on collisions is gone; the COLREGS advice stays.
- **Disengaging the autopilot from the gamepad could be dropped** when another command was still running, and a pilot that never answered blocked the gamepad.
- **Anchor**: a single GPS glitch no longer sounds the drag alarm, an invalid position no longer clears it, and repositioning uses the heading instead of the course over ground. The configured radius and early warning are used.
- **AIS**: a missing speed or course was taken as zero, and vessels no longer heard stayed as targets.
- **Sail trim**: the apparent wind was computed the wrong way round, and dangerous heel or storm advice was never spoken.
- **Route**: the destination was never found, and the arrival time was wrong with the boat's speed read twice as fast.
- **Tide** said "rising" just after high water. **Weather**: no "good window" without a forecast, no squall warning in light air, changes for the worse are announced, and the forecast works with the server's security or HTTPS on.
- **Logbook**: recent entries and statistics were read in the wrong order, a damaged index hid every entry (it is rebuilt), and refills saved together could be lost.
- **Failure watch**: a lasting problem called the AI every minute; it is reported once, then every half hour. An unknown battery value is no longer a critical battery.
- **AI**: the *Enable AI* setting works, and a sleeping Ollama is used as soon as it is awake.

## [1.3.0] - 2026-11-15

Fixes from days on board, the package made ready for npm and the Signal K App Store, and a full test on a Raspberry Pi 5 with Signal K server 2.37. Not published on npm.

### Added

- **Automatic mode from the mooring.** The plugin starts moored (anchored when the anchor was down) and switches to sailing or motoring by itself once the boat moves; anchored, chosen by the crew, never ends on its own when the boat swings or drags. No collision or depth alerts alongside; at anchor, depth is said once per anchorage, when the falling tide brings it close.
- **Collision alerts in busy waters.** Several vessels at risk at once (a channel, a harbour approach) give one grouped announcement, repeated once, instead of an alarm per vessel; a single vessel is said twice per encounter, a newcomer after the crowd gets its own alert, and a vessel about to be on top of us is always said.
- **npm and Signal K App Store metadata**: categories (notifications, AIS, weather, utility), app icon, screenshots, Ocearo UI recommended, READMEs with working images and links outside GitHub.

### Fixed

- **Announcements up to 2 minutes late.** Piper reloaded its voice for every sentence (about 4.5 s on a Raspberry Pi 5) and alerts queued behind each other on a busy sound card: the voice stays loaded in a resident server and plays through the desktop session's audio (PipeWire). A server killed by the watchdog no longer disables the voice for good.
- **Anonymous read-only access let writes through the plugin routes** (speak, mode, logbook, controller, downloads, AI): they now need a user allowed to write. With the server's security turned off, every request still goes through, as for the rest of the server.
- **The AI model was never used after a start without Ollama.** A model not answering when the plugin started (Ollama still starting at boot, or stopped for a while) left it marked as missing until the next restart: briefings and analyses fell back to plain facts all day. Its state is checked again every minute.
- **Logbook mode changes read "Mode: Mode: sailing -> anchored"**: they read "Mode: Sailing → Anchored", in the boat's language.

## [1.2.1] - 2026-10-05

Fixes reported on GitHub. The memory files move to the plugin's data directory by themselves on the first start.

### Fixed

- **Reasoning models returned empty answers** (qwen3, gpt-oss; [#2](https://github.com/laborima/ocearo-core/issues/2)): the 80 and 250-token budgets ran out while the model was still thinking. They are now 600 and 1500 by default, set in *AI → Token limit*, and an answer cut off before it starts is reported in the log instead of failing silently.
- **Every "normal" Signal K notification cost an AI call, and real alarms were never spoken** ([#3](https://github.com/laborima/ocearo-core/issues/3)): notifications were read in the wrong shape, so every one came out as "normal" with the message "Alert". The real state and message are read, and only alert, warn, alarm and emergency go on to the AI, the memory and the voice, an alarm being recorded once; a boat at its mooring with an engine bus no longer sends ~150 requests an hour.
- **Weather logbook entries were the short spoken text** ([#4](https://github.com/laborima/ocearo-core/issues/4)): with an empty written answer (see #2) the entry fell back to the voice version. The weather result carries its written text, used first.
- **"Error persisting data" every twenty minutes, and the memory written to the home directory** ([#5](https://github.com/laborima/ocearo-core/issues/5)): two timers saved at once through the same temporary file. One save runs at a time with its own temporary file, and the memory moves to the plugin's data directory (`plugin-config-data/ocearo-core/memory`); files from the old location are moved on start.

## [1.2.0] - 2026-10-05

### Added

- **COLREG / RIPAM rules in the collision watch.** Encounters were classified from the relative bearing alone. The watch now works out who gives way with the same rules as the ocearo-ui display — 13 overtaking, 18 vessel hierarchy (sailing, fishing, restricted from the AIS status or ship type; a motor-sailing yacht is power-driven), 12 two sailing vessels (tacks from the true wind, windward boat), 14 head-on, 15 crossing — plus 17 (hold on, be ready, act when collision cannot be avoided by the give-way vessel alone) and 19 (no stand-on vessel in restricted visibility). Spoken alerts name our role, the rule and the action, and are repeated as soon as the action becomes more urgent. The LLM is given the established rules instead of being asked to work them out.
- **Briefing without an LLM**: the situation report speaks the facts (wind, sea, barometer, tide, traffic and our role towards the closest vessel) when no model is available.

- **SHOM bathymetry, offline.** When the server is online, the SHOM digital elevation models (MNT topo-bathymétriques, 5 – 20 m on the French coast, 100 m façades; open data, Licence Ouverte) within `bathymetry.radiusNm` of the boat are downloaded from data.shom.fr, converted once to a compact grid in `<dataDir>/bathymetry/` and served as Terrarium elevation tiles referenced to chart datum (`GET /bathymetry/tiles/:z/:x/:y.png`, transparent where no survey covers). ocearo-ui 2 draws them as the seabed of its bathymetry mode. Archives can also be dropped by hand in the import folder. Extraction uses the `7z` command (`apt install p7zip-full`); no new npm dependency. Status, download, import and removal endpoints under `/bathymetry/`.

### Fixed

- **No battery or engine failure was ever detected**: the branches were read as Signal K nodes and compared as objects. Failure advice is now spoken in volts, °C, bar and hours — it used to be the raw locale key.
- **Weather**: gusts were never counted (wrong field name), wind against tide ignored the directions of wind and stream, the sea state was one Douglas step too low, a missing wind direction became a northerly, a position at longitude 0 had no forecast, and the pressure alert gave a 3-hour change as hPa/h.
- **Sail and course analyses** received no heel and an invented wind direction when it was unknown; **racing** read the next waypoint as a node and spoke 'NaN°'.
- **A briefing or an AIS request silenced the collision watch** about the targets it mentioned for five minutes; the briefing reused the first weather analysis of the session (Force 0) forever.
- AIS logbook entries shared one cooldown for all targets; 'Navire inconnu' and the racing manoeuvre words were hard-coded in French; racing and route messages were missing from the locales.
- **A critical "low oil pressure" risk with the engine stopped** (0 bar is normal then), written to the logbook every minute as "System Failure Risk Detected": oil pressure is checked with the engine running only, and a failure risk is logged once per situation, with the advice as its text.
- AIS alerts were written to the logbook in their spoken form ("0 point 38 miles").
- `npm run lint` failed (ESLint 9+ no longer reads `.eslintrc.json`): flat config, lint clean.
- **The anchor API answered 404 on current Signal K servers.** Signal K calls `registerWithRouter` while the asynchronous `plugin.start()` is still running, before the AnchorPlugin exists, so drop / raise / radius / reposition / status / track were never registered. They are now registered up front and resolve the current AnchorPlugin on each request (503 until it is ready).

## [1.1.0] - 2026-08-10

### Added

- **Swing track around the anchor.** The drag alarm now records the positions it evaluates into a bounded ring buffer and exposes them on `GET /navigation/anchor/track` (and in the `/navigation/anchor` snapshot), so a client can draw where the boat has actually been rather than only the alarm circle. Samples are decimated in space and time (1.5 m or 20 s) and capped at 720 points — roughly four hours of swing — so the buffer stays flat in memory on the Pi. Cleared when the anchor is dropped or raised, so a previous anchorage is never drawn around the new one.

## [1.0.0] - 2026-08-10

### Added

- **PlayStation controller support for the autopilot.** A Bluetooth DualSense/DualShock is read server-side straight from `/dev/input`, so it keeps working with the screens off and with no ocearo-ui window focused — the point being a pilot remote you can keep in the cockpit. New endpoints `GET`/`PUT /api/controller/config` (mappings and sensitivity, edited from the autopilot screen of ocearo-ui) and `GET /api/controller/state` (raw input snapshot, so a mapping can be checked without shell access to the Pi). Commands go out through the in-process `app.putSelfPath`, which avoids a round-trip through our own self-signed certificate and security strategy. Default mapping: hold Cross to engage, Circle to disengage, D-Pad for ±1°, L1/R1 for ±10°, left stick to steer.
  - Engaging requires the button to be **held** (`engageHoldMs`, 1 s by default) so a controller knocked about in the cockpit cannot hand over the helm. Disengaging is immediate, always.
  - Losing the controller freezes any turn in progress onto the current heading but deliberately does **not** disengage the pilot: a flat battery mid-passage must not drop the steering.
  - The device is located by name in `/proc/bus/input/devices` rather than by a fixed `/dev/input/jsN`: the node number changes on every reconnect, and the controller's motion sensors are exposed as a second device sharing its name.
- **Host metrics endpoint** `GET /system/metrics` — temperature, CPU, memory, disk, firmware throttling flags and the heaviest processes of the machine running the stack. Registered independently of plugin state so it survives plugin restarts.

- **Do-Not-Disturb Mode**: `/dnd` API with three levels (off / safety-only / all) filtering voice announcements and pausing scheduled analyses; used by the UI bottom-bar toggle and the cinema-mode watcher.
- **Racing Tactical Analysis**: dedicated racing module with tactical recommendations.
- **Holistic Copilot Briefing**: unified situation briefing, parameter-aware weather/sail prompts, natural tone, vessel data normalization and VMG-to-target fix.
- **Voice/TTS Improvements**: units spelled out (nautical miles, knots, degrees), persistent Kokoro daemon, Piper sample-rate fix.
- **Route Planning Analysis**: Intelligent route planning and navigation assistance considering weather forecasts, vessel polar performance, and destination.
- **Failure Prediction Analysis**: Proactive monitoring of vessel systems (engine, electrical) to predict potential failures before they occur, with LLM-powered anomaly detection.
- **Full Stack Installation Guide**: Updated README with comprehensive instructions for building and deploying the Ocearo ecosystem using Docker.

### Changed

- **Alerts are prioritised by navigation state.** Alongside or at anchor, only safety-category alerts are spoken; alarms and warnings still always pass. In `smart` mode every `navigation`-category notification used to be announced, which meant each depth and tide notification in a harbour or a buoyed approach channel. Requires `navigation.state`, published by the autostate plugin; when it is absent the vessel is assumed under way so nothing is ever silenced by a missing plugin.
- **LLM analyses are skipped while moored.** The startup briefing, the five-minute weather commentary and sail-trim advice are the heaviest recurring jobs on the Pi — 60-80 s each on `llama3.2:1b`, several per start, some timing out — and none of them is safety-critical at the dock. The forecast is still fetched and displayed; only the LLM commentary stops. An unknown `navigation.state` counts as under way, so a missing autostate plugin can never silently disable an analysis.
- **Ollama is woken on demand.** When `ollama-power.service` has stopped it after a long idle, the first question now starts it and polls until it answers, instead of failing. Only on the failure path, and only for a local host with passwordless `systemctl`.
- **LLM Prompts**: Updated system prompts in English and French to reflect the AI's role as a true Copilot with global surveillance and failure prediction capabilities.
- **Package Description**: Updated `package.json` description to highlight new Copilot capabilities.

### Fixed

- **`getSelfPath()` returned the Signal K node, not its value** (closes #1). Every consumer expected a plain number or object, and a node object passes a `!== null && !== undefined` guard, so `node * 1.94384` yielded `NaN`. One defect produced five symptoms: hourly logbook entries entirely `NaN`, all-`undefined` flattened data for the analysers, own SOG/COG permanently `null` (so collision logic always reasoned as if stopped), notifications never read, and `JSON.stringify` failures when persisting memory. `_getSelfPath()` now unwraps the leaf node; branch paths without a `value` key are returned untouched.
- **The vessel reported itself as an AIS target.** `app.getPath('vessels')` includes our own vessel and nothing filtered it out, so with no AIS receiver at all the analyser still returned exactly one target — us — at range 0, CPA 0, TCPA 0. Sorted by ascending CPA it came first, was handed to the LLM as "the nearest target, CPA 0 NM in 0 minutes", and was announced at every startup as an imminent collision. Own vessel is now excluded, the briefing only names a target whose CPA/TCPA are actually computable, and traffic is no longer mentioned on `totalInRange` alone.
- **Depth never reached the logbook client.** `_toClientEntry()` hoisted every classic column from `vesselContext` except `depth`, so a value collected and stored on every entry was dropped on the way out of the API. Also falls back to `analysis.metrics.depth` so existing hourly entries surface too.
- **Failure warnings repeated every 60 seconds** for as long as the condition held — a battery sitting just under threshold at the dock re-announced itself every minute. Now debounced on the message, like sail advice already was.
- Serialized dual LLM generations to avoid parallel timeouts on CPU-capped Ollama.
- RPi5 resilience: atomic file writes, weather/tide caching with retry and 429 backoff.
- Memory module was excluded from the package by an over-broad gitignore rule.

### Notes

- The controller commands the pilot through the v1 PUT paths that **`@signalk/signalk-autopilot`** registers (`steering.autopilot.state`, `.actions.adjustHeading`, `.target.headingMagnetic`). Without an autopilot provider plugin the server answers `405 PUT not supported`, which is reported as `commandChannel: "unavailable"` rather than swallowed. On a Raymarine over NMEA2000 the provider must be configured with an explicit `deviceid` when the course computer publishes no `hardwareVersion`, as its EV-1 auto-discovery will not find it.
- **There is no direct rudder command.** The pilot only accepts a state, a target heading/wind angle and ±1°/±10° adjustments — no power steer, no dodge, no rudder angle; and in `standby` the course computer declutches, so nothing in software can move the helm at all. The steering stick therefore acts on the *target*, and freezes onto the current heading when released. A lasting heading change is made with the buttons: the stick gives back, on release, whatever part of the turn the boat has not yet made.
