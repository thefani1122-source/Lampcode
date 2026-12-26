# Lampcode for the terminal — Windows.
#
#   irm https://lampcode.dev/install.ps1 | iex
#
# Downloads lampcode-cli-win-x64.zip from the latest GitHub release of this
# repository, checks it against its .sha256, unpacks it into
# %LOCALAPPDATA%\Lampcode\cli and adds its bin folder to YOUR user PATH. It
# brings its own Node. A download that does not match its checksum installs
# nothing. Lampcode runs its commands through Git Bash, which `lampcode doctor`
# checks for.
#
# Settings, all optional: LAMPCODE_INSTALL_DIR, LAMPCODE_DOWNLOAD_BASE,
# LAMPCODE_ARCHIVE_DIR (install from a folder holding the archive),
# LAMPCODE_NO_PATH=1 (do not touch PATH).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Fail([string]$message) {
  Write-Host "lampcode install: $message" -ForegroundColor Red
  throw "lampcode install: $message"
}

$repo = 'thefani1122-source/Lampcode'
$base = if ($env:LAMPCODE_DOWNLOAD_BASE) { $env:LAMPCODE_DOWNLOAD_BASE } else { "https://github.com/$repo/releases/latest/download" }
$dest = if ($env:LAMPCODE_INSTALL_DIR) { $env:LAMPCODE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Lampcode\cli' }

# Windows on ARM runs the x64 build under emulation.
$name = 'lampcode-cli-win-x64'
$file = "$name.zip"
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("lampcode-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
  function Fetch([string]$leaf, [string]$to) {
    if ($env:LAMPCODE_ARCHIVE_DIR) {
      $from = Join-Path $env:LAMPCODE_ARCHIVE_DIR $leaf
      if (-not (Test-Path $from)) { Fail "$from does not exist." }
      Copy-Item $from $to
    } else {
      try { Invoke-WebRequest -UseBasicParsing -Uri "$base/$leaf" -OutFile $to } catch { Fail "could not download $base/$leaf" }
    }
  }

  Write-Host "Downloading $file ..."
  Fetch $file (Join-Path $tmp $file)
  Fetch "$file.sha256" (Join-Path $tmp "$file.sha256")

  $want = ((Get-Content (Join-Path $tmp "$file.sha256") -Raw).Trim() -split '\s+')[0].ToLower()
  $have = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $file)).Hash.ToLower()
  if (-not $want -or $want -ne $have) { Fail 'the download does not match its checksum, so nothing was installed.' }

  $unpack = Join-Path $tmp 'unpack'
  Expand-Archive -Path (Join-Path $tmp $file) -DestinationPath $unpack
  $root = Join-Path $unpack $name
  if (-not (Test-Path (Join-Path $root 'node\node.exe')) -or -not (Test-Path (Join-Path $root 'lib\bin.js'))) {
    Fail 'the archive is not a Lampcode build, so nothing was installed.'
  }

  # Replace the old program only once the new one is fully unpacked.
  $parent = Split-Path $dest -Parent
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent | Out-Null }
  if (Test-Path "$dest.new") { Remove-Item -Recurse -Force "$dest.new" }
  Move-Item $root "$dest.new"
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Move-Item "$dest.new" $dest

  $binDir = Join-Path $dest 'bin'
  $command = Join-Path $binDir 'lampcode.cmd'
  # Called directly, not through `cmd /c "…"`: cmd strips the outer quotes of
  # such a line, which breaks a path with a space (C:\Users\Ali Khan\…).
  $version = (& $command --version | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $version) { Fail "installed, but $command did not start." }
  Write-Host "Lampcode $version is installed: $command" -ForegroundColor Green

  if (-not $env:LAMPCODE_NO_PATH) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @($userPath -split ';' | Where-Object { $_ })
    if ($parts -notcontains $binDir) {
      [Environment]::SetEnvironmentVariable('Path', (($parts + $binDir) -join ';'), 'User')
      Write-Host "Added $binDir to your PATH. Open a NEW terminal for it to take effect."
    }
  }
  Write-Host 'Open a project folder and run: lampcode'
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
