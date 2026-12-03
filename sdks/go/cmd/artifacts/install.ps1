# Installs the artifacts command on Windows from a release of String Artifacts, checked against the release's
# checksums.txt. Download this script from a release, check it against that release's checksums.txt, then run it with
# powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1; README.md#install has the commands.
#
# ARTIFACTS_VERSION picks a version (default: the newest), ARTIFACTS_INSTALL_DIR where it goes (default:
# %LOCALAPPDATA%\Programs\artifacts, added to your PATH unless ARTIFACTS_NO_MODIFY_PATH is 1), and
# ARTIFACTS_DOWNLOAD_URL a place holding a release's files instead of GitHub.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$repo = "usestring/string-artifacts"
$version = $env:ARTIFACTS_VERSION
$dir = if ($env:ARTIFACTS_INSTALL_DIR) { $env:ARTIFACTS_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\artifacts" }
$base = $env:ARTIFACTS_DOWNLOAD_URL

$arch = switch ($env:PROCESSOR_ARCHITECTURE) {
  "AMD64" { "amd64" }
  "ARM64" { "arm64" }
  default { throw "install.ps1: no build for $($env:PROCESSOR_ARCHITECTURE)" }
}

if (-not $base) {
  if (-not $version) {
    # The newest release of the command, which its tags cli-v<major>.<minor>.<patch> mark apart from the server's.
    $releases = Invoke-RestMethod -UseBasicParsing "https://api.github.com/repos/$repo/releases?per_page=100"
    $tag = ($releases | Where-Object { $_.tag_name -match '^cli-v\d+\.\d+\.\d+$' } | Select-Object -First 1).tag_name
    if (-not $tag) { throw "install.ps1: found no release of the artifacts command in $repo" }
    $version = $tag.Substring(5)
  }
  $base = "https://github.com/$repo/releases/download/cli-v$version"
}

$archive = "artifacts_windows_$arch.zip"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Invoke-WebRequest -UseBasicParsing "$base/$archive" -OutFile (Join-Path $tmp $archive)
  Invoke-WebRequest -UseBasicParsing "$base/checksums.txt" -OutFile (Join-Path $tmp "checksums.txt")
  $line = Get-Content (Join-Path $tmp "checksums.txt") | Where-Object { $_ -match "  $([regex]::Escape($archive))$" } | Select-Object -First 1
  if (-not $line) { throw "install.ps1: checksums.txt lists no $archive" }
  $expected = $line.Split(" ")[0]
  $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $archive)).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "install.ps1: $archive does not match its checksum; nothing was installed" }
  Expand-Archive -Path (Join-Path $tmp $archive) -DestinationPath (Join-Path $tmp "out") -Force
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Copy-Item -Force (Join-Path $tmp "out\artifacts.exe") (Join-Path $dir "artifacts.exe")
} finally {
  Remove-Item -Recurse -Force $tmp
}

$installed = & (Join-Path $dir "artifacts.exe") --version
Write-Output "Installed $installed as $(Join-Path $dir 'artifacts.exe')"
# The user Path is read and written as stored, so the %VAR% entries in it stay variables.
$environment = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
$userPath = $environment.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if (-not (($userPath -split ";") -contains $dir)) {
  if ($env:ARTIFACTS_NO_MODIFY_PATH -eq "1") {
    Write-Output "$dir is not on your PATH; add it to run artifacts from anywhere."
  } else {
    $environment.SetValue("Path", ((($userPath, $dir) | Where-Object { $_ }) -join ";"), [Microsoft.Win32.RegistryValueKind]::ExpandString)
    # Setting a variable tells new terminals the environment changed; this one is set and removed for that alone.
    [Environment]::SetEnvironmentVariable("ARTIFACTS_INSTALL", "1", "User")
    [Environment]::SetEnvironmentVariable("ARTIFACTS_INSTALL", $null, "User")
    Write-Output "Added $dir to your PATH; open a new terminal to use it."
  }
}
$environment.Close()
