# Architecture

How the plugin works inside. The layout of the code is in the [README](../README.md#development), the settings in [CONFIGURATION.md](CONFIGURATION.md).

One Node.js plugin in the Signal K server, without runtime dependency. The facts (who gives way, a depth, a drag alarm) are always worked out by the code; the AI model, when there is one, only phrases them.

```
 Signal K data ──► dataprovider ──► analyses ──► brain ──► voice
 (boat, AIS,       signalk          ais, colregs   schedules   logbook
 notifications,    marineweather    meteo, route   modes       notifications
 weather, tides)   tides            sail, racing   priorities  HTTP API ──► Ocearo UI
                                    alert, failure     ▲
                                                       └── llm (optional)
```

## Start and stop

`index.js` builds the components, registers the HTTP routes and starts them one after the other. Read routes are declared `readonly` and the others `readwrite` to the server, which checks the accounts. Stopping waits for a start in progress, then stops each component on its own: one that fails does not keep the others running.

## The safety watch

`safety/index.js` checks the depth, the collisions, the distress beacons, the alarms and the failures, each on its own timer. It starts first and waits for nothing else: neither the AI model, nor the logbook, nor the weather. A check that fails three times in a row is said, and shown in `/health`.

`analyses/collision.cjs` works out the closest point of approach and who gives way. The same file is in ocearo-ui (`app/components/utils/collision.cjs`), so that the voice and the screen agree. Change both together: the tests compare them when the two projects are side by side.

## The brain

`brain/index.js` runs each analysis on its own timer, never two of the same kind at once. `brain/mode-manager.js` follows the mode: moored, anchored, sailing, motoring, racing. In automatic mode the plugin starts moored and gets under way by itself once the boat moves. Its neighbours hold what an analysis says: `requests.js` (asked for by the crew), `situation.js`, `startup.js`, `reports.js`, `logbook-review.js`, `weather-news.js`.

## Alerts

1. Signal K notifications in state alert, warn, alarm or emergency are read; "normal" ones are ignored.
2. A warning or worse is said at once, without the AI. A plain alert may be reworded by it first.
3. The same alert is not repeated until its delay has passed, unless it gets worse.
4. The voice queue says the most important message first, keeps 12 at most, and merges duplicates.

## Anchor

`anchor/` implements the Signal K Anchor API and keeps its state on disk, so that it survives a restart. Three positions over 10 seconds confirm a drag, or its end. No valid position for a minute raises `notifications.navigation.anchor.positionLost`.

## Weather and tides

The forecast comes from the weather provider of the Signal K server, the tides from `signalk-tides`. Both are optional: without them the analyses that need them say nothing. A forecast that is out of date is not used.

## Bathymetry

SHOM models are downloaded around the boat when it is online, converted to compact grids and served as elevation tiles, so that the displays have them at sea.

## Files kept on the boat

In the plugin's data directory: the anchor state, the voyage memory, the bathymetry grids and, when `@meri-imperiumi/signalk-logbook` is not installed, the logbook (one file per entry, an index rebuilt if it is damaged) and the fuel log.

## When something is missing

| Missing | What happens |
|---|---|
| AI model | Written templates, in the boat's language |
| Kokoro or Piper | eSpeak if installed, else text in the log |
| Internet | Everything runs, except new forecasts and bathymetry downloads |
| True wind, tides, heading | The analysis that needs it stays quiet |

## Extending

A new analysis, data provider or language: see [CONTRIBUTING.md](../CONTRIBUTING.md#adding-new-features).
