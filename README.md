<p align="center"><img src="brand/cover.png" alt="CyberShells" width="600"></p>

# CyberShells Drive Downloader

Save a Google Drive video as a single MP4 with picture and sound.

> Only download videos you have permission to keep, and follow Google Drive's Terms of Service.

## Install (Windows)

Paste this into PowerShell:

```powershell
irm https://raw.githubusercontent.com/xl337x/google-drive-restricted-videos-installer/main/install.ps1 | iex
```

It puts the extension in a `1337` folder in your user folder, copies that path and opens Chrome.
Chrome does not let a script add the extension, so finish once by hand:

1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked**, paste the path and select the folder.
3. Reload any Drive tabs that were already open.

**Update:** run the same line, then click the reload icon on the extension.

**Without PowerShell** (macOS, Linux): download the ZIP from the green **Code** button, unzip it,
and load that folder as above.

Needs Chrome or Edge 116 or newer.

## Use

Open a video in Drive and click **Download video** at the top right, click the toolbar icon, or
press **Alt+Shift+D**. Keep Chrome open until the card says **Saved**.

- A short internet drop is waited out (up to 10 minutes) without losing progress.
- An expired link is replaced and the download continues where it was.
- Keep free disk space of about twice the video's size.

## Problems

| Message | Do this |
|---|---|
| No video found yet | Open the video itself, press play for a few seconds, try again. |
| Google refused the download | Reload the page, press play, try again. |
| Drive is still processing | Try later. |
| Not enough disk space | Free some space, try again. |
| No button | Reload the tab, or use the toolbar icon. |

This relies on an undocumented Google service, so a change by Google can break it.

## Licence

Code: see `LICENSE`. The CyberShells name and artwork are not covered by that licence.
