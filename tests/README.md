# Tests

`./run.sh` plays the app in a phone-sized headless Chrome against
`mockjf.js`, a stand-in Jellyfin that follows the real server's rules for
the things that have bitten us — taken from Jellyfin 10.10/10.11 source:

- only a playlist's owner (or a user shared with edit rights) can change it;
  playlists migrated in the 10.9 upgrade and `.m3u` files have no owner
- covers are admin-only, sent as base64, and an image file in an album's
  own folder wins over an uploaded one on every library scan
- auto-generated playlist collages replace any cover kept in the metadata folder
- untagged image URLs have no cache expiry

Suites: `t_playlists.js` (adding, locked playlists, remove, reorder, rename,
covers), `t_playback.js` (auto-advance while hidden, controls, queue, repeat,
stream errors, resume), `t_features.js` (library, search, downloads/offline,
lyrics, sleep timer, backup, sign out).
