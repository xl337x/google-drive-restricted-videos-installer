# CyberShells Drive Downloader - installs or updates the extension files.
# Run:  irm https://raw.githubusercontent.com/xl337x/google-drive-restricted-videos-installer/main/install.ps1 | iex
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $repo = 'xl337x/google-drive-restricted-videos-installer'
    $target = Join-Path $HOME '1337'
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('1337-' + [guid]::NewGuid().ToString('N'))

    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

        # Never write over a folder that holds something else.
        $manifest = Join-Path $target 'manifest.json'
        $update = Test-Path $manifest
        if ((Test-Path $target) -and (Get-ChildItem $target -Force)) {
            if (-not $update -or (Get-Content $manifest -Raw) -notmatch 'CyberShells') {
                throw "$target already exists and is not this extension. Rename it, then run this again."
            }
        }

        Write-Host 'Downloading...'
        New-Item $temp -ItemType Directory | Out-Null
        $zip = Join-Path $temp 'source.zip'
        Invoke-WebRequest "https://github.com/$repo/archive/refs/heads/main.zip" -OutFile $zip -UseBasicParsing
        Expand-Archive $zip (Join-Path $temp 'files')
        $source = Get-ChildItem (Join-Path $temp 'files') -Directory | Select-Object -First 1
        if (-not $source -or -not (Test-Path (Join-Path $source.FullName 'manifest.json'))) {
            throw 'The download does not contain the extension.'
        }

        New-Item $target -ItemType Directory -Force | Out-Null
        Copy-Item (Join-Path $source.FullName '*') $target -Recurse -Force
        $version = (Get-Content $manifest -Raw | ConvertFrom-Json).version

        $copied = $true
        try { Set-Clipboard $target } catch { $copied = $false }

        Write-Host ''
        Write-Host "Version $version is in: $target" -ForegroundColor Green
        Write-Host ''
        if ($update) {
            Write-Host 'Updated. In Chrome:'
            Write-Host '  1. Open chrome://extensions and click the reload icon on the extension.'
            Write-Host '  2. Reload your Google Drive tabs.'
            Write-Host '  (Not added to Chrome yet? Turn on Developer mode, click "Load unpacked", choose the folder above.)'
        }
        else {
            Write-Host 'Last step, once only. In Chrome:'
            Write-Host '  1. Type chrome://extensions in the address bar and press Enter.'
            Write-Host '  2. Turn on "Developer mode" (top right).'
            Write-Host '  3. Click "Load unpacked".'
            if ($copied) { Write-Host '  4. Click the folder box, press Ctrl+V, press Enter, then click "Select Folder".' }
            else { Write-Host '  4. Choose the folder above.' }
            Write-Host '  5. Reload your Google Drive tabs.'
        }

        try { Start-Process chrome } catch { Write-Host 'Open Chrome yourself to continue.' }
    }
    catch {
        Write-Host "Install failed: $($_.Exception.Message)" -ForegroundColor Red
    }
    finally {
        if (Test-Path $temp) { Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
