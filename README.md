# Seam

Desktop app with Signal shell and updates plus browser access sharing one WebGL2/WebGPU silk studio UI

Seam is a 3D silk dye studio. Paint Dharma dyes on 1 to 10 momme silk with a brush, dropper, bottle, mist, salt, resist or solvent. Fold it with presets or a custom crease, assisted or free. Orbit all the way round, including from under the table. Watch the dye bleed between layers, dry it on the GPU, and save the result as a project. Both surfaces load the same UI from `ui/`.

## Run it

| Surface | Start | Projects and settings live in |
|---|---|---|
| Web | `node serve.mjs`, then open http://127.0.0.1:4390/ | `data/` in this checkout (gitignored) |
| Desktop | `cargo run --manifest-path desktop/Cargo.toml`, or build once and run `desktop/target/release/seam.exe` | `%LOCALAPPDATA%\com.medalink.seam\` |

Set `SEAM_DATA_DIR` to move the desktop data folder. The web host accepts only `Host: 127.0.0.1:4390` or `localhost:4390`, and its `/api/*` routes refuse any other `Origin` and require one on every write.

## Rail sections

- Studio (`#studio`, the default): the 3D table, applicators, folds, camera presets (Top, Angle, Side, Under, Reset), dry preview and the silk readout.
- Projects (`#projects`): Save, Save as copy, New blank silk, Export `.seam.json`, Import `.seam.json` or `.silkdye.json`, and a card per saved project with Load, Rename, Duplicate and Delete. Load returns to the studio.
- Settings (`#settings`): theme, the Sky pen app path with Launch Sky, and updates.
- Releases (`#releases`): release notes.

Each project is stored as `projects/<id>.json` plus `projects/<id>.meta.json`, and each file is written to a temporary file first, then renamed into place. Ids match `^[a-z0-9-]{4,64}$`.

## Sky pen bridge

Sky streams a pen tablet to the studio over its local web canvas bridge on `127.0.0.1:47321`. Turn on Web canvas bridge in Sky, then press Attach Sky in the studio bar. While the window or tab is in the background, the stream pauses and the pen is released. It resumes when the studio has focus again.

- Web: the page probes `http://127.0.0.1:47321/status`, then opens an `EventSource` on `/events?aspect=<canvas aspect>`. Only pages opened from a loopback address can attach.
- Desktop: the page calls the Rust bridge (`seam_sky_probe`, `seam_sky_attach`, `seam_sky_detach`). It opens the same stream over a loopback TCP socket with `Origin: http://127.0.0.1:4390` and forwards each event to the page as `seam:sky-event`. Sky needs no changes for this. The bridge stops every stream when the app exits.

Launch Sky starts the `sky.exe` saved in Settings, then the path in the `SEAM_SKY_PATH` environment variable, then the first one found in `%LOCALAPPDATA%\Programs\Sky` or `%LOCALAPPDATA%\Sky`. A saved path must be absolute and name an existing `sky.exe`. Set `SEAM_SKY_LAUNCH=dry` on either surface to check the path without starting Sky.

## Checks

```sh
roster app check
node --check serve.mjs
for f in ui/*.mjs ui/studio/*.js; do node --check "$f"; done
fleet slot -- cargo fmt --manifest-path desktop/Cargo.toml -- --check
fleet slot -- cargo clippy --manifest-path desktop/Cargo.toml --all-targets -- -D warnings
fleet slot -- cargo build --release --manifest-path desktop/Cargo.toml
```

With the web host running, capture a Starlight baseline with `fleet slot -- starlight baseline --summary` and verify later changes with `fleet slot -- starlight check --summary` (checks desktop and phone widths, controls, accessibility, and Signal rules).

Import new modules through ui/app.mjs and use the pinned Signal stylesheet in ui/index.html. Ship missing UI in signal-design first. Keep ui/packages and ui/signal pinned. See AGENTS.md.

Development builds skip updates by default. To try a signed sample, enable plugins.updater.active in desktop/tauri.conf.json, set plugins.updater.pubkey to the sample's public key and set `SEAM_UPDATE_BASE` for that run. Serve release/latest.json under that base. Check the offer without installing.

Before the first release, set the app's public updater key and keep the updater active. The update feed reads GitHub releases of Medalink/seam. Commit desktop/Cargo.lock and replace the Signal example icons.

`scripts/release.ps1` builds the Windows NSIS installer, signs it and the app with Azure Artifact Signing (timestamped Authenticode), signs it for the updater and publishes it to GitHub. It refuses an unsigned build. Put `scratch` and `updaterKey` (and optionally `signCommand`, `targetDir` and `toolCache`) in the gitignored `release.local.json`. Try it with `pwsh scripts/release.ps1 -Lane beta -DryRun`. Promote a beta with `-Lane release -From vX.Y.Z-beta`.

`roster app flow` prints the standard release flow: an edge build on every ship, then a signed `X.Y.Z-beta` from `scripts/release.ps1 -Lane beta -Automatic`. Save it as roster's `flows/seam.toml` and register the edge builder on the Windows build machine with `ship/builders/rust-edge.ps1 -App seam -Register`.

Use roster app release with --web-only to prepare a website release without creating a desktop update. Both surfaces share the version number.

Prepare the first release with `roster app release 0.1.0 --note "Describe what changed."`. For later versions use `roster app release 0.2.0 --since v0.1.0 --dry-run`. Review the notes before shipping. Never publish a package to a public registry.

## License

Seam is licensed under [GPL-3.0-only](LICENSE). Signal and the bundled fonts retain their [own licenses](ui/signal/).
