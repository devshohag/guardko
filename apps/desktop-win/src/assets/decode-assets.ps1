# Fox sprites are stored base64 in git (text-only push); decode before build/run.
Set-Location $PSScriptRoot
Get-ChildItem -Recurse -Filter *.b64 | ForEach-Object {
  [IO.File]::WriteAllBytes($_.FullName -replace '\.b64$','',
    [Convert]::FromBase64String((Get-Content -Raw $_.FullName)))
}
