# Self-hosted site fonts

These unmodified WOFF2 files replace the site's existing Google Fonts requests. They were downloaded from the official Google Fonts `fonts.gstatic.com` distribution: Inter v21 and IBM Plex Mono v23.

The source stylesheet is the [same Google Fonts CSS request previously used by the site](https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Inter:ital,opsz,wght@0,14..32,400..650;1,14..32,400&display=swap), requested with a modern browser user agent to obtain WOFF2 files. `fonts.css` preserves its face descriptors, Unicode ranges, and `font-display: swap`, changing only the font URLs to relative local paths.

- Inter: normal variable weight 400–650 (with the original optical-size axis 14–32), and italic weight 400.
- IBM Plex Mono: normal weights 400 and 500.
- All 26 original language/symbol subsets are included, not only Latin. Browsers still request only the subsets they need.
- The existing font-family names, fallback stacks, and site styling are unchanged.

Both families use the SIL Open Font License 1.1. The original copyright notices and license texts are included as `OFL-Inter.txt` and `OFL-IBM-Plex-Mono.txt`, copied from the Google Fonts [Inter license](https://github.com/google/fonts/blob/main/ofl/inter/OFL.txt) and [IBM Plex Mono license](https://github.com/google/fonts/blob/main/ofl/ibmplexmono/OFL.txt).

Upstream projects: [Inter](https://github.com/rsms/inter/) and [IBM Plex](https://github.com/IBM/plex).
