# Public search fixtures

These replies were captured on 2026-12-20 from the live APIs, then trimmed to size. Their contents are otherwise untouched.

- `openverse/search.json`: `GET https://api.openverse.org/v1/images/?q=stone+bridge+fog&page_size=20`, anonymous. The first 4 of 20 results are kept, each result's `tags` is cut to its first 3, and `https://api.openverse.org` is replaced by `{{base}}` in `thumbnail`, `detail_url` and `related_url`.
- `commons/search.json`: `GET https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&generator=search&gsrsearch=stone+bridge+fog+filetype:bitmap&gsrnamespace=6&gsrlimit=20&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=320&iiextmetadatafilter=ObjectName|LicenseShortName|License|LicenseUrl|Artist|Credit|AttributionRequired`, the adapter's request when captured. The adapter now also appends `|ImageDescription` to `iiextmetadatafilter`; these replies were captured without it, so Commons hits in them have no description. Pages 874043, 12066819, 25000905 and 42106264 are kept of 20, `responsiveUrls` and `thumbattribs` are dropped, and `https://thumb.wikimedia.org` is replaced by `{{base}}` in `thumburl`.
- `commons/entities.json`: the same request with `gsrsearch=red+lantern+filetype:bitmap`. Pages 32927749 and 112194661 are kept.
- `commons/error-busy.json`: the same request with `gsrsearch=harbour+boats+dawn+filetype:bitmap`, answered with this error body. It is verbatim. The same error on a later request that day (`gsrsearch=Monet+water+lilies+painting+filetype:bitmap`) came with HTTP 200 and the header `mediawiki-api-error: cirrussearch-too-busy-error`.
- `openverse/token.json` is not a capture. It follows Openverse's documented token shape, because a real token needs a registered application.

Thumbnail bodies in the tests are caption text, not image bytes, so the scripted embedder can rank them.

Keyed adapters (`unsplash`, `pexels`, `pixabay`) are hand-built from each vendor's documented example response, not recorded, because they need a key.

- `unsplash/search.json`: the "Search photos" docs (`total`, `total_pages`, `results[]` with `urls`, `links`, `user`). Image URLs and `download_location` point at `{{base}}`. Two photos, one with `description: null`.
- `pexels/search.json`: the "Search for Photos" and Photo resource docs (`photos[]` with `src` sizes, `photographer`, `alt`). Image URLs on `{{base}}`. Two photos.
- `pixabay/search.json`: the Pixabay API docs example (`total`, `totalHits`, `hits[]`). `previewURL` and `largeImageURL` on `{{base}}`. Two hits.
- `brave/search.json`: hand-built from the Brave Image Search API reference (`ImageSearchApiResponse`: `results[]` with `title`, `url`, `source`, `page_fetched`, `thumbnail {src, width, height}`, `properties {url, placeholder}`, `confidence`). Not recorded (paid key). Three results with thumbnails at `{{base}}/thumbs/brave-N.jpg`. The third omits `source` to exercise the hostname fallback, and the second title carries an injection-like string.
- `serpapi/search.json`: hand-built from the SerpApi Google Images API docs example (`images_results[]` with `position`, `thumbnail`, `original`, `title`, `link`, `source`, sizes). Not recorded (paid key). Three results with thumbnails at `{{base}}/thumbs/serpapi-N.jpg`. The second title carries an injection-like string.
