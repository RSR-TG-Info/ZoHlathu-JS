# zohlathu

A lightweight, zero-dependency Node.js package for fetching Mizo song lyrics from [zohlathu.in](https://www.zohlathu.in).

## Features

- Zero external dependencies (uses Node.js built-in modules only)
- Supports direct Kristian Hla Bu (KHB) hymn number lookup (e.g. `khb 1`, `khb1`, `kristian hla bu 1`)
- Handles typos, missing artist names, joined/split words (e.g. `ka chanloh tur`), and common Mizo shorthand (e.g. `bwite` for `bawihte`)
- Matches songs by title, artist, cover artist, composer, or lyric lines
- Clean stanza and line-break formatting ready for websites, apps, Telegram, and WhatsApp bots
- Built-in in-memory caching for faster repeat lookups

## Installation

Install the package using npm:

```bash
npm install zohlathu
```

To upgrade an existing installation:

```bash
npm install zohlathu@latest
```

## Usage

### Searching Songs

```javascript
const { get_lyrics } = require("zohlathu");

async function main() {
  const result = await get_lyrics("C. Sanga - Tawnmang Lasi");

  if (result) {
    console.log(`${result.title}\n\n${result.lyrics}\n\nSource: ${result.source_url}`);
  } else {
    console.log("Lyrics not found.");
  }
}

main();
```

### Searching Kristian Hla Bu (KHB)

Look up hymns directly by their KHB number using formats like `"khb 1"`, `"khb1"`, `"khb no 1"`, or `"kristian hla bu 1"`:

```javascript
const { get_lyrics } = require("zohlathu");

async function main() {
  const hymn = await get_lyrics("khb 1");

  if (hymn) {
    console.log(`${hymn.khb} - ${hymn.title}\n\n${hymn.lyrics}`);
  } else {
    console.log("Hymn not found.");
  }
}

main();
```

### Returned Fields

`get_lyrics()` resolves to an object with the following properties, or `null` if no confident match is found:

- `result.title` — Full title (`Artist - Song`, or hymn title)
- `result.artist` — Primary artist name (empty string if not applicable)
- `result.song` — Song title
- `result.khb` — Kristian Hla Bu number (e.g. `"KHB 1"`, or empty string if not a KHB hymn)
- `result.lyrics` — Clean, formatted lyrics
- `result.source_url` — Direct URL to the lyrics page
- `result.composers` — Array of composers or translators (if available)
- `result.also_performed_by` — Array of cover artists (if available)
- `result.youtube_url` — YouTube video URL (if available)

## Error Handling

```javascript
const { get_lyrics } = require("zohlathu");

async function main() {
  try {
    const result = await get_lyrics("C. Sanga - Tawnmang Lasi");

    if (result) {
      console.log(`${result.title}\n\n${result.lyrics}\n\nSource: ${result.source_url}`);
    } else {
      console.log("No matching lyrics found.");
    }
  } catch (err) {
    console.error(`An error occurred: ${err.message}`);
  }
}

main();
```

## Clearing the Cache

Results and the song index are cached in memory for 1 hour. To clear the cache manually:

```javascript
const { clear_cache } = require("zohlathu");

clear_cache();
```

## Requirements

Requires Node.js 14.0.0+
