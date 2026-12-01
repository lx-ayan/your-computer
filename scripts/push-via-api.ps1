$ErrorActionPreference = "Stop"
if (-not $env:GH_TOKEN) {
  $cred = (@("protocol=https", "host=github.com", "") -join "`n") | git credential fill 2>$null
  $env:GH_TOKEN = ($cred | Select-String "^password=").ToString().Substring(9)
}

$owner = "lx-ayan"
$repo = "your-computer"

function Write-Utf8NoBom([string]$path, [string]$text) {
  [System.IO.File]::WriteAllText($path, $text, [System.Text.UTF8Encoding]::new($false))
}

function New-GitBlob([string]$filePath) {
  $bytes = [System.IO.File]::ReadAllBytes((Resolve-Path $filePath))
  $b64 = [Convert]::ToBase64String($bytes)
  $tmp = Join-Path $env:TEMP ("gh-blob-" + [Guid]::NewGuid().ToString("n") + ".json")
  $utf8 = [System.Text.UTF8Encoding]::new($false)
  $sw = New-Object System.IO.StreamWriter($tmp, $false, $utf8)
  $sw.Write('{"content":"')
  $sw.Write($b64)
  $sw.Write('","encoding":"base64"}')
  $sw.Close()
  try {
    $resp = gh api "repos/$owner/$repo/git/blobs" --method POST --input $tmp
    $blob = $resp | ConvertFrom-Json
    if (-not $blob.sha) { throw "blob failed for $filePath : $resp" }
    return [string]$blob.sha
  } finally {
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  }
}

$ref = gh api "repos/$owner/$repo/git/ref/heads/main" | ConvertFrom-Json
$baseSha = [string]$ref.object.sha
$baseCommit = gh api "repos/$owner/$repo/git/commits/$baseSha" | ConvertFrom-Json
$baseTree = [string]$baseCommit.tree.sha
Write-Host "base=$baseSha tree=$baseTree"

$files = @(
  "your-computer-ui/package.json",
  "your-computer-ui/src-tauri/tauri.conf.json",
  "your-computer-ui/src-tauri/Cargo.toml",
  "your-computer-ui/src-tauri/Cargo.lock",
  "your-computer-ui/src-tauri/src/open_with.rs",
  "your-computer-ui/src/App.tsx"
)

$treeParts = New-Object System.Collections.Generic.List[string]
foreach ($f in $files) {
  Write-Host "blob $f"
  $sha = New-GitBlob $f
  Write-Host "  -> $sha"
  $treeParts.Add("{`"path`":`"$f`",`"mode`":`"100644`",`"type`":`"blob`",`"sha`":`"$sha`"}")
}

$treeBody = "{`"base_tree`":`"$baseTree`",`"tree`":[$($treeParts -join ',')]}"
$treeTmp = Join-Path $env:TEMP "gh-tree-$PID.json"
Write-Utf8NoBom $treeTmp $treeBody
$newTree = (gh api "repos/$owner/$repo/git/trees" --method POST --input $treeTmp) | ConvertFrom-Json
Remove-Item $treeTmp -Force
if (-not $newTree.sha) { throw "create tree failed" }
Write-Host "tree=$($newTree.sha)"

$msg = "fix: open-with no longer hangs after packaging"
$commitBody = "{`"message`":`"$msg`",`"tree`":`"$($newTree.sha)`",`"parents`":[`"$baseSha`"]}"
$commitTmp = Join-Path $env:TEMP "gh-commit-$PID.json"
Write-Utf8NoBom $commitTmp $commitBody
$newCommit = (gh api "repos/$owner/$repo/git/commits" --method POST --input $commitTmp) | ConvertFrom-Json
Remove-Item $commitTmp -Force
if (-not $newCommit.sha) { throw "create commit failed" }
Write-Host "commit=$($newCommit.sha)"

gh api "repos/$owner/$repo/git/refs/heads/main" --method PATCH -f "sha=$($newCommit.sha)" | Out-Null
Write-Host "main updated"

$tagExists = $false
gh api "repos/$owner/$repo/git/ref/tags/v1.0.2" 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) { $tagExists = $true }

if ($tagExists) {
  gh api "repos/$owner/$repo/git/refs/tags/v1.0.2" --method PATCH -f "sha=$($newCommit.sha)" -F force=true | Out-Null
  Write-Host "tag updated"
} else {
  gh api "repos/$owner/$repo/git/refs" --method POST -f ref="refs/tags/v1.0.2" -f "sha=$($newCommit.sha)" | Out-Null
  Write-Host "tag created"
}

Write-Host "REMOTE_COMMIT=$($newCommit.sha)"
