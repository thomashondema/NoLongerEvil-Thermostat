# Self-hosted Nest bridge

This fork restores the server from [4087659](https://github.com/thomashondema/NoLongerEvil-Thermostat/tree/4087659c54eeca9d67eacd4408b91c9894307b8d/server). The firmware and installer remain separate. The upstream project now maintains [NoLongerEvil-SelfHosted](https://github.com/codykociemba/NoLongerEvil-SelfHosted).

## MQTT and Home Assistant

- Each MQTT integration owns one client. Failed setup closes that client before the next retry. Once connected, MQTT.js handles link loss and restores subscriptions.
- Home and Away send both occupancy flags in one device revision. The Nest can receive the complete change in a single long poll. The bridge leaves the temperature target unchanged.
- Away takes priority in the climate preset. Selecting Home clears a manual Eco override and preserves automatic Eco settings. The energy-saving leaf is reported separately from the selected preset.

## Verify the bridge

Run these commands from `server/` with Node.js 22 or newer and npm.

```sh
npm ci --ignore-scripts
npm run type-check
npm test
```

The tests compile the server, start a temporary MQTT listener on loopback and simulate a waiting thermostat. They need no credentials or physical Nest. For a runtime install, use the Dockerfile or run `npm ci` with install scripts enabled for SQLite.

## Existing installations

Use this directory as the Docker build context. If your deployment applied an MQTT patch during the build, remove that patch when switching to this source. Keep your existing data volume, environment and port mappings. See [the Compose example](docker-compose.yml.example) for the available settings.
