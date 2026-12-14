$ErrorActionPreference = 'Stop'
try {
    $node = Get-Command node.exe -ErrorAction Stop
    & $node.Source -e "process.exit(process.versions.node.split('.')[0] === '24' ? 0 : 1)"
    if ($LASTEXITCODE -ne 0) { throw 'Install Node.js 24 LTS first.' }
    $envPath = Join-Path (Get-Location) '.env'
    if ((Test-Path -LiteralPath $envPath) -and
        (Select-String -LiteralPath $envPath -Pattern '^\s*FACTCHAT_(BASE_URL|CHATBOT_ID|API_KEY)\s*=\s*\S' -Quiet)) {
        if ((Read-Host 'Replace the FactChat connection settings in .env? [y/N]') -ne 'y') { exit 1 }
    }

    $base = (Read-Host 'FactChat Gateway HTTPS base URL').Trim()
    $id = (Read-Host 'FactChat chatbot ID').Trim()
    $secret = Read-Host 'FactChat API key (hidden)' -AsSecureString
    try {
        $key = [System.Net.NetworkCredential]::new('', $secret).Password
    } finally {
        $secret.Dispose()
    }

    # Keep the key off command lines and use Node's own .env parser for the round trip.
    $values = [ordered]@{ FACTCHAT_BASE_URL = $base; FACTCHAT_CHATBOT_ID = $id; FACTCHAT_API_KEY = $key }
    $values | ConvertTo-Json -Compress | & $node.Source 'support/write-factchat-settings.js'
    if ($LASTEXITCODE -ne 0) { exit 1 }
} catch {
    Write-Host $_.Exception.Message
    exit 1
}
