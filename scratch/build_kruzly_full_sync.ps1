# Kruzly Complete Deployment Package Generator
$repo = 'D:\AYAN\Car-Rental-'
$zipOut = Join-Path $repo 'Kruzly_production_update.zip'

if (Test-Path $zipOut) { Remove-Item $zipOut -Force }

$tempDir = Join-Path $env:TEMP ('Kruzly_deploy_' + [Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tempDir | Out-Null

$directoriesToCopy = @('css', 'js', 'api', 'images')
foreach ($dir in $directoriesToCopy) {
    $srcDir = Join-Path $repo $dir
    if (Test-Path $srcDir) {
        $dstDir = Join-Path $tempDir $dir
        Copy-Item -Path $srcDir -Destination $dstDir -Recurse -Force
        Write-Host "Included directory: $dir"
    }
}

$rootFiles = Get-ChildItem -Path $repo -File | Where-Object { 
    $_.Extension -in @('.html', '.png', '.svg', '.json') -or $_.Name -in @('.htaccess', '.env.example')
}

foreach ($f in $rootFiles) {
    Copy-Item -Path $f.FullName -Destination (Join-Path $tempDir $f.Name) -Force
    Write-Host "Included root file: $($f.Name)"
}

Compress-Archive -Path (Join-Path $tempDir '*') -DestinationPath $zipOut -Force
Remove-Item $tempDir -Recurse -Force

Write-Host "============================================="
Write-Host "PRODUCTION DEPLOYMENT ZIP GENERATED:"
Write-Host $zipOut
Write-Host "Size: $([math]::Round((Get-Item $zipOut).Length / 1MB, 2)) MB"
Write-Host "============================================="
