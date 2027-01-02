# To do

Every boat, all waters, in this order:

1. **Languages of the voice**: French and English only, when ocearo-ui has 12. Texts in `config/locales/`, and a voice for each language.
2. **Detailed seabed outside France**: SHOM covers the French coast only. Look for open surveys of other countries (EMODnet for Europe, NOAA for the United States…), with their chart datum. Elsewhere the display falls back on a less precise worldwide relief.

Ideas from 2026-11-15:

- **Smoother voice**: try a "medium/high" Piper voice or a more natural neural voice, measuring the delay on the Raspberry Pi 5; keep Piper as the fallback.
- **Lighter AI**: compare llama3.2:1b on the Pi with other small models (Qwen 2.5 / Qwen 3 0.6–1.7 B, Gemma 3 1B…) for delay and quality of the briefings.
- **Passage planning engine**: see the [specification in ocearo-ui](https://github.com/laborima/ocearo-ui/blob/feature/voyage-planning/docs/specs/voyage-planning.md).

Signal K data not used yet (2026-12-29), the voice side of the [list in ocearo-ui](https://github.com/laborima/ocearo-ui/blob/main/TODO.md#signal-k-data-not-used-yet):

- **GPS quality** (`navigation.gnss.*`): say when the position gets worse, and take it into account in the anchor watch.
- **Weather warnings** (`weatherApi.getWarnings`): say a gale warning once, then in the briefing.
- **Notes and regions**: say when the boat enters a dangerous or restricted area.
- **Radar targets** (ARPA): same collision calculation and same voice as the AIS targets, without announcing twice a vessel seen by both.

Seen on B&G, Raymarine and Garmin (2026-12-29), the engine side of the [list in ocearo-ui](https://github.com/laborima/ocearo-ui/blob/main/TODO.md#seen-on-bg-raymarine-and-garmin):

- **Shallow water ahead**: look along the course in the depth grids, with the tide and the draft, and say it early enough to turn.
- **Alert ashore**: send the message from the server, so that it leaves with every screen off.
- **AIS safety messages** (types 12 and 14): say them once.
- **Wind history**: recognise a passing shift from a lasting one, for the tactical advice and the laylines.
