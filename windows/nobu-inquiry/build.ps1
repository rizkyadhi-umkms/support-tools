$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
$oldGOOS = $env:GOOS
$oldGOARCH = $env:GOARCH
$oldCGO = $env:CGO_ENABLED
try {
    # Test the native client and Wails bridge with mock/localhost transports only.
    $env:GOOS = ''
    $env:GOARCH = ''
    & go test ./inquiry .
    if ($LASTEXITCODE -ne 0) { throw 'Tes inquiry/bridge Wails gagal.' }
    & go run github.com/akavel/rsrc@v0.10.2 -arch amd64 -manifest app.manifest -o rsrc_windows_amd64.syso
    if ($LASTEXITCODE -ne 0) { throw 'Pembuatan manifest resource gagal.' }
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    $output = Join-Path $PSScriptRoot 'dist/nobu-inquiry-windows-x64'
    New-Item -ItemType Directory -Force -Path $output | Out-Null
    & go build -tags 'production,wv2runtime.browser' -trimpath -ldflags '-H=windowsgui -s -w' -o "$output/NobuInquiry.exe" .
    if ($LASTEXITCODE -ne 0) { throw 'Build Windows gagal.' }
    Copy-Item 'PANDUAN.txt' $output -Force
    $archive = Join-Path $PSScriptRoot 'dist/nobu-inquiry-windows-x64.zip'
    Compress-Archive -Path "$output/*" -DestinationPath $archive -Force
    $hash = (Get-FileHash -Algorithm SHA256 $archive).Hash.ToLowerInvariant()
    Set-Content -Path "$archive.sha256" -Value "$hash  nobu-inquiry-windows-x64.zip" -Encoding ascii
    Write-Output "Paket siap: $archive"
} finally {
    $env:GOOS = $oldGOOS
    $env:GOARCH = $oldGOARCH
    $env:CGO_ENABLED = $oldCGO
    Pop-Location
}
