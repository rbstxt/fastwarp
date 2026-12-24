# Packager locales

The JSON files here are flattened from TurboWarp/packager 33ff9ff (MPL-2.0)
`src/locales/<lang>.json` (and `locale-names.json`). The transformation:

- nested message objects (English's `{"string": ...}` wrapper and the flat translations)
  become `section.key` -> text maps;
- missing keys in a translation fall back to the English text, matching upstream's lookup;
- the application name in text is changed from TurboWarp to FastWarp.

`en.json` is embedded in `rw-packager`; the other files are emitted by webpack to
`static/i18n/packager/<lang>.json` and fetched on demand.
